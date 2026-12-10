/**
 * Cross-device transfer: copy a finished folder to a paired machine and prove
 * it arrived.
 *
 * The protocol is three idempotent calls — open a batch, upload what the
 * receiver says it lacks, commit — so a retry after any interruption is the
 * same three calls again. Identity is the manifest's own hash, and a retry
 * resends the manifest frozen at first scan rather than rescanning: a file
 * that finalized in between would otherwise mint a second batch and a second
 * copy of everything.
 *
 * Settings live in `~/.cuesheet/transfer.json`, deliberately *not* in the
 * shared profile. Approved folders, the inbox and pairing tokens are
 * per-machine facts, and the shared `settings.json` is a strict schema an
 * older build on another device would refuse to boot on.
 */
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import nodePath from "node:path";
import { Readable } from "node:stream";
import Fastify from "fastify";
import { z } from "zod";
import {
  configDir,
  type HostEnv,
  type TransferManifest,
  type TransferReceipt,
  type TransferSkip,
} from "@cuesheet/core";
import { TransferError } from "./transfer-errors.js";
import {
  jobSchema,
  registerReceiverJobs,
  type TransferJob,
} from "./transfer-jobs.js";

export { TransferError };

// ---------------------------------------------------------------------------
// Settings

const settingsSchema = z.strictObject({
  version: z.literal(1),
  sources: z.array(z.string()).max(64),
  inbox: z.string().nullable(),
  settleSeconds: z.number().int().min(0).max(86_400),
  destinations: z
    .array(
      z.strictObject({
        id: z.uuid(),
        name: z.string().trim().min(1).max(100),
        url: z.string(),
        token: z.string().min(32).max(256),
      }),
    )
    .max(64),
  pairings: z
    .array(
      z.strictObject({
        id: z.uuid(),
        name: z.string().trim().min(1).max(100),
        tokenSha256: z.string().regex(/^[0-9a-f]{64}$/),
        createdAt: z.string(),
      }),
    )
    .max(64),
  // Defaulted so a transfer.json written before jobs existed still loads.
  jobs: z.array(jobSchema).max(64).default([]),
});
export type TransferSettings = z.infer<typeof settingsSchema>;

/**
 * Two minutes of quiet. A recorder that flushes in bursts can pause for
 * seconds; one that has been silent for minutes has almost certainly closed
 * the file, and the lock probe catches the rest on Windows.
 */
export const DEFAULT_SETTLE_SECONDS = 120;

const EMPTY: TransferSettings = {
  version: 1,
  sources: [],
  inbox: null,
  settleSeconds: DEFAULT_SETTLE_SECONDS,
  destinations: [],
  pairings: [],
  jobs: [],
};

export function transferSettingsStore(env: HostEnv) {
  const dir = configDir(env);
  const file = nodePath.join(dir, "transfer.json");
  let chain: Promise<unknown> = Promise.resolve();
  async function read(): Promise<TransferSettings> {
    try {
      return settingsSchema.parse(JSON.parse(await readFile(file, "utf8")));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT")
        return structuredClone(EMPTY);
      throw e;
    }
  }
  /** Serialized read-modify-write; tokens make this file private (0600). */
  function update<T>(
    change: (s: TransferSettings) => Promise<T> | T,
  ): Promise<T> {
    const next = chain.then(async () => {
      const current = await read();
      const result = await change(current);
      settingsSchema.parse(current);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const temp = `${file}.${randomUUID()}.tmp`;
      await writeFile(temp, JSON.stringify(current, null, 2) + "\n", {
        mode: 0o600,
        flag: "wx",
      });
      await rename(temp, file);
      return result;
    });
    chain = next.catch(() => undefined);
    return next;
  }
  return { file, read, update };
}

export const tokenHash = (token: string) =>
  createHash("sha256").update(token).digest("hex");

// ---------------------------------------------------------------------------
// Names and paths

// Reserved on Windows even with an extension: `nul.wav` is the null device.
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
// eslint-disable-next-line no-control-regex
const UNSAFE = /[<>:"\\/|?*\u0000-\u001f]/;

/**
 * One path segment that lands as the same name on every OS. Stricter than any
 * one filesystem, on purpose: a recorder on a Mac may write `a:b`, and a
 * Windows destination would turn that into an alternate data stream.
 */
export function safeSegment(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 255 &&
    name !== "." &&
    name !== ".." &&
    !UNSAFE.test(name) &&
    !/[. ]$/.test(name) &&
    !RESERVED.test(name)
  );
}

