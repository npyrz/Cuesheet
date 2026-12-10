/**
 * Approved jobs on received batches.
 *
 * A destination keeps a fixed list of named jobs in its own
 * `transfer.json`, edited only from its own Desk. A sender can name one of
 * those jobs and nothing more: no command, argument or path crosses the wire,
 * so pairing two devices never becomes a remote shell.
 *
 * "Run once per batch" is an exclusive create of the job record file, not an
 * in-memory flag, so it holds across retries, two racing senders and a
 * receiver restart. A job the destination lost mid-run (power cut, restart)
 * is reported as interrupted and is never re-run on its own: running a batch
 * twice is the failure this step exists to prevent, and only a person can
 * know whether a half-run job is safe to repeat.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import nodePath from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { run } from "@cuesheet/harness";
import type { TransferJobState, TransferReceipt } from "@cuesheet/core";
import { TransferError, replaceFile } from "./transfer-errors.js";

export const jobSchema = z.strictObject({
  id: z.uuid(),
  name: z
    .string()
    .regex(
      /^[a-z0-9][a-z0-9-]{0,62}$/,
      "Job names use lowercase letters, digits and dashes.",
    ),
  command: z.string().trim().min(1).max(1024),
  /**
   * An argument that is exactly `{batch}` becomes the received folder's
   * absolute path. Only whole arguments: the folder's name comes from the
   * sender, and splicing it into `-Command "… {batch}"` would let a sender
   * write code into the job.
   */
  args: z
    .array(
      z
        .string()
        .max(4096)
        .refine(
          (a) => a === "{batch}" || !a.includes("{batch}"),
          "Use {batch} only as a whole argument.",
        ),
    )
    .max(64),
  timeoutSeconds: z.number().int().min(1).max(86_400),
  /** Pairing ids allowed to request it. Empty means every paired sender. */
  pairings: z.array(z.uuid()).max(64),
  /** Local hours it may start in; `from > to` wraps midnight. Null: any time. */
  hours: z
    .strictObject({
      from: z.number().int().min(0).max(23),
      to: z.number().int().min(0).max(24),
    })
    .nullable(),
});
export type TransferJob = z.infer<typeof jobSchema>;

export function withinHours(
  hours: TransferJob["hours"],
  hour: number,
): boolean {
  if (!hours || hours.from === hours.to) return true;
  return hours.from < hours.to
    ? hour >= hours.from && hour < hours.to
    : hour >= hours.from || hour < hours.to;
}

const REPORT_BYTES = 64 * 1024;

/** Keep the end of the output: that is where a check prints its verdict. */
function tail() {
  let text = "";
  let dropped = false;
  return {
    push(line: string) {
      text += line + "\n";
      if (text.length > REPORT_BYTES * 2) {
        text = text.slice(-REPORT_BYTES);
        dropped = true;
      }
    },
    done() {
      const kept =
        text.length > REPORT_BYTES ? text.slice(-REPORT_BYTES) : text;
      return (dropped || kept !== text ? "…\n" : "") + kept;
    },
  };
}

export interface ReceiverJobDeps {
  authorize: (
    headers: Record<string, unknown>,
  ) => Promise<{ inbox: string; pairingId: string }>;
  jobs: () => Promise<TransferJob[]>;
  receipt: (inbox: string, batchId: string) => Promise<TransferReceipt | null>;
  fail: (
    e: unknown,
    reply: { code(n: number): { send(b: unknown): unknown } },
  ) => unknown;
  hour?: () => number;
}

