import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  open,
  stat,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import {
  configDir,
  hostEnv,
  type HostEnv,
  type UserProfile,
} from "@cuesheet/core";
import { terminalHostAllowed, terminalOriginAllowed } from "./terminal.js";
import { z } from "zod";
import { resolveHost } from "@cuesheet/harness";

const empty: UserProfile = {
  version: 1,
  displayName: "",
  personalMemory: "",
  devices: [],
  ollamaDeviceId: null,
};
function validEndpoint(value: string) {
  if (!value) return true;
  try {
    const url = new URL(value);
    return (
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname === "/" &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
    );
  } catch {
    return false;
  }
}
const schema = z
  .strictObject({
    version: z.literal(1),
    displayName: z.string().trim().max(100),
    personalMemory: z.string().max(4096),
    devices: z
      .array(
        z.strictObject({
          id: z.uuid(),
          name: z.string().trim().min(1).max(100),
          role: z.enum(["personal", "compute", "hybrid"]),
          ollamaUrl: z
            .string()
            .trim()
            .max(512)
            .refine(
              validEndpoint,
              "Use an HTTPS origin or loopback HTTP address.",
            ),
        }),
      )
      .max(64),
    ollamaDeviceId: z.uuid().nullable(),
  })
  .refine(
    (p) => new Set(p.devices.map((d) => d.id)).size === p.devices.length,
    "Device IDs must be unique.",
  )
  .refine(
    (p) => p.devices.every((d) => d.role !== "personal" || !d.ollamaUrl),
    "Personal devices cannot serve models.",
  )
  .refine(
    (p) =>
      p.ollamaDeviceId === null ||
      p.devices.some(
        (d) =>
          d.id === p.ollamaDeviceId && d.role !== "personal" && d.ollamaUrl,
      ),
    "Select a compute or hybrid device with an Ollama address.",
  );

export function userProfileStore(
  env: HostEnv,
  directory = process.env.CUESHEET_PROFILE_DIR,
) {
  if (directory && !path.isAbsolute(directory))
    throw Error("CUESHEET_PROFILE_DIR requires an absolute directory.");
  const dir = directory || configDir(env),
    file = path.join(dir, "settings.json");
  const snapshot = (profile: UserProfile) => ({
    profile,
    revision: createHash("sha256")
      .update(JSON.stringify(profile))
      .digest("hex"),
  });
  const read = async () => {
    if (directory) await stat(dir);
    try {
      return snapshot(schema.parse(JSON.parse(await readFile(file, "utf8"))));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT")
        return snapshot(empty);
      throw e;
    }
  };
  async function save(profile: UserProfile, revision: string) {
    // A shared profile directory may be mounted by two different daemons.
    // Exclusive creation protects the revision check across those processes.
    if (!directory) await mkdir(dir, { recursive: true, mode: 0o700 });
    const lock = file + ".lock",
      temp = file + "." + randomUUID() + ".tmp";
    let handle;
    try {
      handle = await open(lock, "wx", 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST")
        throw Object.assign(
          Error(
            "Profile is being saved. Retry after the other writer finishes.",
          ),
          { statusCode: 409 },
        );
      throw e;
    }
    try {
      if ((await read()).revision !== revision)
        throw Object.assign(
          Error("Profile changed on another device. Reload before saving."),
          { statusCode: 409 },
        );
      await writeFile(temp, JSON.stringify(profile, null, 2) + "\n", {
        mode: 0o600,
        flag: "wx",
      });
      await rename(temp, file);
      return snapshot(profile);
    } finally {
      await handle.close();
      try {
        await rm(temp, { force: true });
      } finally {
        await rm(lock, { force: true });
      }
    }
  }
  async function initialize() {
    try {
      await stat(file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      try {
        await save(empty, snapshot(empty).revision);
      } catch (problem) {
        if ((problem as { statusCode?: number }).statusCode !== 409)
          throw problem;
      }
    }
    return read();
  }
  return { file, read, save, initialize };
}

export async function configureUserOllama(
  env = hostEnv(),
  environment = process.env,
) {
  const { profile } = await userProfileStore(
    env,
    environment.CUESHEET_PROFILE_DIR,
  ).initialize();
  if (environment.OLLAMA_HOST) return;
  const device = profile.devices.find((d) => d.id === profile.ollamaDeviceId);
  if (device) environment.OLLAMA_HOST = device.ollamaUrl;
}

export function registerUserProfile(app: FastifyInstance, env: HostEnv) {
  const store = userProfileStore(env);
  let activeOllamaOrigin: string | null = null;
  try {
    // Only expose the origin. An environment-supplied URL may include credentials.
    activeOllamaOrigin = new URL(resolveHost(process.env.OLLAMA_HOST)).origin;
  } catch {
    /* The provider probe reports a malformed override. */
  }
  const local = {
    preHandler: async (req: FastifyRequest, reply: FastifyReply) => {
      if (
        !terminalHostAllowed(req.headers.host) ||
        !terminalOriginAllowed(req.headers.origin)
      )
        return reply
          .code(403)
          .send({ error: "Profile access requires a local Desk client." });
      reply.header("Cache-Control", "no-store");
    },
  };
  app.get("/user/settings", local, async () => ({
    ...(await store.read()),
    file: store.file,
    activeOllamaOrigin,
  }));
  app.put("/user/settings", local, async (req, reply) => {
    const parsed = z
      .strictObject({ revision: z.string().length(64), profile: schema })
      .safeParse(req.body);
    if (!parsed.success)
      return reply
        .code(400)
        .send({ error: parsed.error.issues[0]?.message ?? "Invalid profile." });
    return {
      ...(await store.save(parsed.data.profile, parsed.data.revision)),
      file: store.file,
      activeOllamaOrigin,
    };
  });
}