export function safeRelative(path: string): boolean {
  return (
    path.length > 0 && path.length <= 1024 && path.split("/").every(safeSegment)
  );
}

/** Never sent: still being written, editor scratch, or OS litter. */
export function temporaryName(name: string): boolean {
  return (
    name.startsWith(".") ||
    name.startsWith("~$") ||
    /\.(part|partial|tmp|temp|crdownload|download|incoming)$/i.test(name) ||
    /^(thumbs\.db|desktop\.ini)$/i.test(name)
  );
}

/** Whether `child` is `root` or inside it. Both must already be real paths. */
export function within(root: string, child: string): boolean {
  const fold = (p: string) =>
    process.platform === "win32" ? p.toLowerCase() : p;
  const rel = nodePath.relative(fold(root), fold(child));
  return rel === "" || (!rel.startsWith("..") && !nodePath.isAbsolute(rel));
}

/** The approved root a folder lives in, after resolving links. */
export async function approvedRoot(
  folder: string,
  sources: readonly string[],
): Promise<{ real: string; root: string }> {
  if (!nodePath.isAbsolute(folder))
    throw new TransferError("Pick a folder by its absolute path.");
  let real: string;
  try {
    real = await realpath(folder);
  } catch {
    throw new TransferError("That folder does not exist.", 404);
  }
  for (const source of sources) {
    let root: string;
    try {
      root = await realpath(source);
    } catch {
      continue;
    }
    if (within(root, real)) return { real, root };
  }
  throw new TransferError(
    "That folder is outside the approved transfer folders.",
    403,
  );
}

// ---------------------------------------------------------------------------
// Manifest

const manifestSchema = z.strictObject({
  version: z.literal(1),
  name: z.string(),
  files: z
    .array(
      z.strictObject({
        path: z.string(),
        size: z.number().int().min(0),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
      }),
    )
    .min(1)
    .max(100_000),
});

export function batchIdOf(manifest: TransferManifest): string {
  return createHash("sha256")
    .update(JSON.stringify(manifest))
    .digest("hex")
    .slice(0, 32);
}

/**
 * Parse and refuse anything that could land somewhere other than where it
 * says, or collide with itself on a case-insensitive disk.
 */
export function validateManifest(value: unknown): TransferManifest {
  const parsed = manifestSchema.safeParse(value);
  if (!parsed.success)
    throw new TransferError(
      parsed.error.issues[0]?.message ?? "Malformed manifest.",
    );
  const m = parsed.data;
  if (!safeSegment(m.name) || m.name.startsWith("."))
    throw new TransferError("The batch folder name is not portable.");
  const seen = new Set<string>();
  for (const f of m.files) {
    if (!safeRelative(f.path))
      throw new TransferError(`Unsafe file path: ${f.path}`);
    const key = f.path.toLowerCase();
    if (seen.has(key))
      throw new TransferError(`Two files differ only by case: ${f.path}`);
    seen.add(key);
  }
  for (const f of m.files) {
    const parts = f.path.toLowerCase().split("/");
    for (let i = 1; i < parts.length; i++)
      if (seen.has(parts.slice(0, i).join("/")))
        throw new TransferError(`A file and a folder share a name: ${f.path}`);
  }
  return m;
}

async function hashFile(
  file: string,
): Promise<{ sha256: string; size: number }> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(file) as AsyncIterable<Buffer>) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { sha256: hash.digest("hex"), size };
}

/**
 * Whether another process holds the file without sharing write access. Opening
 * for write changes nothing on disk, but Windows refuses it while a recorder
 * that denied write sharing still has the file open. POSIX has no mandatory
 * locks, so there the quiet period is the whole test.
 */
async function lockedOnWindows(file: string, mode: number): Promise<boolean> {
  if (process.platform !== "win32" || !(mode & 0o200)) return false;
  try {
    const handle = await open(file, "r+");
    await handle.close();
    return false;
  } catch (e) {
    return ["EBUSY", "EPERM", "EACCES"].includes(
      (e as NodeJS.ErrnoException).code ?? "",
    );
  }
}