export function registerReceiverJobs(app: FastifyInstance, d: ReceiverJobDeps) {
  /** Jobs this receiver process is running; a "running" file not here died. */
  const running = new Set<string>();
  const hour = d.hour ?? (() => new Date().getHours());
  const recordFile = (inbox: string, batchId: string, name: string) =>
    nodePath.join(inbox, ".cuesheet-jobs", batchId, `${name}.json`);

  async function read(file: string): Promise<TransferJobState | null> {
    let state: TransferJobState;
    try {
      state = JSON.parse(await readFile(file, "utf8")) as TransferJobState;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
    if (state.status === "running" && !running.has(file)) {
      state.status = "interrupted";
      state.finishedAt = new Date().toISOString();
      state.report =
        (state.report ?? "") +
        "The destination stopped while this job ran. It was not run again.\n";
      await write(file, state);
    }
    return state;
  }
  async function write(file: string, state: TransferJobState) {
    const temp = `${file}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(state, null, 2));
    await replaceFile(temp, file);
  }

  const allowed = (job: TransferJob, pairingId: string) =>
    job.pairings.length === 0 || job.pairings.includes(pairingId);

  app.get("/v1/jobs", async (req, reply) => {
    try {
      const { pairingId } = await d.authorize(req.headers);
      return (await d.jobs())
        .filter((j) => allowed(j, pairingId))
        .map((j) => ({
          name: j.name,
          hours: j.hours,
          availableNow: withinHours(j.hours, hour()),
        }));
    } catch (e) {
      return d.fail(e, reply);
    }
  });

  async function locate(headers: Record<string, unknown>, params: unknown) {
    const { inbox, pairingId } = await d.authorize(headers);
    const { batchId, name } = params as { batchId: string; name: string };
    if (!/^[0-9a-f]{32}$/.test(batchId))
      throw new TransferError("Malformed batch id.");
    const job = (await d.jobs()).find((j) => j.name === name);
    // One answer for "no such job" and "not yours", so a sender cannot list
    // jobs it was not granted by probing names.
    if (!job || !allowed(job, pairingId))
      throw new TransferError("No such job is approved for this sender.", 403);
    return { inbox, batchId, job, file: recordFile(inbox, batchId, job.name) };
  }

  app.get("/v1/batches/:batchId/jobs/:name", async (req, reply) => {
    try {
      const { file } = await locate(req.headers, req.params);
      const state = await read(file);
      if (!state)
        throw new TransferError("That job has not been started.", 404);
      return state;
    } catch (e) {
      return d.fail(e, reply);
    }
  });

  const queue = new Map<string, Promise<unknown>>();
  function serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const next = (queue.get(key) ?? Promise.resolve()).then(work, work);
    const tail = next.catch(() => undefined);
    queue.set(key, tail);
    void tail.then(() => {
      if (queue.get(key) === tail) queue.delete(key);
    });
    return next;
  }

  app.post("/v1/batches/:batchId/jobs/:name", async (req, reply) => {
    try {
      const where = await locate(req.headers, req.params);
      return await serial(where.file, () => start(where, reply));
    } catch (e) {
      return d.fail(e, reply);
    }
  });

  async function start(
    { inbox, batchId, job, file }: Awaited<ReturnType<typeof locate>>,
    reply: { code(n: number): { send(b: unknown): unknown } },
  ) {
    const existing = await read(file);
    if (existing) return existing;
    const receipt = await d.receipt(inbox, batchId);
    if (!receipt)
      throw new TransferError(
        "That batch has not been verified on this device.",
        409,
      );
    if (!withinHours(job.hours, hour()))
      throw new TransferError(
        `${job.name} runs only between ${job.hours!.from}:00 and ${job.hours!.to}:00 here.`,
        503,
      );
    const state: TransferJobState = {
      name: job.name,
      batchId,
      status: "running",
      startedAt: new Date().toISOString(),
    };
    await mkdir(nodePath.dirname(file), { recursive: true });
    // Marked running before the file exists, so a poll that reads the new
    // file in between does not take it for a job a dead receiver left.
    // Requests for one job are serialized, so no other creator races this.
    running.add(file);
    try {
      // The run-once guarantee: whoever creates this file runs the job,
      // and that holds across receiver processes too.
      await writeFile(file, JSON.stringify(state, null, 2), { flag: "wx" });
    } catch (e) {
      running.delete(file);
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      return (await read(file))!;
    }
    void execute(job, receipt.folder, batchId, file, state);
    return reply.code(202).send(state);
  }

  async function execute(
    job: TransferJob,
    folder: string,
    batchId: string,
    file: string,
    state: TransferJobState,
  ) {
    const out = tail();
    try {
      const result = await run(
        job.command,
        job.args.map((a) => (a === "{batch}" ? folder : a)),
        {
          cwd: folder,
          env: {
            ...process.env,
            CUESHEET_BATCH_DIR: folder,
            CUESHEET_BATCH_ID: batchId,
          },
          timeoutMs: job.timeoutSeconds * 1000,
          captureStdout: false,
          captureStderr: false,
          onStdout: out.push,
          onStderr: out.push,
        },
      );
      state.exitCode = result.code;
      state.status =
        result.code === 0 && !result.killed ? "succeeded" : "failed";
      if (result.killed) out.push(`Stopped after ${job.timeoutSeconds} s.`);
    } catch (e) {
      state.status = "failed";
      out.push((e as Error).message);
    }
    state.report = out.done();
    state.finishedAt = new Date().toISOString();
    try {
      await write(file, state);
    } finally {
      running.delete(file);
    }
  }

  return {
    /** Tests wait on this rather than on a timer. */
    busy: () => running.size > 0,
  };
}
