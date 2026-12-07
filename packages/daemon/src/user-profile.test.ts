import { afterEach, it, expect, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import {
  configureUserOllama,
  registerUserProfile,
  userProfileStore,
} from "./user-profile.js";
import { createOllamaWorker } from "./ollama-worker.js";

const dirs: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});
async function home() {
  const homedir = await mkdtemp(join(tmpdir(), "cue-profile-"));
  dirs.push(homedir);
  return { homedir, platform: process.platform };
}
it("creates private defaults, preserves a shared edit and rejects stale saves and personal compute", async () => {
  const owner = await home(),
    other = await home(),
    shared = await home();
  const local = userProfileStore(owner, "");
  await local.initialize();
  expect(JSON.parse(await readFile(local.file, "utf8")).version).toBe(1);
  vi.stubEnv("CUESHEET_PROFILE_DIR", shared.homedir);
  const app = Fastify();
  registerUserProfile(app, owner);
  try {
    const url = "/user/settings";
    const before = (await app.inject(url)).json();
    const device = {
      id: randomUUID(),
      name: "GPU PC",
      role: "hybrid",
      ollamaUrl: "https://gpu.private.ts.net",
    };
    const payload = {
      revision: before.revision,
      profile: {
        ...before.profile,
        personalMemory: "Use metric units.",
        devices: [device],
        ollamaDeviceId: device.id,
      },
    };
    expect((await app.inject({ method: "PUT", url, payload })).statusCode).toBe(
      200,
    );
    expect((await userProfileStore(other).read()).profile).toEqual(
      payload.profile,
    );
    expect((await app.inject({ method: "PUT", url, payload })).statusCode).toBe(
      409,
    );
    expect(
      (
        await app.inject({
          method: "PUT",
          url,
          payload: {
            ...payload,
            profile: {
              ...payload.profile,
              devices: [{ ...device, role: "personal" }],
            },
          },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (await app.inject({ url, headers: { host: "example.org" } })).statusCode,
    ).toBe(403);
    const env: NodeJS.ProcessEnv = { CUESHEET_PROFILE_DIR: shared.homedir };
    await configureUserOllama(other, env);
    expect(env.OLLAMA_HOST).toBe(device.ollamaUrl);
    env.OLLAMA_HOST = "http://localhost:11434";
    await configureUserOllama(other, env);
    expect(env.OLLAMA_HOST).toBe("http://localhost:11434");
    expect((await local.read()).profile.personalMemory).toBe("");
    await writeFile(userProfileStore(owner).file, "broken");
    await expect(userProfileStore(owner).read()).rejects.toThrow();
  } finally {
    await app.close();
  }
});
it("serves inference only for an eligible worker and releases hybrid models", async () => {
  let role: "personal" | "compute" | "hybrid" = "hybrid",
    hour = 14,
    idle = 0;
  const send = vi.fn<typeof fetch>().mockImplementation(
    async () =>
      new Response('{"done":true}\n', {
        headers: { "content-type": "application/x-ndjson" },
      }),
  );
  const app = createOllamaWorker({
    device: async () => ({ id: "pc", name: "PC", role, ollamaUrl: "" }),
    hour: () => hour,
    idleMs: async () => idle,
    request: send,
  });
  const chat = () =>
    app.inject({
      method: "POST",
      url: "/api/chat",
      payload: { model: "local", keep_alive: "3h" },
    });
  try {
    expect((await chat()).statusCode).toBe(503);
    hour = 23;
    expect((await chat()).statusCode).toBe(503);
    idle = 900000;
    expect((await chat()).body).toBe('{"done":true}\n');
    expect(JSON.parse(String(send.mock.lastCall?.[1]?.body)).keep_alive).toBe(
      0,
    );
    hour = 8;
    role = "compute";
    expect((await chat()).statusCode).toBe(200);
    expect(
      (await app.inject({ method: "DELETE", url: "/api/delete" })).statusCode,
    ).toBe(404);
    role = "personal";
    expect((await chat()).statusCode).toBe(503);
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    await app.close();
  }
});