export interface ScanOptions {
  sources: readonly string[];
  settleMs: number;
  now?: () => number;
  locked?: (file: string, mode: number) => Promise<boolean>;
}

/**
 * Freeze what is finalized in `folder` into a manifest. Only regular files are
 * read, links and junctions are never followed, and a file whose size or
 * modified time moves while it is hashed is left for the next transfer.
 */
export async function scanFolder(
  folder: string,
  options: ScanOptions,
): Promise<{
  root: string;
  manifest: TransferManifest;
  skipped: TransferSkip[];
}> {
  const { real } = await approvedRoot(folder, options.sources);
  const name = nodePath.basename(real);
  if (!safeSegment(name) || name.startsWith("."))
    throw new TransferError("That folder's name is not portable.");
  const now = options.now ?? Date.now;
  const locked = options.locked ?? lockedOnWindows;
  const files: TransferManifest["files"] = [];
  const skipped: TransferSkip[] = [];
  async function walk(dir: string, prefix: string) {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = nodePath.join(dir, entry.name);
      const info = await lstat(full);
      if (info.isSymbolicLink()) {
        skipped.push({ path: rel, reason: "link" });
        continue;
      }
      if (temporaryName(entry.name)) {
        skipped.push({ path: rel, reason: "temporary" });
        continue;
      }
      if (!safeSegment(entry.name)) {
        skipped.push({ path: rel, reason: "name" });
        continue;
      }
      if (info.isDirectory()) {
        await walk(full, rel);
        continue;
      }
      if (!info.isFile()) continue;
      if (now() - info.mtimeMs < options.settleMs) {
        skipped.push({ path: rel, reason: "settling" });
        continue;
      }
      if (await locked(full, info.mode)) {
        skipped.push({ path: rel, reason: "locked" });
        continue;
      }
      const hashed = await hashFile(full);
      const after = await stat(full);
      if (
        hashed.size !== info.size ||
        after.size !== info.size ||
        after.mtimeMs !== info.mtimeMs
      ) {
        skipped.push({ path: rel, reason: "changed" });
        continue;
      }
      files.push({ path: rel, size: info.size, sha256: hashed.sha256 });
    }
  }
  await walk(real, "");
  if (!files.length)
    throw new TransferError("No finalized files in that folder yet.", 422, {
      skipped,
    });
  const manifest = validateManifest({ version: 1, name, files });
  return { root: real, manifest, skipped };
}

// ---------------------------------------------------------------------------
// Receiver

const INCOMING = ".cuesheet-incoming";
const RECEIPTS = ".cuesheet-transfers";
const TAILNET_HOST =
  /^(localhost|127\.0\.0\.1|\[::1\]|[a-z0-9.-]+\.ts\.net)(:\d+)?$/i;

export interface ReceiverConfig {
  inbox: string | null;
  pairings: { id: string; tokenSha256: string }[];
  jobs?: TransferJob[];
}

async function matches(file: string, want: { sha256: string; size: number }) {
  const info = await lstat(file).catch(() => null);
  if (!info) return null;
  if (!info.isFile() || info.size !== want.size) return false;
  return (await hashFile(file)).sha256 === want.sha256;
}

/**
 * The listener a destination runs behind `tailscale serve`. It writes only
 * under its inbox: uploads land in a private staging folder, and commit places
 * each file with an exclusive create, because `rename` silently replaces an
 * existing file on Windows.
 */
