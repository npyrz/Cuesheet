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
 *
 * A destination that is off, unreachable or outside a job's hours is not a
 * failure: the record is queued and a timer tries it again. Only a refusal
 * (a 4xx from the destination, a changed original) ends a record as failed,
 * because trying again would get the same answer.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import nodePath from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  configDir,
  type HostEnv,
  type TransferJobState,
  type TransferRecord,
  type TransferSettingsView,
} from "@cuesheet/core";
import { replaceFile } from "./transfer-errors.js";
import { jobSchema } from "./transfer-jobs.js";
import { terminalHostAllowed, terminalOriginAllowed } from "./terminal.js";
import type { ProjectRuntime } from "./projects.js";
import {
  TransferError,
  answer,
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
  jobs: s.jobs,
});

/**
 * Worth trying again later: the network (fetch rejects with a TypeError) or
 * the destination's 5xx. Anything else, a local read error or a bug, would
 * fail the same way every 30 seconds, so it fails once instead.
 */
const transient = (e: unknown) =>
  e instanceof TransferError ? e.status >= 500 : e instanceof TypeError;
const describe = (e: unknown) =>
  e instanceof TransferError
    ? e.message
    : e instanceof TypeError
      ? `Could not reach the destination: ${e.message}`
      : `The transfer stopped here: ${(e as Error).message}`;
const jobDone = (status: string) =>
  ["succeeded", "failed", "interrupted"].includes(status);

/** Whether the background tick has anything to do for this record. */
export function pending(r: TransferRecord): boolean {
  return (
    r.status === "queued" ||
    r.status === "interrupted" ||
    (r.status === "verified" && !!r.job && !jobDone(r.job.status))
  );
}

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
  /** How long a queued record waits before the next try. */
  retryMs?: number;
  /** How often a running job is polled. */
  pollMs?: number;
  /** How often queued records are looked at; 0 turns the timer off. */
  tickMs?: number;
  /** Test seam for the Windows lock probe. */
  locked?: (file: string, mode: number) => Promise<boolean>;
}

/**
 * The transfer queue: records, deliveries in flight and the retry timer.
 * Built once per daemon and shared by every registration of the routes; the
 * daemon mounts them at `/` and again under `/api`, and two queues over one
 * records folder would each take the other's in-flight transfer for dead and
 * send it again.
 */
