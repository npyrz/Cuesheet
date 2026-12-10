import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Fastify, { type FastifyInstance } from "fastify";
import type { HostEnv, TransferRecord } from "@cuesheet/core";
import {
  batchIdOf,
  createTransferReceiver,
  scanFolder,
  transferSettingsStore,
  validateManifest,
} from "./transfer.js";
import { registerTransferRoutes } from "./transfer-routes.js";
import type { ProjectRuntime } from "./projects.js";

const dirs: string[] = [];
const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
  await Promise.all(
    dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});
async function temp(prefix = "cue-transfer-") {
  const d = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}
const env = (homedir: string): HostEnv => ({
  homedir,
  platform: process.platform,
});
const sha = (b: Buffer | string) =>
  createHash("sha256").update(b).digest("hex");

async function waitFor(what: string, ready: () => Promise<boolean>) {
  const deadline = Date.now() + 10_000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A recorder batch on the sender, a paired receiver with its own inbox. */
async function pair(request?: typeof fetch) {
  const senderHome = await temp(),
    receiverHome = await temp(),
    sources = await temp(),
    inbox = await temp();
  const batch = join(sources, "session-01");
  await mkdir(join(batch, "audio"), { recursive: true });
  await writeFile(join(batch, "audio", "take1.wav"), Buffer.alloc(300_000, 7));
  await writeFile(join(batch, "notes.txt"), "coverage notes\n");

  const receiverSide = Fastify();
  const sender = Fastify();
  apps.push(receiverSide, sender);
  const runtime = (async () =>
    ({ project: { id: "p1" } }) as unknown as ProjectRuntime) as Parameters<
    typeof registerTransferRoutes
  >[2];
  registerTransferRoutes(receiverSide, env(receiverHome), runtime);
  const routes = registerTransferRoutes(sender, env(senderHome), runtime, {
    ...(request && { request }),
  });

  // Destination: set an inbox, mint a pairing code, start the listener.
  expect(
    (
      await receiverSide.inject({
        method: "PUT",
        url: "/transfer/settings",
        payload: { sources: [], inbox, settleSeconds: 0 },
      })
    ).statusCode,
  ).toBe(200);
  const code = (
    await receiverSide.inject({
      method: "POST",
      url: "/transfer/pairings",
      payload: { name: "Spare laptop" },
    })
  ).json().code as string;
  const store = transferSettingsStore(env(receiverHome));
  const receiver = createTransferReceiver({ config: () => store.read() });
  apps.push(receiver);
  await receiver.listen({ host: "127.0.0.1", port: 0 });
  const address = receiver.server.address() as { port: number };
  const url = `http://127.0.0.1:${address.port}/`;

  // Sender: approve the folder and add the destination with the code.
  await sender.inject({
    method: "PUT",
    url: "/transfer/settings",
    payload: { sources: [sources], inbox: null, settleSeconds: 0 },
  });
  const destination = (
    await sender.inject({
      method: "POST",
      url: "/transfer/destinations",
      payload: { name: "Desktop", url, code },
    })
  ).json() as { id: string };

  const start = async (folder = batch) =>
    sender.inject({
      method: "POST",
      url: "/projects/p1/transfers",
      payload: { folder, destinationId: destination.id, chatId: "c1" },
    });
  const get = async (id: string) =>
    (
      (
        await sender.inject({ url: "/projects/p1/transfers?chatId=c1" })
      ).json() as TransferRecord[]
    ).find((r) => r.id === id)!;
  const settled = async (id: string) => {
    await waitFor("transfer to finish", async () =>
      ["verified", "failed"].includes((await get(id)).status),
    );
    return get(id);
  };
  return {
    senderHome,
    batch,
    inbox,
    url,
    code,
    sender,
    routes,
    start,
    get,
    settled,
  };
}

async function tree(root: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(root, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...(await tree(join(root, e.name), rel)));
    else out.push(rel);
  }
  return out.sort();
}

