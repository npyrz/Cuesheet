import { untilAborted } from "./deadline.js";
import { withGitWrite } from "./git-routes.js";
import { patchDigest } from "./patch-review.js";
import { candidateFreshness, applyCandidate } from "./candidate-workspace.js";
import {
  ROUTE_TIMEOUT_MS,
  chooseTeam,
  type AskModel,
  type ChatPlan,
} from "./coordinator.js";
import { renderProjection } from "./projections.js";
import type { Fact, Station } from "@cuesheet/core";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  cappedHarnesses,
  checkBrief,
  DEFAULT_MAX_BRIEF_BYTES,
} from "@cuesheet/core";
import { harnessSetup } from "@cuesheet/core/setup";
import type { ProjectRuntime } from "./projects.js";
import type { HarnessProber, KnownHarnesses } from "./stations.js";
import type { UsageCache } from "./usage.js";
import {
  ChatError,
  chatHistory,
  chatIndex,
  chatModels,
  planChat,
  runMetadata,
  startChatTurn,
} from "./chat.js";
import { isRunId } from "./ids.js";
import {
  projectContext,
  readChatMemory,
  saveChatMemory,
} from "./chat-memory.js";
import { readHardware } from "./hardware.js";
import { MAX_ATTACHMENTS, resolveAttachments } from "./uploads.js";