export function createTransferService(
  env: HostEnv,
  options: TransferRouteOptions = {},
) {
  const settings = transferSettingsStore(env);
  const recordsDir = nodePath.join(configDir(env), "transfers");
  /** Deliveries running in this process; a "sending" record not here died. */
  const active = new Map<string, Promise<void>>();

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
    await replaceFile(temp, recordFile(record.id));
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
      record.error =
        "The daemon stopped during this transfer. It resumes on its own.";
      await save(record);
    }
    return record;
  }

  let closed = false;
  const retryMs = options.retryMs ?? 30_000;
  const pollMs = options.pollMs ?? 3_000;
  const request = options.request ?? fetch;

  /**
   * Bring one record as far as it can go: send the batch if it is not yet
   * verified, then start or follow its job. Safe to call again at any point,
   * because both halves are idempotent on the destination.
   */
  function deliver(record: TransferRecord) {
    const sending = record.status !== "verified";
    // Set before the first await, so a poll that lands between the 202 and
    // the delivery never sees the old status.
    if (sending) {
      record.status = "sending";
      record.attempts++;
      record.progress = { files: 0, bytes: 0 };
    }
    delete record.error;
    delete record.nextAttemptAt;
    if (record.job) delete record.job.error;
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
        if (sending) {
          record.receipt = await sendBatch({
            url: destination.url,
            token: destination.token,
            root: record.folder,
            manifest: record.manifest,
            request,
            // Progress is answered from memory; the file catches up later.
            onProgress: (progress) => {
              record.progress = progress;
            },
          });
          record.status = "verified";
          if (record.job?.status === "waiting") record.job.status = "queued";
          await save(record);
        }
        if (record.job && !jobDone(record.job.status))
          await follow(record, destination);
      } catch (e) {
        const message = describe(e);
        if (transient(e)) {
          // Wait and try again; the timer picks it up.
          if (record.status === "sending") record.status = "queued";
          record.nextAttemptAt = new Date(
            (options.now ?? Date.now)() + retryMs,
          ).toISOString();
          if (record.status === "verified" && record.job)
            record.job.error = message;
          else record.error = message;
        } else if (record.status === "sending") {
          record.status = "failed";
          record.error = message;
        } else if (record.job) {
          record.job.status = "failed";
          record.job.error = message;
        }
      }
      await save(record).catch(() => undefined);
    })().finally(() => {
      active.delete(record.id);
      live.delete(record.id);
    });
    active.set(record.id, run);
    return run;
  }

  /** Ask for the job (idempotent on the destination), then poll it to the end. */
  async function follow(
    record: TransferRecord,
    destination: { url: string; token: string },
  ) {
    const job = record.job!;
    const url = `${destination.url.replace(/\/+$/, "")}/v1/batches/${record.batchId}/jobs/${encodeURIComponent(job.name)}`;
    const headers = { authorization: `Bearer ${destination.token}` };
    let state = await answer<TransferJobState>(
      await request(url, { method: "POST", headers, redirect: "error" }),
    );
    for (;;) {
      Object.assign(job, {
        status: state.status,
        startedAt: state.startedAt,
        ...(state.finishedAt && { finishedAt: state.finishedAt }),
        ...(state.exitCode !== undefined && { exitCode: state.exitCode }),
        ...(state.report !== undefined && { report: state.report }),
      });
      await save(record);
      if (jobDone(state.status) || closed) return;
      await new Promise((r) => setTimeout(r, pollMs).unref());
      state = await answer<TransferJobState>(
        await request(url, { headers, redirect: "error" }),
      );
    }
  }

  /** Resume whatever is queued, interrupted or following a job. */
  async function tick() {
    const now = (options.now ?? Date.now)();
    const names = await readdir(recordsDir).catch(() => [] as string[]);
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -5);
      if (active.has(id)) continue;
      const record = await load(id).catch(() => null);
      if (
        record &&
        !active.has(id) &&
        pending(record) &&
        (!record.nextAttemptAt || Date.parse(record.nextAttemptAt) <= now)
      )
        void deliver(record);
    }
  }
  const tickMs = options.tickMs ?? 10_000;
  let timer: NodeJS.Timeout | undefined;
  if (tickMs > 0) {
    let ticking = false;
    timer = setInterval(() => {
      if (ticking || closed) return;
      ticking = true;
      void tick()
        .catch(() => undefined)
        .finally(() => (ticking = false));
    }, tickMs);
    timer.unref();
  }

  return {
    settings,
    request,
    options,
    active,
    live,
    save,
    load,
    deliver,
    recordsDir,
    /** Wait for in-flight deliveries; tests and shutdown use it. */
    idle: () => Promise.all([...active.values()]),
    /** One pass of the background timer, for tests. */
    tick,
    /**
     * Stop the timer and stop following jobs. A job left running on the
     * destination is picked up again by the next daemon's timer.
     */
    close() {
      closed = true;
      if (timer) clearInterval(timer);
    },
  };
}
export type TransferService = ReturnType<typeof createTransferService>;