describe("manifest", () => {
  const file = { size: 1, sha256: "a".repeat(64) };
  const m = (name: string, ...paths: string[]) => ({
    version: 1,
    name,
    files: paths.map((path) => ({ path, ...file })),
  });
  it("refuses paths that would land elsewhere or collide", () => {
    for (const bad of [
      m("b", "../x"),
      m("b", "a/../../x"),
      m("b", "/abs"),
      m("b", "a\\b"),
      m("b", "nul.wav"),
      m("b", "x:stream"),
      m("b", "trailing."),
      m("b", "A.wav", "a.wav"),
      m("b", "a", "a/b"),
      m("..", "x"),
      m(".cuesheet-incoming", "x"),
    ])
      expect(() => validateManifest(bad)).toThrow();
    expect(validateManifest(m("b", "a/b.wav", "c.txt")).files).toHaveLength(2);
  });
  it("names a batch by its content", () => {
    const a = validateManifest(m("b", "x"));
    expect(batchIdOf(a)).toBe(batchIdOf(validateManifest(m("b", "x"))));
    expect(batchIdOf(a)).not.toBe(batchIdOf(validateManifest(m("b", "y"))));
  });
});

describe("scan", () => {
  it("freezes only finalized files and never follows links out", async () => {
    const root = await temp(),
      outside = await temp();
    const batch = join(root, "b");
    await mkdir(batch);
    await writeFile(join(outside, "secret.txt"), "no");
    await writeFile(join(batch, "done.wav"), "done");
    await writeFile(join(batch, "fresh.wav"), "fresh");
    await writeFile(join(batch, "open.wav"), "open");
    await writeFile(join(batch, "rec.part"), "partial");
    await writeFile(join(batch, ".DS_Store"), "x");
    const old = new Date(Date.now() - 10 * 60_000);
    for (const f of ["done.wav", "open.wav", "rec.part"])
      await utimes(join(batch, f), old, old);
    let linked = true;
    try {
      await symlink(
        outside,
        join(batch, "escape"),
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch {
      linked = false;
    }
    // Junctions need no privilege, so on Windows this case must really run.
    if (process.platform === "win32") expect(linked).toBe(true);
    const { manifest, skipped } = await scanFolder(batch, {
      sources: [root],
      settleMs: 120_000,
      locked: async (f) => f.endsWith("open.wav"),
    });
    expect(manifest.files.map((f) => f.path)).toEqual(["done.wav"]);
    expect(manifest.files[0]!.sha256).toBe(sha("done"));
    expect(Object.fromEntries(skipped.map((s) => [s.path, s.reason]))).toEqual({
      ".DS_Store": "temporary",
      "fresh.wav": "settling",
      "open.wav": "locked",
      "rec.part": "temporary",
      ...(linked && { escape: "link" }),
    });
    await expect(
      scanFolder(outside, { sources: [root], settleMs: 0 }),
    ).rejects.toThrow(/outside the approved/);
    if (linked)
      await expect(
        scanFolder(join(batch, "escape"), { sources: [root], settleMs: 0 }),
      ).rejects.toThrow(/outside the approved/);
  });
});

describe.runIf(process.platform === "win32")("the Windows lock probe", () => {
  it("skips a file another process holds without write sharing", async () => {
    const root = await temp();
    const batch = join(root, "b");
    await mkdir(batch);
    const held = join(batch, "held.wav");
    await writeFile(held, "recording");
    await writeFile(join(batch, "free.wav"), "free");
    // A recorder-style writer: open for write, share read only.
    const holder = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$f=[IO.File]::Open('${held}','Open','ReadWrite','Read'); 'held'; [Console]::In.ReadLine() | Out-Null; $f.Close()`,
      ],
      { stdio: ["pipe", "pipe", "inherit"] },
    );
    try {
      await new Promise<void>((resolve, reject) => {
        holder.stdout.on("data", (d: Buffer) => {
          if (d.toString().includes("held")) resolve();
        });
        holder.on("exit", () => reject(new Error("holder exited early")));
      });
      const { manifest, skipped } = await scanFolder(batch, {
        sources: [root],
        settleMs: 0,
      });
      expect(manifest.files.map((f) => f.path)).toEqual(["free.wav"]);
      expect(skipped).toEqual([{ path: "held.wav", reason: "locked" }]);
    } finally {
      holder.stdin.end("\n");
      await new Promise((r) => holder.once("exit", r));
    }
  }, 20_000);
});

describe("transfer from chat to a paired receiver", () => {
  it("verifies on arrival, keeps the originals and writes a receipt", async () => {
    const t = await pair();
    const before = await readFile(join(t.batch, "audio", "take1.wav"));
    const started = await t.start();
    expect(started.statusCode).toBe(202);
    const record = await t.settled(started.json().id);
    expect(record.status).toBe("verified");
    expect(record.chatId).toBe("c1");
    expect(record.receipt).toMatchObject({
      files: 2,
      placed: 2,
      alreadyPresent: 0,
      bytes: 300_000 + 15,
    });
    const landed = join(t.inbox, "session-01");
    expect(record.receipt!.folder).toBe(landed);
    expect(await tree(landed)).toEqual(["audio/take1.wav", "notes.txt"]);
    expect(sha(await readFile(join(landed, "audio", "take1.wav")))).toBe(
      sha(before),
    );
    // Originals stay where they were, unchanged.
    expect(await tree(t.batch)).toEqual(["audio/take1.wav", "notes.txt"]);
    expect(sha(await readFile(join(t.batch, "audio", "take1.wav")))).toBe(
      sha(before),
    );
    // Staging is cleaned up; the receipt is kept beside the inbox.
    expect(await readdir(join(t.inbox, ".cuesheet-incoming"))).toEqual([]);
    expect(await readdir(join(t.inbox, ".cuesheet-transfers"))).toEqual([
      `${record.batchId}.json`,
    ]);
    // A verified transfer is not retried.
    expect(
      (
        await t.sender.inject({
          method: "POST",
          url: `/projects/p1/transfers/${record.id}/retry`,
        })
      ).statusCode,
    ).toBe(409);
  });

  it("sends the same folder again without duplicating, and only what is new", async () => {
    const t = await pair();
    const first = await t.settled((await t.start()).json().id);
    const again = await t.settled((await t.start()).json().id);
    expect(again.batchId).toBe(first.batchId);
    expect(again.receipt).toEqual(first.receipt);

    await writeFile(join(t.batch, "audio", "take2.wav"), "second take");
    const grown = await t.settled((await t.start()).json().id);
    expect(grown.batchId).not.toBe(first.batchId);
    expect(grown.receipt).toMatchObject({
      files: 3,
      placed: 1,
      alreadyPresent: 2,
    });
    expect(await tree(join(t.inbox, "session-01"))).toEqual([
      "audio/take1.wav",
      "audio/take2.wav",
      "notes.txt",
    ]);
  });

  it("delivers again when files a receipt vouched for are gone", async () => {
    const t = await pair();
    const first = await t.settled((await t.start()).json().id);
    await rm(join(t.inbox, "session-01"), { recursive: true });
    const again = await t.settled((await t.start()).json().id);
    expect(again.batchId).toBe(first.batchId);
    expect(again.receipt).toMatchObject({ placed: 2, alreadyPresent: 0 });
    expect(await tree(join(t.inbox, "session-01"))).toEqual([
      "audio/take1.wav",
      "notes.txt",
    ]);
  });

  it("retries an interrupted transfer to a byte-identical result", async () => {
    let cut = true;
    const flaky: typeof fetch = async (input, init) => {
      if (cut && init?.method === "PUT" && String(input).includes("take1")) {
        cut = false;
        // Deliver the first part of the file, then pull the cable.
        const reader = (init.body as ReadableStream<Uint8Array>).getReader();
        let sent = 0;
        const partial = new ReadableStream<Uint8Array>({
          async pull(c) {
            if (sent > 100_000) return c.error(new Error("cable pulled"));
            const r = await reader.read();
            if (r.done) return c.close();
            sent += r.value.length;
            c.enqueue(r.value);
          },
        });
        return fetch(input, { ...init, body: partial } as RequestInit);
      }
      return fetch(input, init);
    };
    const t = await pair(flaky);
    const failed = await t.settled((await t.start()).json().id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatch(/Could not reach/);
    expect(
      (
        await t.sender.inject({
          method: "POST",
          url: `/projects/p1/transfers/${failed.id}/retry`,
        })
      ).statusCode,
    ).toBe(202);
    const done = await t.settled(failed.id);
    expect(done.status).toBe("verified");
    expect(done.attempts).toBe(2);
    expect(done.batchId).toBe(failed.batchId);
    expect(await tree(join(t.inbox, "session-01"))).toEqual([
      "audio/take1.wav",
      "notes.txt",
    ]);
    expect(
      sha(await readFile(join(t.inbox, "session-01", "audio", "take1.wav"))),
    ).toBe(sha(Buffer.alloc(300_000, 7)));
  });

  it("marks a transfer the daemon was killed during as interrupted", async () => {
    const t = await pair();
    const record = await t.settled((await t.start()).json().id);
    await t.routes.idle();
    // Rewrite it as a delivery a previous daemon left mid-flight.
    const file = join(
      t.senderHome,
      ".cuesheet",
      "transfers",
      `${record.id}.json`,
    );
    await writeFile(file, JSON.stringify({ ...record, status: "sending" }));
    expect((await t.get(record.id)).status).toBe("interrupted");
  });

  it("never overwrites a different file already at the destination", async () => {
    const t = await pair();
    await mkdir(join(t.inbox, "session-01"));
    await writeFile(join(t.inbox, "session-01", "notes.txt"), "theirs");
    const record = await t.settled((await t.start()).json().id);
    expect(record.status).toBe("failed");
    expect(record.error).toMatch(/already at the destination/);
    expect(
      await readFile(join(t.inbox, "session-01", "notes.txt"), "utf8"),
    ).toBe("theirs");
  });
});

describe("receiver", () => {
  it("rejects a corrupted upload, an unpaired sender and a browser", async () => {
    const t = await pair();
    const manifest = validateManifest({
      version: 1,
      name: "b",
      files: [{ path: "x.bin", size: 4, sha256: sha("good") }],
    });
    const call = (path: string, init: RequestInit = {}, token = t.code) =>
      fetch(new URL(path, t.url), {
        ...init,
        headers: { authorization: `Bearer ${token}`, ...init.headers },
      });
    const json = { "content-type": "application/json" };
    const opened = await call("v1/batches", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ manifest }),
    });
    expect(await opened.json()).toEqual({
      batchId: batchIdOf(manifest),
      need: ["x.bin"],
    });
    const put = (body: string) =>
      call(`v1/batches/${batchIdOf(manifest)}/files?path=x.bin`, {
        method: "PUT",
        headers: { "content-type": "application/octet-stream" },
        body,
      });
    expect((await put("evil")).status).toBe(422);
    const commit = await call(`v1/batches/${batchIdOf(manifest)}/commit`, {
      method: "POST",
    });
    expect(commit.status).toBe(409);
    expect(((await commit.json()) as { detail: unknown }).detail).toEqual({
      missing: ["x.bin"],
    });
    expect(await readdir(t.inbox)).not.toContain("b");

    const unpaired = await call(
      "v1/batches",
      { method: "POST", headers: json, body: JSON.stringify({ manifest }) },
      "x".repeat(43),
    );
    expect(unpaired.status).toBe(401);
    const browser = await call("v1/batches", {
      method: "POST",
      headers: { ...json, origin: "https://evil.example" },
      body: JSON.stringify({ manifest }),
    });
    expect(browser.status).toBe(403);
  });
});
