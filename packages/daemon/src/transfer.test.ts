import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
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
import { startDaemon } from "./server.js";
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

/** A recorder batch on the sender, a paired receiver with its own inbox. */
async function pair(request?: typeof fetch, hour?: () => number) {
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
    // Queued records are due at once and polled fast; tests call tick().
    retryMs: 0,
    pollMs: 20,
    tickMs: 0,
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
  const paired = (
    await receiverSide.inject({
      method: "POST",
      url: "/transfer/pairings",
      payload: { name: "Spare laptop" },
    })
  ).json() as { id: string; code: string };
  const code = paired.code;
  const store = transferSettingsStore(env(receiverHome));
  const receiver = createTransferReceiver({
    config: () => store.read(),
    ...(hour && { hour }),
  });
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

  const start = async (folder = batch, job?: string) =>
    sender.inject({
      method: "POST",
      url: "/projects/p1/transfers",
      payload: {
        folder,
        destinationId: destination.id,
        chatId: "c1",
        ...(job && { job }),
      },
    });
  const get = async (id: string) =>
    (
      (
        await sender.inject({ url: "/projects/p1/transfers?chatId=c1" })
      ).json() as TransferRecord[]
    ).find((r) => r.id === id)!;
  // The delivery is registered before the 202, so waiting on idle() waits
  // for this transfer and any job it follows.
  const settled = async (id: string) => {
    await routes.idle();
    return get(id);
  };
  /** A job on the destination, defined from the destination's own Desk. */
  const defineJob = async (job: Record<string, unknown>) =>
    receiverSide.inject({
      method: "POST",
      url: "/transfer/jobs",
      payload: {
        args: [],
        timeoutSeconds: 60,
        pairings: [],
        hours: null,
        ...job,
      },
    });
  return {
    receiverSide,
    senderEnv: env(senderHome),
    runtime,
    pairingId: paired.id,
    defineJob,
    destinationId: destination.id,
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
    // A dropped connection is not a refusal: it waits to be tried again.
    expect(failed.status).toBe("queued");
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

describe("approved jobs on a verified batch", () => {
  /** Node, so the job is the same on every OS; counts its own runs. */
  const counting = (counter: string) => ({
    command: process.execPath,
    args: [
      "-e",
      "const fs=require('fs');fs.appendFileSync(process.argv[1],'x');console.log('files:'+fs.readdirSync(process.argv[2]).sort().join(','));console.log('cwd ok:'+(process.cwd()===process.argv[2]))",
      counter,
      "{batch}",
    ],
  });

  it("runs once, returns its report to the chat, and never twice", async () => {
    const t = await pair();
    const counter = join(await temp(), "runs.txt");
    expect(
      (await t.defineJob({ name: "coverage", ...counting(counter) }))
        .statusCode,
    ).toBe(200);
    const record = await t.settled(
      (await t.start(undefined, "coverage")).json().id,
    );
    expect(record.status).toBe("verified");
    expect(record.chatId).toBe("c1");
    expect(record.job).toMatchObject({
      name: "coverage",
      status: "succeeded",
      exitCode: 0,
    });
    expect(record.job!.report).toContain("files:audio,notes.txt");
    expect(record.job!.report).toContain("cwd ok:true");

    // The same batch again, with the same job: the destination answers with
    // the run it already made.
    const again = await t.settled(
      (await t.start(undefined, "coverage")).json().id,
    );
    expect(again.batchId).toBe(record.batchId);
    expect(again.job).toMatchObject({ status: "succeeded" });
    expect(await readFile(counter, "utf8")).toBe("x");
  });

  it("stays queued while the destination is off and resumes once", async () => {
    let offline = true;
    const t = await pair(async (input, init) => {
      if (offline) throw new TypeError("fetch failed: connect ECONNREFUSED");
      return fetch(input, init);
    });
    const counter = join(await temp(), "runs.txt");
    await t.defineJob({ name: "coverage", ...counting(counter) });
    const id = (await t.start(undefined, "coverage")).json().id as string;
    const waiting = await t.settled(id);
    expect(waiting.status).toBe("queued");
    expect(waiting.job).toMatchObject({ status: "waiting" });
    expect(waiting.nextAttemptAt).toBeDefined();
    // Still off: the timer tries, and it stays queued.
    await t.routes.tick();
    expect((await t.settled(id)).status).toBe("queued");

    offline = false;
    await t.routes.tick();
    const done = await t.settled(id);
    expect(done.status).toBe("verified");
    expect(done.job).toMatchObject({ status: "succeeded" });
    // Further ticks find nothing left to do.
    await t.routes.tick();
    await t.settled(id);
    expect(await readFile(counter, "utf8")).toBe("x");
  });

  it("waits for the destination's hours instead of running outside them", async () => {
    let hour = 12;
    const t = await pair(undefined, () => hour);
    const counter = join(await temp(), "runs.txt");
    await t.defineJob({
      name: "overnight",
      ...counting(counter),
      hours: { from: 22, to: 7 },
    });
    const id = (await t.start(undefined, "overnight")).json().id as string;
    const daytime = await t.settled(id);
    expect(daytime.status).toBe("verified");
    expect(daytime.job).toMatchObject({ status: "queued" });
    expect(daytime.job!.error).toMatch(/only between 22:00 and 7:00/);
    hour = 23;
    await t.routes.tick();
    expect((await t.settled(id)).job).toMatchObject({ status: "succeeded" });
  });

  it("refuses a job the destination approved only for another sender", async () => {
    const t = await pair();
    const counter = join(await temp(), "runs.txt");
    const otherId = (
      await t.receiverSide.inject({
        method: "POST",
        url: "/transfer/pairings",
        payload: { name: "Someone else" },
      })
    ).json().id as string;
    expect(
      (
        await t.defineJob({
          name: "theirs",
          ...counting(counter),
          pairings: [otherId],
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await t.sender.inject({
          url: `/transfer/destinations/${t.destinationId}/jobs`,
        })
      ).json(),
    ).toEqual([]);
    const record = await t.settled(
      (await t.start(undefined, "theirs")).json().id,
    );
    expect(record.status).toBe("verified");
    expect(record.job).toMatchObject({ status: "failed" });
    expect(record.job!.error).toMatch(/No such job is approved/);
    await expect(readFile(counter, "utf8")).rejects.toThrow();
    // A pairing that does not exist cannot be granted a job.
    expect(
      (
        await t.defineJob({
          name: "ghost",
          command: "x",
          pairings: ["00000000-0000-4000-8000-000000000000"],
        })
      ).statusCode,
    ).toBe(400);
  });

  it("reports a failing job's exit code and stops one past its time limit", async () => {
    const t = await pair();
    await t.defineJob({
      name: "fails",
      command: process.execPath,
      args: ["-e", "console.error('2 gaps found'); process.exit(3)"],
    });
    await t.defineJob({
      name: "hangs",
      command: process.execPath,
      args: ["-e", "setTimeout(() => {}, 60000)"],
      timeoutSeconds: 1,
    });
    const failed = await t.settled(
      (await t.start(undefined, "fails")).json().id,
    );
    expect(failed.job).toMatchObject({ status: "failed", exitCode: 3 });
    expect(failed.job!.report).toContain("2 gaps found");
    const attached = await t.sender.inject({
      method: "POST",
      url: `/projects/p1/transfers/${failed.id}/job`,
      payload: { name: "hangs" },
    });
    expect(attached.statusCode).toBe(409); // one job per record
    const hung = await t.settled((await t.start(undefined, "hangs")).json().id);
    expect(hung.job).toMatchObject({ status: "failed" });
    expect(hung.job!.report).toContain("Stopped after 1 s.");
  }, 20_000);

  it("runs once when several requests for one job arrive together", async () => {
    const t = await pair();
    const counter = join(await temp(), "runs.txt");
    await t.defineJob({ name: "coverage", ...counting(counter) });
    const record = await t.settled((await t.start()).json().id);
    const job = new URL(`v1/batches/${record.batchId}/jobs/coverage`, t.url);
    const answers = await Promise.all(
      Array.from({ length: 6 }, () =>
        fetch(job, {
          method: "POST",
          headers: { authorization: `Bearer ${t.code}` },
        }).then((r) => r.json() as Promise<{ status: string }>),
      ),
    );
    expect(answers.map((a) => a.status)).not.toContain("interrupted");
    // Follow it to the end through the sender, then count runs.
    await t.sender.inject({
      method: "POST",
      url: `/projects/p1/transfers/${record.id}/job`,
      payload: { name: "coverage" },
    });
    expect((await t.settled(record.id)).job).toMatchObject({
      status: "succeeded",
    });
    expect(await readFile(counter, "utf8")).toBe("x");
  });

  it("follows a job to the end after the sender's daemon restarts", async () => {
    const t = await pair();
    const counter = join(await temp(), "runs.txt");
    await t.defineJob({
      name: "slow",
      command: process.execPath,
      args: [
        "-e",
        "require('fs').appendFileSync(process.argv[1],'x'); setTimeout(() => console.log('done'), 1500)",
        counter,
      ],
    });
    const id = (await t.start(undefined, "slow")).json().id as string;
    for (;;) {
      if ((await t.get(id)).job?.status === "running") break;
      await new Promise((r) => setTimeout(r, 10));
    }
    // The sending daemon stops mid-job.
    await t.sender.close();
    await t.routes.idle();
    const left = JSON.parse(
      await readFile(
        join(t.senderHome, ".cuesheet", "transfers", `${id}.json`),
        "utf8",
      ),
    ) as TransferRecord;
    expect(left.job).toMatchObject({ status: "running" });

    const restarted = Fastify();
    apps.push(restarted);
    const routes = registerTransferRoutes(restarted, t.senderEnv, t.runtime, {
      retryMs: 0,
      pollMs: 20,
      tickMs: 0,
    });
    await routes.tick();
    await routes.idle();
    const after = (
      (
        await restarted.inject({ url: "/projects/p1/transfers" })
      ).json() as TransferRecord[]
    ).find((r) => r.id === id)!;
    expect(after.job).toMatchObject({ status: "succeeded" });
    expect(after.job!.report).toContain("done");
    expect(await readFile(counter, "utf8")).toBe("x");
  }, 20_000);

  it("reports a job the destination lost mid-run as interrupted, not re-run", async () => {
    const t = await pair();
    const counter = join(await temp(), "runs.txt");
    await t.defineJob({ name: "coverage", ...counting(counter) });
    const record = await t.settled((await t.start()).json().id);
    // What a receiver that lost power mid-job leaves behind.
    const file = join(
      t.inbox,
      ".cuesheet-jobs",
      record.batchId,
      "coverage.json",
    );
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(
      file,
      JSON.stringify({
        name: "coverage",
        batchId: record.batchId,
        status: "running",
        startedAt: new Date().toISOString(),
      }),
    );
    expect(
      (
        await t.sender.inject({
          method: "POST",
          url: `/projects/p1/transfers/${record.id}/job`,
          payload: { name: "coverage" },
        })
      ).statusCode,
    ).toBe(202);
    const after = await t.settled(record.id);
    expect(after.job).toMatchObject({ status: "interrupted" });
    expect(after.job!.report).toMatch(/not run again/);
    await expect(readFile(counter, "utf8")).rejects.toThrow();
  });

  it("lists only the jobs approved for this sender", async () => {
    const t = await pair();
    await t.defineJob({ name: "coverage", command: "x" });
    await t.defineJob({
      name: "mine-only",
      command: "x",
      pairings: [t.pairingId],
    });
    const listed = await t.sender.inject({
      url: `/transfer/destinations/${t.destinationId}/jobs`,
    });
    expect(
      (listed.json() as { name: string }[]).map((j) => j.name).sort(),
    ).toEqual(["coverage", "mine-only"]);
    expect(
      (await t.defineJob({ name: "Bad Name", command: "x" })).statusCode,
    ).toBe(400);
    // The folder name comes from the sender: never spliced into an argument.
    expect(
      (
        await t.defineJob({
          name: "spliced",
          command: "powershell",
          args: ["-Command", "Get-ChildItem {batch}"],
        })
      ).statusCode,
    ).toBe(400);
  });
});

describe("inside the real daemon", () => {
  it("shares one queue between the root and /api routes", async () => {
    const home = await temp("cue-transfer-home-");
    const cwd = await realpath(await temp("cue-transfer-cwd-"));
    await writeFile(
      join(cwd, "cuesheet.toml"),
      '[[station]]\nid = "m"\nharness = "mock"\nrole = "engineer"\nworkspace = "."\n',
    );
    const sources = await temp(),
      inbox = await temp(),
      receiverHome = await temp();
    const batch = join(sources, "big");
    await mkdir(batch);
    // Big enough that the delivery is still running when /api is asked.
    await writeFile(join(batch, "take.wav"), Buffer.alloc(8_000_000, 1));
    const store = transferSettingsStore(env(receiverHome));
    const code = "c".repeat(43);
    await store.update((s) => {
      s.inbox = inbox;
      s.pairings.push({
        id: "11111111-1111-4111-8111-111111111111",
        name: "daemon",
        tokenSha256: createHash("sha256").update(code).digest("hex"),
        createdAt: new Date().toISOString(),
      });
    });
    const receiver = createTransferReceiver({ config: () => store.read() });
    apps.push(receiver);
    await receiver.listen({ host: "127.0.0.1", port: 0 });
    const url = `http://127.0.0.1:${(receiver.server.address() as { port: number }).port}/`;

    const daemon = await startDaemon({
      port: 0,
      env: env(home),
      cwd,
      writeLockFile: false,
    });
    try {
      const call = async (p: string, body?: unknown) => {
        const r = await fetch(daemon.url + p, {
          method: body ? "POST" : "GET",
          headers: { "content-type": "application/json" },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        });
        return r.json() as Promise<Record<string, unknown>>;
      };
      await fetch(daemon.url + "/transfer/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sources: [sources],
          inbox: null,
          settleSeconds: 0,
        }),
      });
      const destination = await call("/transfer/destinations", {
        name: "Receiver",
        url,
        code,
      });
      const project = daemon.defaultProject!.project.id;
      const started = await call(`/projects/${project}/transfers`, {
        folder: batch,
        destinationId: destination.id,
      });
      const seen = new Set<string>();
      for (;;) {
        const list = (await call(
          `/api/projects/${project}/transfers`,
        )) as unknown as TransferRecord[];
        const r = list.find((x) => x.id === started.id)!;
        seen.add(r.status);
        if (r.status !== "sending") {
          expect(r.status).toBe("verified");
          expect(r.attempts).toBe(1);
          break;
        }
        await new Promise((res) => setTimeout(res, 5));
      }
      expect(seen.has("interrupted")).toBe(false);
    } finally {
      await daemon.close();
    }
  });
});
