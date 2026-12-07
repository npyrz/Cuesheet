#!/usr/bin/env node
import Fastify from "fastify";
import { Readable } from "node:stream";
import { realpath } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { run } from "@cuesheet/harness";
import { hostEnv, type UserProfile } from "@cuesheet/core";
import { userProfileStore } from "./user-profile.js";

type Device = UserProfile["devices"][number];
const readIdle = `
if ([Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0) { exit 1 }
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Activity {
  [StructLayout(LayoutKind.Sequential)] struct Info {public uint size, time;}
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref Info info);
  public static uint Milliseconds() {
    var i = new Info(); i.size = (uint)Marshal.SizeOf(i);
    if (!GetLastInputInfo(ref i)) throw new InvalidOperationException();
    return unchecked((uint)Environment.TickCount - i.time);
  }
}
'@
[Activity]::Milliseconds()`;
async function windowsIdleMs() {
  if (process.platform !== "win32") return NaN;
  const r = await run(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", readIdle],
    { timeoutMs: 8000 },
  );
  return r.code === 0 && /^\d+$/.test(r.stdout.trim())
    ? Number(r.stdout.trim())
    : NaN;
}
export function createOllamaWorker(options: {
  device: () => Promise<Device | undefined>;
  hour?: () => number;
  idleMs?: () => Promise<number>;
  request?: typeof fetch;
}) {
  const app = Fastify({ bodyLimit: 16 * 1024 * 1024 });
  const active = new Set<AbortController>();
  async function permitted() {
    const device = await options.device();
    if (device?.role === "compute") return "compute";
    if (device?.role !== "hybrid") return null;
    const hour = options.hour?.() ?? new Date().getHours();
    if (hour >= 7 && hour < 22) return null;
    return (await (options.idleMs ?? windowsIdleMs)()) >= 15 * 60000
      ? "hybrid"
      : null;
  }
  // Check long generations too. A returning operator should get the GPU back
  // without waiting for the longest queued response.
  let checking = false;
  const watch = setInterval(async () => {
    if (!active.size || checking) return;
    checking = true;
    try {
      if (!(await permitted().catch(() => null)))
        for (const c of active) c.abort();
    } finally {
      checking = false;
    }
  }, 15000);
  watch.unref();
  app.addHook("onClose", async () => {
    clearInterval(watch);
    for (const c of active) c.abort();
  });
  for (const [method, url] of [
    ["GET", "/api/version"],
    ["GET", "/api/tags"],
    ["GET", "/api/ps"],
    ["POST", "/api/show"],
    ["POST", "/api/chat"],
    ["POST", "/api/generate"],
  ] as const) {
    app.route({
      method,
      url,
      handler: async (req, reply) => {
        if (
          req.headers.origin ||
          !/^(localhost|127\.0\.0\.1|[a-z0-9.-]+\.ts\.net)(:\d+)?$/i.test(
            req.headers.host ?? "",
          )
        )
          return reply.code(403).send({
            error: "Worker access requires a local or private tailnet client.",
          });
        const role = await permitted().catch(() => null);
        if (!role)
          return reply
            .code(503)
            .send({ error: "This device is unavailable for compute." });
        if (reply.raw.destroyed) return reply;
        const controller = new AbortController();
        active.add(controller);
        const finish = () => {
          active.delete(controller);
          controller.abort();
        };
        reply.raw.once("close", finish);
        try {
          const generating = url === "/api/chat" || url === "/api/generate";
          const body = req.body as Record<string, unknown> | undefined;
          const upstream = await (options.request ?? fetch)(
            "http://127.0.0.1:11434" + url,
            {
              method,
              signal: controller.signal,
              redirect: "error",
              ...(method === "POST" && {
                headers: { "content-type": "application/json" },
                body: JSON.stringify(
                  role === "hybrid" && generating
                    ? { ...body, keep_alive: 0 }
                    : body,
                ),
              }),
            },
          );
          reply
            .code(upstream.status)
            .type(upstream.headers.get("content-type") ?? "application/json");
          if (!upstream.body) {
            finish();
            return reply.send();
          }
          return reply.send(Readable.fromWeb(upstream.body));
        } catch {
          finish();
          return reply.code(503).send({
            error: "Local Ollama is unavailable or the device stopped serving.",
          });
        }
      },
    });
  }
  return app;
}

if (
  process.argv[1] &&
  pathToFileURL(await realpath(process.argv[1])).href === import.meta.url
) {
  const id = process.argv[2];
  if (!id) throw Error("Usage: cuesheet-worker DEVICE_ID");
  const store = userProfileStore(hostEnv());
  const device = async () =>
    (await store.read()).profile.devices.find((d) => d.id === id);
  if (!(await device()))
    throw Error("The device ID is missing from this user's settings.");
  const app = createOllamaWorker({ device });
  await app.listen({ host: "127.0.0.1", port: 11435 });
  console.log("Cuesheet Ollama worker listening on 127.0.0.1:11435");
}