export function createTransferReceiver(options: {
  config: () => Promise<ReceiverConfig>;
  /** Local hour of day, injected by tests of job hours. */
  hour?: () => number;
}) {
  const app = Fastify({ bodyLimit: 32 * 1024 * 1024 });
  app.addContentTypeParser("application/octet-stream", (_req, payload, done) =>
    done(null, payload),
  );
  // One operation per batch at a time: two retries racing on one staging
  // folder would each see the other's half-written file.
  const busy = new Map<string, Promise<unknown>>();
  function serial<T>(id: string, work: () => Promise<T>): Promise<T> {
    const run = (busy.get(id) ?? Promise.resolve()).then(work, work);
    const tail = run.catch(() => undefined);
    busy.set(id, tail);
    void tail.then(() => {
      if (busy.get(id) === tail) busy.delete(id);
    });
    return run;
  }

  async function authorize(headers: Record<string, unknown>) {
    if (headers.origin || !TAILNET_HOST.test(String(headers.host ?? "")))
      throw new TransferError(
        "Transfers require a local or private tailnet client.",
        403,
      );
    const config = await options.config();
    const header = String(headers.authorization ?? "");
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    const presented = Buffer.from(tokenHash(token), "hex");
    const paired = config.pairings.find((p) => {
      const known = Buffer.from(p.tokenSha256, "hex");
      return (
        known.length === presented.length && timingSafeEqual(known, presented)
      );
    });
    if (!token || !paired)
      throw new TransferError(
        "This sender is not paired with this device.",
        401,
      );
    if (!config.inbox)
      throw new TransferError("This device has no transfer inbox set.", 503);
    let inbox: string;
    try {
      inbox = await realpath(config.inbox);
    } catch {
      throw new TransferError("This device's transfer inbox is missing.", 503);
    }
    return { inbox, pairingId: paired.id };
  }

  const layout = (inbox: string, batchId: string) => {
    const staging = nodePath.join(inbox, INCOMING, batchId);
    return {
      staging,
      manifestFile: nodePath.join(staging, "manifest.json"),
      stagedFile: (path: string) =>
        nodePath.join(staging, "files", ...path.split("/")),
      receiptFile: nodePath.join(inbox, RECEIPTS, `${batchId}.json`),
    };
  };

  async function receiptOf(file: string): Promise<TransferReceipt | null> {
    try {
      // The stored file also keeps the manifest, for whoever audits the inbox.
      const { manifest: _manifest, ...receipt } = JSON.parse(
        await readFile(file, "utf8"),
      ) as TransferReceipt & { manifest?: unknown };
      return receipt;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  }

  async function stagedManifest(file: string): Promise<TransferManifest> {
    try {
      return validateManifest(JSON.parse(await readFile(file, "utf8")));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT")
        throw new TransferError("Open the batch before uploading.", 404);
      throw e;
    }
  }

  /** Make `dir` and refuse if a link inside the inbox points it elsewhere. */
  async function inside(inbox: string, dir: string) {
    await mkdir(dir, { recursive: true });
    if (!within(inbox, await realpath(dir)))
      throw new TransferError("A destination folder escapes the inbox.", 409);
  }

  /** Which files already sit in the destination, and which conflict. */
  async function compare(inbox: string, m: TransferManifest) {
    const target = nodePath.join(inbox, m.name);
    const present = new Set<string>();
    const conflicts: string[] = [];
    for (const f of m.files) {
      const same = await matches(
        nodePath.join(target, ...f.path.split("/")),
        f,
      );
      if (same === true) present.add(f.path);
      else if (same === false) conflicts.push(f.path);
    }
    return { target, present, conflicts };
  }

  const fail = (
    e: unknown,
    reply: { code(n: number): { send(b: unknown): unknown } },
  ) => {
    if (e instanceof TransferError)
      return reply.code(e.status).send({
        error: e.message,
        ...(e.detail !== undefined && { detail: e.detail }),
      });
    throw e;
  };

  app.post("/v1/batches", async (req, reply) => {
    try {
      const { inbox } = await authorize(req.headers);
      const manifest = validateManifest(
        (req.body as { manifest?: unknown } | undefined)?.manifest,
      );
      const batchId = batchIdOf(manifest);
      return await serial(batchId, async () => {
        const at = layout(inbox, batchId);
        const receipt = await receiptOf(at.receiptFile);
        const { present, conflicts } = await compare(inbox, manifest);
        if (receipt) {
          if (present.size === manifest.files.length)
            return { batchId, need: [], receipt };
          // Someone moved or deleted delivered files since. A receipt is a
          // claim about the inbox now, so drop it and deliver again.
          await rm(at.receiptFile, { force: true });
        }
        if (conflicts.length)
          throw new TransferError(
            "Different files with the same names are already at the destination.",
            409,
            { conflicts },
          );
        await inside(inbox, at.staging);
        await writeFile(at.manifestFile, JSON.stringify(manifest));
        const need: string[] = [];
        for (const f of manifest.files)
          if (
            !present.has(f.path) &&
            !(await matches(at.stagedFile(f.path), f))
          )
            need.push(f.path);
        return { batchId, need };
      });
    } catch (e) {
      return fail(e, reply);
    }
  });

  app.put(
    "/v1/batches/:batchId/files",
    { bodyLimit: Number.MAX_SAFE_INTEGER },
    async (req, reply) => {
      const body = req.body as Readable | undefined;
      try {
        const { inbox } = await authorize(req.headers);
        const { batchId } = req.params as { batchId: string };
        const path = String((req.query as { path?: string }).path ?? "");
        if (!/^[0-9a-f]{32}$/.test(batchId))
          throw new TransferError("Malformed batch id.");
        if (!(body instanceof Readable))
          throw new TransferError(
            "Send the file as application/octet-stream.",
            415,
          );
        return await serial(batchId, async () => {
          const at = layout(inbox, batchId);
          const manifest = await stagedManifest(at.manifestFile);
          const entry = manifest.files.find((f) => f.path === path);
          if (!entry)
            throw new TransferError("That file is not in the batch.", 404);
          const staged = at.stagedFile(path);
          if (await matches(staged, entry)) {
            body.resume();
            return { path, verified: true };
          }
          await inside(inbox, nodePath.dirname(staged));
          const temp = `${staged}.${randomUUID()}.incoming`;
          const hash = createHash("sha256");
          let size = 0;
          try {
            // An explicit handle, closed before the `rm` below: a stream
            // destroyed mid-pipe closes asynchronously, and Windows refuses
            // to delete a file that is still open.
            const handle = await open(temp, "wx");
            try {
              for await (const chunk of body as AsyncIterable<Buffer>) {
                size += chunk.length;
                if (size > entry.size)
                  throw new TransferError(
                    "The upload is larger than the manifest says.",
                    422,
                    { path },
                  );
                hash.update(chunk);
                await handle.write(chunk);
              }
            } finally {
              await handle.close();
            }
            if (size !== entry.size || hash.digest("hex") !== entry.sha256)
              throw new TransferError(
                "The upload does not match its checksum.",
                422,
                { path },
              );
            await rename(temp, staged);
          } finally {
            await rm(temp, { force: true });
          }
          return { path, verified: true };
        });
      } catch (e) {
        body?.resume();
        return fail(e, reply);
      }
    },
  );

  app.post("/v1/batches/:batchId/commit", async (req, reply) => {
    try {
      const { inbox } = await authorize(req.headers);
      const { batchId } = req.params as { batchId: string };
      if (!/^[0-9a-f]{32}$/.test(batchId))
        throw new TransferError("Malformed batch id.");
      return await serial(batchId, async () => {
        const at = layout(inbox, batchId);
        const done = await receiptOf(at.receiptFile);
        if (done) return done;
        const manifest = await stagedManifest(at.manifestFile);
        const { target, present, conflicts } = await compare(inbox, manifest);
        if (conflicts.length)
          throw new TransferError(
            "Different files with the same names are already at the destination.",
            409,
            { conflicts },
          );
        const missing: string[] = [];
        for (const f of manifest.files)
          if (
            !present.has(f.path) &&
            !(await matches(at.stagedFile(f.path), f))
          )
            missing.push(f.path);
        if (missing.length)
          throw new TransferError("Some files have not arrived yet.", 409, {
            missing,
          });
        let placed = 0;
        for (const f of manifest.files) {
          if (present.has(f.path)) continue;
          const final = nodePath.join(target, ...f.path.split("/"));
          await inside(inbox, nodePath.dirname(final));
          try {
            // A hard link is an exclusive create that costs no copy; staging
            // shares the inbox's volume. Fall back to an exclusive copy where
            // the filesystem has no links.
            await link(at.stagedFile(f.path), final).catch(async (e) => {
              if ((e as NodeJS.ErrnoException).code === "EEXIST") throw e;
              await copyFile(
                at.stagedFile(f.path),
                final,
                fsConstants.COPYFILE_EXCL,
              );
            });
            placed++;
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
            // Something else wrote this name since the comparison. Keep it
            // unless it is byte-identical; never overwrite.
            if (!(await matches(final, f)))
              throw new TransferError(
                "A different file appeared at the destination during commit.",
                409,
                { conflicts: [f.path] },
              );
          }
        }
        const receipt: TransferReceipt = {
          batchId,
          folder: target,
          files: manifest.files.length,
          bytes: manifest.files.reduce((n, f) => n + f.size, 0),
          placed,
          alreadyPresent: manifest.files.length - placed,
          committedAt: new Date().toISOString(),
        };
        await mkdir(nodePath.dirname(at.receiptFile), { recursive: true });
        const temp = `${at.receiptFile}.${randomUUID()}.tmp`;
        await writeFile(
          temp,
          JSON.stringify({ ...receipt, manifest }, null, 2),
        );
        await rename(temp, at.receiptFile);
        await rm(at.staging, { recursive: true, force: true });
        return receipt;
      });
    } catch (e) {
      return fail(e, reply);
    }
  });
  registerReceiverJobs(app, {
    authorize,
    jobs: async () => (await options.config()).jobs ?? [],
    receipt: (inbox, batchId) => receiptOf(layout(inbox, batchId).receiptFile),
    fail,
    ...(options.hour && { hour: options.hour }),
  });
  return app;
}

// ---------------------------------------------------------------------------
// Sender

export interface SendOptions {
  url: string;
  token: string;
  root: string;
  manifest: TransferManifest;
  request?: typeof fetch;
  signal?: AbortSignal;
  onProgress?: (done: { files: number; bytes: number }) => void | Promise<void>;
}

/**
 * The destination's answer, or its refusal with the status kept: 4xx is the
 * destination saying no, and is final; 5xx (including Tailscale Serve's 502
 * when the receiver is not running) means try again later.
 */
export async function answer<T>(response: Response): Promise<T> {
  const text = await response.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { error: text };
  }
  if (!response.ok) {
    const b = body as { error?: string; detail?: unknown };
    throw new TransferError(
      b.error ?? `Destination answered ${response.status}.`,
      response.status < 500 ? response.status : 503,
      b.detail,
    );
  }
  return body as T;
}

