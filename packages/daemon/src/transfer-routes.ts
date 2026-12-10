/**
 * The sending half of transfers, as daemon routes, so the Desk, the CLI and
 * any later client drive them the same way.
 *
 * Every route here can send a local folder off the machine or mint a pairing
 * token, so each checks `Host` and `Origin` itself, as `/user/settings` and
 * the terminal do — a loopback bind alone does not stop DNS rebinding.
 *
 * Records live in `~/.cuesheet/transfers/<id>.json`, one file per transfer,
 * carrying the manifest frozen at scan time. Retrying a record resends that
 * manifest; it never rescans.
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import nodePath from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  configDir,
  type HostEnv,
  type TransferRecord,
  type TransferSettingsView,
} from "@cuesheet/core";
import { terminalHostAllowed, terminalOriginAllowed } from "./terminal.js";
import type { ProjectRuntime } from "./projects.js";
import {
  TransferError,
  approvedRoot,
  batchIdOf,
  scanFolder,
  sendBatch,
  temporaryName,
  tokenHash,
  transferSettingsStore,
  within,
  type TransferSettings,
} from "./transfer.js";

function validDestination(value: string) {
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

const view = (file: string, s: TransferSettings): TransferSettingsView => ({
  file,
  sources: s.sources,
  inbox: s.inbox,
  settleSeconds: s.settleSeconds,
  destinations: s.destinations.map(({ id, name, url }) => ({ id, name, url })),
  pairings: s.pairings.map(({ id, name, createdAt }) => ({
    id,
    name,
    createdAt,
  })),
});

async function directory(p: string, what: string) {
  if (!nodePath.isAbsolute(p))
    throw new TransferError(`${what} must be an absolute path.`);
  const info = await stat(p).catch(() => null);
  if (!info?.isDirectory())
    throw new TransferError(`${what} is not an existing folder: ${p}`);
}

export interface TransferRouteOptions {
  request?: typeof fetch;
  now?: () => number;
  /** Test seam for the Windows lock probe. */
  locked?: (file: string, mode: number) => Promise<boolean>;
}