export function registerChatRoutes(
  app: FastifyInstance,
  runtimeFor: (
    req: FastifyRequest,
    reply: FastifyReply,
  ) => Promise<ProjectRuntime | null>,
  probe: HarnessProber,
  known: KnownHarnesses,
  usage: UsageCache,
  ask: AskModel | undefined,
  deviceLayers: (s: Station) => Promise<number | undefined>,
  projectFacts: (id: string) => Promise<Fact[]>,
) {
  app.get("/hardware", readHardware);
  app.route({
    method: ["GET", "PUT"],
    url: "/projects/:id/chat-memory",
    handler: async (req, reply) => {
      const rt = await runtimeFor(req, reply);
      if (!rt) return reply;
      try {
        if (req.method === "GET") {
          const memory = await readChatMemory(rt.project.root);
          if (memory.text.trim()) return memory;
          // Nothing saved yet: offer what the project already says about
          // itself, so the editor opens pre-filled instead of blank.
          const found = await projectContext(rt.project.root);
          return found.sources.length
            ? {
                ...memory,
                imported: { text: found.text, sources: found.sources },
              }
            : memory;
        }
        const { text, revision } = (req.body ?? {}) as Record<string, unknown>;
        if (typeof text !== "string" || typeof revision !== "string")
          return reply
            .code(400)
            .send({ error: "Text and revision are required." });
        return await saveChatMemory(rt.project.root, text, revision);
      } catch (e) {
        if (e instanceof ChatError)
          return reply.code(e.status).send({ error: e.message });
        throw e;
      }
    },
  });
  async function models(rt: ProjectRuntime) {
    const configured = rt.config().config.station;
    const ids = new Set(
      [...configured.map((s) => s.harness), ...known()].filter(
        (id) => harnessSetup(id) !== null,
      ),
    );
    return chatModels(
      configured,
      await Promise.all([...ids].map((id) => probe(id))),
      rt.project.root,
    );
  }
  app.get("/projects/:id/chat-models", async (req, reply) => {
    const rt = await runtimeFor(req, reply);
    if (!rt) return reply;
    return models(rt);
  });
  app.get("/projects/:id/review-checks", async (req, reply) => {
    const rt = await runtimeFor(req, reply);
    if (!rt) return reply;
    return Object.keys(rt.config().config.hook);
  });
  app.get("/projects/:id/runs/:runId/review", async (req, reply) => {
    const rt = await runtimeFor(req, reply);
    if (!rt) return reply;
    const { runId } = req.params as { runId: string };
    if (!isRunId(runId))
      return reply.code(400).send({ error: "Malformed run id." });
    const turn = await runMetadata(rt.store, runId);
    const candidate = turn?.result?.review?.candidate;
    if (!turn || !candidate)
      return reply.code(404).send({ error: "No candidate recorded." });
    const patch =
      turn.chat?.review?.delivery === "manual"
        ? await rt.store.getDiff(runId)
        : await rt.store.getRewind(runId);
    if (patch === null || patchDigest(patch) !== candidate.sha256)
      return reply
        .code(409)
        .send({ error: "The archived candidate patch cannot be verified." });
    if ((req.query as { patch?: string }).patch === "1") return { patch };
    return {
      freshness: await candidateFreshness(turn),
      ...(turn.application && { application: turn.application }),
    };
  });
  app.post("/projects/:id/runs/:runId/apply", async (req, reply) => {
    const rt = await runtimeFor(req, reply);
    if (!rt) return reply;
    const { runId } = req.params as { runId: string };
    if (!isRunId(runId))
      return reply.code(400).send({ error: "Malformed run id." });
    const sha = (req.body as { sha256?: unknown } | null)?.sha256;
    if (typeof sha !== "string" || !/^[a-f0-9]{64}$/.test(sha))
      return reply.code(400).send({ error: "Supply the candidate SHA-256." });
    if (rt.queue.activeRunId())
      return reply.code(409).send({
        error: "A run is using the workspace. Apply after it finishes.",
      });
    return rt.queue.withWorkspace(async () => {
      const turn = await runMetadata(rt.store, runId);
      if (!turn) return reply.code(404).send({ error: "Run not found." });
      const review = turn.result?.review;
      if (
        turn.chat?.review?.delivery !== "manual" ||
        turn.status !== "done" ||
        !review?.destination ||
        review.decision !== "pass" ||
        review.candidate?.sha256 !== sha ||
        (turn.chat.review.check && review.check?.outcome !== "ok")
      )
        return reply.code(409).send({
          error:
            "Apply requires the matching independently approved candidate.",
        });
      const patch = await rt.store.getDiff(runId);
      if (!patch || patchDigest(patch) !== sha)
        return reply
          .code(409)
          .send({ error: "The archived patch could not be verified." });
      try {
        await withGitWrite(turn.workspace, () =>
          applyCandidate(turn, patch, (application) =>
            rt.store.update(runId, { application }),
          ),
        );
        return { application: "applied" };
      } catch (e) {
        return reply
          .code(409)
          .send({ error: e instanceof Error ? e.message : String(e) });
      }
    });
  });
  app.get("/projects/:id/chats", async (req, reply) => {
    const rt = await runtimeFor(req, reply);
    if (!rt) return reply;
    return [...(await chatIndex(rt.store)).values()]
      .filter((h) => h.latest)
      .sort((a, b) => b.latest.localeCompare(a.latest));
  });
  app.get("/projects/:id/chats/:chatId/turns", async (req, reply) => {
    const rt = await runtimeFor(req, reply);
    if (!rt) return reply;
    const { chatId } = req.params as { chatId: string };
    const head = (await chatIndex(rt.store)).get(chatId);
    if (!head) return reply.code(404).send({ error: "Chat not found." });
    const { before } = req.query as { before?: string };
    if (before && !isRunId(before))
      return reply.code(400).send({ error: "Invalid turn." });
    let id: string | undefined = before ?? head.latest;
    const turns = [];
    while (id && turns.length < 24) {
      const run = await runMetadata(rt.store, id);
      if (!run?.chat || run.chat.id !== chatId)
        return reply.code(404).send({ error: "Turn not found in this chat." });
      turns.push(run);
      id = run.chat.parent;
    }
    return { turns: turns.reverse(), before: id ?? null };
  });
  app.post("/projects/:id/chat-turns", async (req, reply) => {
    const rt = await runtimeFor(req, reply);
    if (!rt) return reply;
    const submittedAt = new Date().toISOString();
    const body = (req.body ?? {}) as Record<string, unknown>;
    const { parent, model, team, gpuLayers, attachments, access } = body;
    const { review, reviewCheck } = body;
    if (
      (review !== undefined && typeof review !== "boolean") ||
      (review && team === false)
    )
      return reply.code(400).send({
        error:
          "Review required uses one writer and a separate reviewer. Choose Solo or Review required.",
      });
    if (review && access === "full")
      return reply.code(400).send({
        error:
          "Review required uses a sandboxed writer in an isolated checkout.",
      });
    const configured = rt.config().config.hook;
    if (
      reviewCheck !== undefined &&
      (!review ||
        typeof reviewCheck !== "string" ||
        !Object.hasOwn(configured, reviewCheck))
    )
      return reply.code(400).send({
        error: "Select a configured project hook for this reviewed turn.",
      });
    const check =
      typeof reviewCheck === "string"
        ? { name: reviewCheck, hook: configured[reviewCheck]! }
        : undefined;
    const full = access === "full";
    const validIds =
      attachments === undefined ||
      (Array.isArray(attachments) &&
        attachments.length <= MAX_ATTACHMENTS &&
        attachments.every((a) => typeof a === "string"));
    const ids = validIds && attachments ? (attachments as string[]) : [];
    const typed =
      typeof body["prompt"] === "string" ? body["prompt"].trim() : null;
    // A turn that is only files is fine; one that is nothing is not. The
    // stand-in sentence keeps the chat title and the coordinator's input
    // readable instead of empty.
    const standIn = ids.length ? "Please look at the attached file(s)." : "";
    const prompt = typed === null ? "" : typed || standIn;
    if (model !== undefined && (typeof model !== "string" || !model.trim()))
      return reply.code(400).send({
        error: "Select a nonempty model ID from this project’s chat models.",
      });
    if (
      !validIds ||
      !prompt ||
      (access !== undefined && access !== "full") ||
      (parent !== undefined && !isRunId(parent)) ||
      (team !== undefined && typeof team !== "boolean") ||
      (gpuLayers !== undefined &&
        (typeof gpuLayers !== "number" ||
          !Number.isInteger(gpuLayers) ||
          gpuLayers < 0 ||
          gpuLayers > 1024))
    )
      return reply.code(400).send({
        error:
          "Invalid chat request. GPU layers must be an integer from 0 to 1024, and a turn takes at most " +
          String(MAX_ATTACHMENTS) +
          " attachments.",
      });
    const limits = rt.config().config.limits;
    const brief = checkBrief(
      prompt,
      limits.max_brief_bytes ?? DEFAULT_MAX_BRIEF_BYTES,
    );
    if (brief.refused) return reply.code(413).send({ error: brief.refused });
    try {
      // Before the turn is registered: a vanished upload must fail the request,
      // not leave a half-started turn holding the chat's `submitting` slot.
      const files = await resolveAttachments(rt.project.root, ids);
      const run = await startChatTurn(
        rt.store,
        parent,
        prompt,
        async (identity, context) => {
          const routingStarted = Date.now();
          const [seats, windows] = await Promise.all([models(rt), usage.get()]);
          const capped = cappedHarnesses(windows.harnesses, limits);
          const layerCache = new Map<string, Promise<number | undefined>>();
          function gpu(s: Station) {
            if (s.harness !== "ollama") return Promise.resolve(undefined);
            if (typeof gpuLayers === "number")
              return Promise.resolve(gpuLayers);
            const key = s.model ?? s.id;
            const cached = layerCache.get(key);
            if (cached) return cached;
            const result = deviceLayers(s);
            layerCache.set(key, result);
            return result;
          }
          const eligible = seats.filter((s) => !capped.includes(s.harness));
          const oneLead =
            team !== false &&
            !model &&
            !review &&
            !full &&
            !files.length &&
            eligible.length === 1;
          const keywordPlan = (): ChatPlan =>
            planChat(prompt, seats, {
              team: review ? false : (team ?? true),
              review: review === true,
              capped,
              fullAccess: full,
              hasImages: files.some((f) => f.type.startsWith("image/")),
              ...(model && { model }),
              ...(context && { context }),
            });
          let plan: ChatPlan;
          // A selected lead or a one-agent turn is decidable locally. Consulting
          // another provider here would already have sent it the user's task.
          const greeting =
            !parent &&
            !files.length &&
            !full &&
            /^(?:hi|hey|hello|thanks|thank you)[.!?]*$/i.test(prompt);
          const automatic = !review && team !== false && model === undefined;
          const deadline = AbortSignal.timeout(
            limits.routing_timeout_ms ?? ROUTE_TIMEOUT_MS,
          );
          if (
            review ||
            !ask ||
            team === false ||
            model !== undefined ||
            greeting ||
            oneLead
          ) {
            plan = keywordPlan();
            if (oneLead)
              plan = {
                ...plan,
                agents: plan.agents.filter((a) => a.assignment === "lead"),
              };
          } else {
            try {
              const coordinatorContext = await untilAborted(deadline, () =>
                Promise.all([
                  projectContext(rt.project.root).then((n) =>
                    n.text.slice(0, 3000),
                  ),
                  projectFacts(rt.project.id).then((f) =>
                    renderProjection(f).slice(0, 2000),
                  ),
                  parent
                    ? chatHistory(rt.store, parent).then((h) => h.slice(-3000))
                    : Promise.resolve(""),
                ]),
              );
              plan = await chooseTeam(
                // Names and types only, so an image question is not routed to
                // a seat that cannot look at one. Not given to `planChat`,
                // whose keyword classifier would read a file name as a task.
                prompt +
                  (files.length
                    ? "\n\n[Attached: " +
                      files.map((f) => `${f.name} (${f.type})`).join(", ") +
                      "]"
                    : ""),
                coordinatorContext.filter(Boolean).join("\n\n"),
                eligible,
                ask,
                gpu,
                full,
                { signal: deadline },
              );
            } catch (error) {
              // 503 is "no router answered", not "this cannot be done": every
              // coordinator timed out or returned junk. The keyword router
              // still knows which seat can act, so the turn runs on it rather
              // than failing a task that had a perfectly good agent waiting.
              // A 409 (nothing connected that could do this) stays an error,
              // and so does a full-access turn: its guarantee of a lead that
              // can act is `chooseTeam`'s, and the keyword router does not
              // make it.
              if (full && deadline.aborted)
                throw new ChatError(
                  503,
                  "The routing deadline expired before a full-access lead was selected.",
                );
              if (
                full ||
                (!deadline.aborted &&
                  (!(error instanceof ChatError) || error.status !== 503))
              )
                throw error;
              const fallback = keywordPlan();
              plan = {
                ...fallback,
                reason:
                  fallback.reason +
                  " (The routing model did not answer in time, so the built-in router chose.)",
              };
            }
          }
          const modelLayers: Record<string, number> = {};
          for (const s of [
            ...plan.agents.map((a) => a.station),
            ...(plan.coordinator ? [plan.coordinator] : []),
          ]) {
            // Layer discovery is an optional hint. A stuck probe used during
            // routing must not hold the fallback lead behind the same promise.
            const n = automatic
              ? await untilAborted(deadline, () => gpu(s)).catch(
                  () => undefined,
                )
              : await gpu(s);
            if (n !== undefined && s.model) modelLayers[s.model] = n;
          }
          const writer = plan.agents.at(-1)?.station;
          const available =
            review && writer
              ? seats.filter(
                  (s) =>
                    s.id !== writer.id &&
                    s.harness !== writer.harness &&
                    (s.harness === "codex" || s.harness === "claude-code") &&
                    (s.role === "engineer" || s.role === "reviewer") &&
                    s.workspace === writer.workspace &&
                    !capped.includes(s.harness),
                )
              : [];
          const reviewer =
            available.find((s) => s.role === "reviewer") ?? available[0];
          return rt.queue.enqueue({
            prompt,
            workspace: plan.agents.at(-1)?.station.workspace ?? rt.project.root,
            stationIds: plan.agents.map((a) => a.station.id),
            chat: {
              ...identity,
              ...plan,
              submittedAt,
              routingMs: Date.now() - routingStarted,
              ...(review && {
                review: {
                  delivery: "manual" as const,
                  ...(reviewer && {
                    reviewer: { ...reviewer, role: "reviewer" as const },
                  }),
                  ...(check && { check }),
                },
              }),
              ...(files.length > 0 && { attachments: files }),
              ...(full && { access: "full" as const }),
              modelLayers,
              ...(gpuLayers !== undefined && { gpuLayers }),
            },
          });
        },
      );
      return reply.code(202).send(run);
    } catch (error) {
      if (error instanceof ChatError)
        return reply.code(error.status).send({ error: error.message });
      throw error;
    }
  });
}