/**
 * Deliver one frozen manifest. Every step is safe to repeat, which is the
 * whole retry story: call this again with the same manifest.
 */
export async function sendBatch(o: SendOptions): Promise<TransferReceipt> {
  const request = o.request ?? fetch;
  const base = o.url.replace(/\/+$/, "");
  const headers = { authorization: `Bearer ${o.token}` };
  const opened = await answer<{
    batchId: string;
    need: string[];
    receipt?: TransferReceipt;
  }>(
    await request(`${base}/v1/batches`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ manifest: o.manifest }),
      redirect: "error",
      ...(o.signal && { signal: o.signal }),
    }),
  );
  if (opened.batchId !== batchIdOf(o.manifest))
    throw new TransferError(
      "The destination computed a different batch id.",
      409,
    );
  if (opened.receipt) return opened.receipt;
  const need = new Set(opened.need);
  let files = 0,
    bytes = 0;
  for (const f of o.manifest.files) {
    if (need.has(f.path)) {
      const file = nodePath.join(o.root, ...f.path.split("/"));
      const info = await lstat(file).catch(() => null);
      if (!info?.isFile() || info.size !== f.size)
        throw new TransferError(
          `The original changed since it was scanned: ${f.path}. Start a new transfer.`,
          409,
        );
      await answer(
        await request(
          `${base}/v1/batches/${opened.batchId}/files?path=${encodeURIComponent(f.path)}`,
          {
            method: "PUT",
            headers: {
              ...headers,
              "content-type": "application/octet-stream",
              "content-length": String(f.size),
            },
            body: Readable.toWeb(createReadStream(file)) as ReadableStream,
            redirect: "error",
            // Node's fetch needs this for a streamed request body.
            duplex: "half",
            ...(o.signal && { signal: o.signal }),
          } as RequestInit,
        ),
      );
    }
    files++;
    bytes += f.size;
    await o.onProgress?.({ files, bytes });
  }
  return answer<TransferReceipt>(
    await request(`${base}/v1/batches/${opened.batchId}/commit`, {
      method: "POST",
      headers,
      redirect: "error",
      ...(o.signal && { signal: o.signal }),
    }),
  );
}