/** Mount the transfer routes over a shared service. */
export function mountTransferRoutes(
  app: FastifyInstance,
  service: TransferService,
  runtimeFor: (
    req: FastifyRequest,
    reply: FastifyReply,
  ) => Promise<ProjectRuntime | null>,
) {
  const { settings, request, options, active, live, save, load, deliver } =
    service;
  const recordsDir = service.recordsDir;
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

  // Jobs are defined only here, from this device's own Desk: defining one
  // is choosing what code runs on this machine.
  app.post("/transfer/jobs", local, async (req, reply) => {
    const parsed = jobSchema.omit({ id: true }).safeParse(req.body);
    if (!parsed.success)
      return reply.code(400).send({
        error: parsed.error.issues[0]?.message ?? "Invalid job.",
      });
    try {
      const job = { id: randomUUID(), ...parsed.data };
      await settings.update((s) => {
        if (s.jobs.some((j) => j.name === job.name))
          throw new TransferError(
            `A job named ${job.name} already exists.`,
            409,
          );
        const known = new Set(s.pairings.map((p) => p.id));
        if (job.pairings.some((p) => !known.has(p)))
          throw new TransferError("Allow only devices paired with this one.");
        s.jobs.push(job);
      });
      return job;
    } catch (e) {
      return fail(e, reply);
    }
  });

  app.delete("/transfer/jobs/:jobId", local, async (req) => {
    const { jobId } = req.params as { jobId: string };
    await settings.update((s) => {
      s.jobs = s.jobs.filter((j) => j.id !== jobId);
    });
    return { ok: true };
  });

  /** The jobs a paired destination will run for this device. */
  app.get(
    "/transfer/destinations/:destinationId/jobs",
    local,
    async (req, reply) => {
      const { destinationId } = req.params as { destinationId: string };
      const d = (await settings.read()).destinations.find(
        (x) => x.id === destinationId,
      );
      if (!d) return reply.code(404).send({ error: "No such destination." });
      try {
        return await answer(
          await request(`${d.url.replace(/\/+$/, "")}/v1/jobs`, {
            headers: { authorization: `Bearer ${d.token}` },
            redirect: "error",
          }),
        );
      } catch (e) {
        return reply.code(502).send({ error: describe(e) });
      }
    },
  );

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
        job: jobSchema.shape.name.optional(),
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
        ...(parsed.data.job && {
          job: { name: parsed.data.job, status: "waiting" as const },
        }),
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
        // A verified batch's job is never re-requested by hand: the
        // destination answers with the one run it already made.
        return reply
          .code(409)
          .send({ error: `This transfer is already ${record.status}.` });
      void deliver(record);
      return reply.code(202).send(record);
    },
  );

  // Attach an approved job to a batch after the fact. One job per record:
  // a second job is a second transfer, which costs nothing to send.
  app.post(
    "/projects/:id/transfers/:transferId/job",
    local,
    async (req, reply) => {
      const rt = await runtimeFor(req, reply);
      if (!rt) return reply;
      const parsed = z
        .strictObject({ name: jobSchema.shape.name })
        .safeParse(req.body);
      if (!parsed.success)
        return reply.code(400).send({ error: "Name an approved job." });
      const { transferId } = req.params as { transferId: string };
      const record = live.get(transferId) ?? (await load(transferId));
      if (!record || record.projectId !== rt.project.id)
        return reply.code(404).send({ error: "No such transfer." });
      if (record.job)
        return reply
          .code(409)
          .send({ error: `This batch already has ${record.job.name}.` });
      if (record.status === "failed")
        return reply
          .code(409)
          .send({ error: "Only a batch still on its way can get a job." });
      record.job = {
        name: parsed.data.name,
        status: record.status === "verified" ? "queued" : "waiting",
      };
      if (!active.has(record.id)) {
        if (record.status === "verified") void deliver(record);
        else await save(record);
      }
      return reply.code(202).send(record);
    },
  );

  return service;
}

/** One service, one registration: what tests and a single-scope host use. */
export function registerTransferRoutes(
  app: FastifyInstance,
  env: HostEnv,
  runtimeFor: Parameters<typeof mountTransferRoutes>[2],
  options: TransferRouteOptions = {},
) {
  const service = createTransferService(env, options);
  app.addHook("onClose", async () => service.close());
  return mountTransferRoutes(app, service, runtimeFor);
}