export function registerTransferRoutes(
  app: FastifyInstance,
  env: HostEnv,
  runtimeFor: (
    req: FastifyRequest,
    reply: FastifyReply,
  ) => Promise<ProjectRuntime | null>,
  options: TransferRouteOptions = {},
) {
  const settings = transferSettingsStore(env);
  const recordsDir = nodePath.join(configDir(env), "transfers");
  /** Deliveries running in this process; a "sending" record not here died. */
  const active = new Map<string, Promise<void>>();

  const local = {
    preHandler: async (req: FastifyRequest, reply: FastifyReply) => {
      if (
        !terminalHostAllowed(req.headers.host) ||
        !terminalOriginAllowed(req.headers.origin)
      )
        return reply
          .code(403)
          .send({ error: "Transfers require a local Desk client." });
      reply.header("Cache-Control", "no-store");
    },
  };
  const fail = (e: unknown, reply: FastifyReply) => {
    if (e instanceof TransferError)
      return reply.code(e.status).send({
        error: e.message,
        ...(e.detail !== undefined && { detail: e.detail }),
      });
    throw e;
  };

  const recordFile = (id: string) => nodePath.join(recordsDir, `${id}.json`);
  /**
   * Records being delivered are answered from memory. On Windows a reader
   * holding the file open makes the writer's `rename` fail with EPERM, and the
   * Desk polls exactly while a transfer is running.
   */
  const live = new Map<string, TransferRecord>();
  async function save(record: TransferRecord) {
    record.updatedAt = new Date().toISOString();
    await mkdir(recordsDir, { recursive: true, mode: 0o700 });
    const temp = `${recordFile(record.id)}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(record, null, 2), { flag: "wx" });
    // A virus scanner or indexer can still hold the target briefly.
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(temp, recordFile(record.id));
        return;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (attempt >= 20 || (code !== "EPERM" && code !== "EBUSY")) {
          await rm(temp, { force: true });
          throw e;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    }
  }
  async function load(id: string): Promise<TransferRecord | null> {
    if (!/^[0-9a-f-]{36}$/.test(id)) return null;
    const running = live.get(id);
    if (running) return structuredClone(running);
    try {
      return settle(JSON.parse(await readFile(recordFile(id), "utf8")));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  }
  /** A record still "sending" with no delivery behind it was cut off. */
  async function settle(record: TransferRecord) {
    if (record.status === "sending" && !active.has(record.id)) {
      record.status = "interrupted";
      record.error = "The daemon stopped during this transfer. Retry it.";
      await save(record);
    }
    return record;
  }

  function deliver(record: TransferRecord) {
    // Flip to "sending" before the first await, so a poll that lands
    // between the 202 and the delivery never sees the old "failed".
    record.status = "sending";
    record.attempts++;
    record.progress = { files: 0, bytes: 0 };
    delete record.error;
    live.set(record.id, record);
    const run = (async () => {
      await save(record);
      const s = await settings.read();
      const destination = s.destinations.find(
        (d) => d.id === record.destination.id,
      );
      try {
        if (!destination)
          throw new TransferError("That destination is no longer paired.");
        record.receipt = await sendBatch({
          url: destination.url,
          token: destination.token,
          root: record.folder,
          manifest: record.manifest,
          ...(options.request && { request: options.request }),
          // Progress is answered from memory; the file catches up at the end.
          onProgress: (progress) => {
            record.progress = progress;
          },
        });
        record.status = "verified";
      } catch (e) {
        record.status = "failed";
        record.error =
          e instanceof TransferError
            ? e.message
            : `Could not reach the destination: ${(e as Error).message}`;
      }
      await save(record).catch(() => undefined);
    })().finally(() => {
      active.delete(record.id);
      live.delete(record.id);
    });
    active.set(record.id, run);
    return run;
  }

  // -- Settings, pairing and folder picking (global, local-only) -----------

  app.get("/transfer/settings", local, async () =>
    view(settings.file, await settings.read()),
  );

  app.put("/transfer/settings", local, async (req, reply) => {
    const parsed = z
      .strictObject({
        sources: z.array(z.string().trim().min(1)).max(64),
        inbox: z.string().trim().min(1).nullable(),
        settleSeconds: z.number().int().min(0).max(86_400),
      })
      .safeParse(req.body);
    if (!parsed.success)
      return reply.code(400).send({
        error: parsed.error.issues[0]?.message ?? "Invalid settings.",
      });
    const next = parsed.data;
    try {
      for (const s of next.sources) await directory(s, "An approved folder");
      if (next.inbox) {
        await directory(next.inbox, "The inbox");
        // Receiving into a folder this device also sends from would offer
        // what just arrived for sending back out.
        for (const s of next.sources)
          if (within(s, next.inbox) || within(next.inbox, s))
            throw new TransferError(
              "The inbox cannot overlap an approved folder.",
            );
      }
      return view(
        settings.file,
        await settings.update((s) => {
          s.sources = [...new Set(next.sources)];
          s.inbox = next.inbox;
          s.settleSeconds = next.settleSeconds;
          return s;
        }),
      );
    } catch (e) {
      return fail(e, reply);
    }
  });

  // The destination mints a code; the sender pastes it next to the address.
  // Only its hash is kept here, so the code is shown exactly once.
  app.post("/transfer/pairings", local, async (req, reply) => {
    const parsed = z
      .strictObject({ name: z.string().trim().min(1).max(100) })
      .safeParse(req.body);
    if (!parsed.success)
      return reply.code(400).send({ error: "Name the sending device." });
    const code = randomBytes(32).toString("base64url");
    const pairing = {
      id: randomUUID(),
      name: parsed.data.name,
      tokenSha256: tokenHash(code),
      createdAt: new Date().toISOString(),
    };
    await settings.update((s) => {
      s.pairings.push(pairing);
    });
    return { id: pairing.id, name: pairing.name, code };
  });

  app.delete("/transfer/pairings/:pairingId", local, async (req) => {
    const { pairingId } = req.params as { pairingId: string };
    await settings.update((s) => {
      s.pairings = s.pairings.filter((p) => p.id !== pairingId);
    });
    return { ok: true };
  });

  app.post("/transfer/destinations", local, async (req, reply) => {
    const parsed = z
      .strictObject({
        name: z.string().trim().min(1).max(100),
        url: z
          .string()
          .trim()
          .refine(
            validDestination,
            "Use an HTTPS origin or a loopback HTTP address.",
          ),
        code: z.string().trim().min(32).max(256),
      })
      .safeParse(req.body);
    if (!parsed.success)
      return reply.code(400).send({
        error: parsed.error.issues[0]?.message ?? "Invalid destination.",
      });
    const destination = {
      id: randomUUID(),
      name: parsed.data.name,
      url: parsed.data.url,
      token: parsed.data.code,
    };
    await settings.update((s) => {
      s.destinations.push(destination);
    });
    return { id: destination.id, name: destination.name, url: destination.url };
  });

  app.delete("/transfer/destinations/:destinationId", local, async (req) => {
    const { destinationId } = req.params as { destinationId: string };
    await settings.update((s) => {
      s.destinations = s.destinations.filter((d) => d.id !== destinationId);
    });
    return { ok: true };
  });

  // Picking is a listing confined to approved folders, so a browser client
  // with no native folder dialog can pick too.
  app.get("/transfer/folders", local, async (req, reply) => {
    const { path } = req.query as { path?: string };
    const s = await settings.read();
    if (!path) return { path: null, parent: null, folders: s.sources };
    try {
      const { real, root } = await approvedRoot(path, s.sources);
      const entries = await readdir(real, { withFileTypes: true });
      return {
        path: real,
        parent: real === root ? null : nodePath.dirname(real),
        folders: entries
          .filter((e) => e.isDirectory() && !temporaryName(e.name))
          .map((e) => nodePath.join(real, e.name))
          .sort(),
      };
    } catch (e) {
      return fail(e, reply);
    }
  });

  // -- Transfers, scoped to the project whose chat started them ------------

  app.get("/projects/:id/transfers", local, async (req, reply) => {
    const rt = await runtimeFor(req, reply);
    if (!rt) return reply;
    const { chatId } = req.query as { chatId?: string };
    const names = await readdir(recordsDir).catch(() => [] as string[]);
    const records: TransferRecord[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const record = await load(name.slice(0, -5)).catch(() => null);
      if (
        record &&
        record.projectId === rt.project.id &&
        (chatId === undefined || record.chatId === chatId)
      )
        records.push(record);
    }
    return records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  });

  app.post("/projects/:id/transfers", local, async (req, reply) => {
    const rt = await runtimeFor(req, reply);
    if (!rt) return reply;
    const parsed = z
      .strictObject({
        folder: z.string().min(1),
        destinationId: z.string(),
        chatId: z.string().max(200).nullable().optional(),
      })
      .safeParse(req.body);
    if (!parsed.success)
      return reply
        .code(400)
        .send({ error: "Pick a folder and a paired destination." });
    try {
      const s = await settings.read();
      const destination = s.destinations.find(
        (d) => d.id === parsed.data.destinationId,
      );
      if (!destination)
        throw new TransferError("Pick a paired destination.", 404);
      const scan = await scanFolder(parsed.data.folder, {
        sources: s.sources,
        settleMs: s.settleSeconds * 1000,
        ...(options.now && { now: options.now }),
        ...(options.locked && { locked: options.locked }),
      });
      const now = new Date().toISOString();
      const record: TransferRecord = {
        id: randomUUID(),
        projectId: rt.project.id,
        chatId: parsed.data.chatId ?? null,
        folder: scan.root,
        destination: { id: destination.id, name: destination.name },
        batchId: batchIdOf(scan.manifest),
        manifest: scan.manifest,
        skipped: scan.skipped,
        status: "sending",
        attempts: 0,
        progress: { files: 0, bytes: 0 },
        createdAt: now,
        updatedAt: now,
      };
      await save(record);
      void deliver(record);
      return reply.code(202).send(record);
    } catch (e) {
      return fail(e, reply);
    }
  });

  app.post(
    "/projects/:id/transfers/:transferId/retry",
    local,
    async (req, reply) => {
      const rt = await runtimeFor(req, reply);
      if (!rt) return reply;
      const { transferId } = req.params as { transferId: string };
      // A delivery that has just failed is still writing its final record;
      // let it finish rather than refuse the operator's first click.
      if (live.get(transferId)?.status !== "sending")
        await active.get(transferId);
      const record = await load(transferId);
      if (!record || record.projectId !== rt.project.id)
        return reply.code(404).send({ error: "No such transfer." });
      if (
        active.has(record.id) ||
        record.status === "sending" ||
        record.status === "verified"
      )
        return reply
          .code(409)
          .send({ error: `This transfer is already ${record.status}.` });
      void deliver(record);
      return reply.code(202).send(record);
    },
  );

  return {
    /** Wait for in-flight deliveries; tests and shutdown use it. */
    idle: () => Promise.all([...active.values()]),
  };
}
