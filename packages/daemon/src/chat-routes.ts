import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  cappedHarnesses,
  checkBrief,
  DEFAULT_MAX_BRIEF_BYTES,
} from "@cuesheet/core";
import type { ProjectRuntime } from "./projects.js";
import type { HarnessProber, KnownHarnesses } from "./stations.js";
import type { UsageCache } from "./usage.js";
import {
  ChatError,
  chatIndex,
  chatModels,
  planChat,
  runMetadata,
  startChatTurn,
} from "./chat.js";
import { isRunId } from "./ids.js";
import { readChatMemory, saveChatMemory } from "./chat-memory.js";
import { readHardware } from "./hardware.js";

export function registerChatRoutes(
  app: FastifyInstance,
  runtimeFor: (
    req: FastifyRequest,
    reply: FastifyReply,
  ) => Promise<ProjectRuntime | null>,
  probe: HarnessProber,
  known: KnownHarnesses,
  usage: UsageCache,
) {
  app.get("/hardware", readHardware);
  app.route({
    method: ["GET", "PUT"],
    url: "/projects/:id/chat-memory",
    handler: async (req, reply) => {
      const rt = await runtimeFor(req, reply);
      if (!rt) return reply;
      try {
        if (req.method === "GET") return await readChatMemory(rt.project.root);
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
    const ids = new Set([
      ...configured.map((s) => s.harness),
      ...known().filter((id) => id !== "mock"),
    ]);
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
    const { prompt, parent, model, team, gpuLayers } = (req.body ??
      {}) as Record<string, unknown>;
    if (
      typeof prompt !== "string" ||
      !prompt.trim() ||
      (parent !== undefined && !isRunId(parent)) ||
      (model !== undefined && typeof model !== "string") ||
      (team !== undefined && typeof team !== "boolean") ||
      (gpuLayers !== undefined &&
        (typeof gpuLayers !== "number" ||
          !Number.isInteger(gpuLayers) ||
          gpuLayers < 0 ||
          gpuLayers > 1024))
    )
      return reply.code(400).send({
        error:
          "Invalid chat request. GPU layers must be an integer from 0 to 1024.",
      });
    const limits = rt.config().config.limits;
    const brief = checkBrief(
      prompt,
      limits.max_brief_bytes ?? DEFAULT_MAX_BRIEF_BYTES,
    );
    if (brief.refused) return reply.code(413).send({ error: brief.refused });
    try {
      const run = await startChatTurn(
        rt.store,
        parent,
        prompt,
        async (identity, context) => {
          const [seats, windows] = await Promise.all([models(rt), usage.get()]);
          const plan = planChat(prompt, seats, {
            ...(model && { model }),
            team: team ?? true,
            capped: cappedHarnesses(windows.harnesses, limits),
            ...(context && { context }),
          });
          return rt.queue.enqueue({
            prompt,
            workspace: plan.agents.at(-1)?.station.workspace ?? rt.project.root,
            stationIds: plan.agents.map((a) => a.station.id),
            chat: {
              ...identity,
              ...plan,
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
