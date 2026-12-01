import { mkdtemp, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fitLocal,
  LOCAL_BRIEF_CHARS,
  LOCAL_CTX,
  run,
  resolveHost,
} from "@cuesheet/harness";
import {
  EFFORTS,
  type ChatTurn,
  type Effort,
  type Station,
} from "@cuesheet/core";
import { ChatError } from "./chat.js";
import type { HarnessProber } from "./stations.js";

export type ChatPlan = Pick<
  ChatTurn,
  "agents" | "reason" | "coordinator" | "kind"
>;
export type AskModel = (
  station: Station,
  brief: string,
  json: boolean,
  signal?: AbortSignal,
  layers?: number,
) => Promise<string>;
/**
 * Model tiers the coordinator may pick from, per provider. Only Claude Code's
 * aliases are stable enough to hard-code — they always mean "the latest of that
 * size". Codex model names churn with every release, so a Codex seat keeps its
 * own default model and the coordinator tunes only its effort.
 */
export const MODEL_TIERS: Readonly<Record<string, readonly string[]>> = {
  "claude-code": ["haiku", "sonnet", "opus"],
};
const TUNABLE_EFFORT = new Set(["claude-code", "codex"]);
/** Helpers gather context for the lead; paying `max` for that is waste. */
const HELPER_CEILING: Effort = "medium";
/** The model a Claude Code seat with no pinned model routes and summarises with. */
const ROUTER_TIER = "haiku";

const routeSchema = {
  type: "object",
  properties: {
    kind: { type: "string", enum: ["answer", "inspect", "edit"] },
    lead: { type: "integer", minimum: 0 },
    lead_model: { type: "string" },
    lead_effort: { type: "string", enum: [...EFFORTS] },
    helpers: {
      type: "array",
      maxItems: 2,
      items: {
        type: "object",
        properties: {
          id: { type: "integer", minimum: 0 },
          task: { type: "string" },
          model: { type: "string" },
          effort: { type: "string", enum: [...EFFORTS] },
        },
        required: ["id", "task"],
      },
    },
    reason: { type: "string" },
  },
  required: ["kind", "lead", "helpers", "reason"],
};

/**
 * Applies the coordinator's model and effort choice to a seat, ignoring
 * anything off the menu. A model pinned in `cuesheet.toml` wins: the user
 * chose it on purpose, and a router quietly overriding config is the kind of
 * surprise that makes two machines produce different work.
 */
export function tuneSeat(
  seat: Station,
  model: unknown,
  effort: unknown,
  ceiling: Effort = "max",
): Station {
  const tiers = MODEL_TIERS[seat.harness] ?? [];
  const tuned: Station = { ...seat };
  if (!seat.model && typeof model === "string" && tiers.includes(model))
    tuned.model = model;
  if (
    !seat.effort &&
    TUNABLE_EFFORT.has(seat.harness) &&
    typeof effort === "string" &&
    (EFFORTS as readonly string[]).includes(effort)
  ) {
    const level = Math.min(
      EFFORTS.indexOf(effort as Effort),
      EFFORTS.indexOf(ceiling),
    );
    tuned.effort = EFFORTS[level]!;
  }
  return tuned;
}

export function modelCaller(probe: HarnessProber): AskModel {
  return async (station, brief, json, signal, layers) => {
    const abort = AbortSignal.timeout(60000);
    const deadline = signal ? AbortSignal.any([signal, abort]) : abort;
    if (station.harness === "ollama") {
      const res = await fetch(
        resolveHost(process.env.OLLAMA_HOST) + "/api/chat",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          signal: deadline,
          body: JSON.stringify({
            model: station.model,
            stream: false,
            think: false,
            ...(json && { format: routeSchema }),
            keep_alive: "10m",
            // The harness's window, not a per-call size: a different `num_ctx`
            // reloads the model, and the helper and summary reuse it.
            options: {
              temperature: 0,
              num_predict: json ? 450 : 1200,
              num_ctx: LOCAL_CTX,
              ...(layers !== undefined && { num_gpu: layers }),
            },
            // Both ends survive: the routing rules come first, the request last.
            messages: [
              {
                role: "user",
                content: fitLocal(brief, LOCAL_BRIEF_CHARS, 4000),
              },
            ],
          }),
        },
      );
      if (!res.ok) throw Error("Ollama coordinator returned " + res.status);
      return String(
        ((await res.json()) as { message?: { content?: string } }).message
          ?.content ?? "",
      );
    }
    const bin = (await probe(station.harness)).binPath;
    if (!bin) throw Error("Coordinator executable unavailable.");
    const dir = await mkdtemp(join(tmpdir(), "cuesheet-router-"));
    try {
      const args =
        station.harness === "claude-code"
          ? [
              "-p",
              "--no-session-persistence",
              "--tools",
              "",
              "--strict-mcp-config",
            ]
          : [
              "exec",
              "--ephemeral",
              "--ignore-user-config",
              "--skip-git-repo-check",
              "--sandbox",
              "read-only",
              "--color",
              "never",
            ];
      // Routing and summarising are short structured jobs: an unpinned Claude
      // seat does them on the smallest tier, and every seat at low effort.
      const model =
        station.model ??
        (station.harness === "claude-code" ? ROUTER_TIER : undefined);
      if (model) args.push("--model", model);
      if (station.harness === "claude-code") args.push("--effort", "low");
      else args.push("-c", "model_reasoning_effort=low");
      if (station.harness === "codex") args.push("-");
      const result = await run(bin, args, {
        cwd: dir,
        stdin: brief,
        signal: deadline,
      });
      if (result.code !== 0)
        throw Error("Coordinator exited before returning a response.");
      return result.stdout.trim();
    } finally {
      await rmdir(dir).catch(() => undefined);
    }
  };
}
export async function chooseTeam(
  prompt: string,
  context: string,
  eligible: Station[],
  ask: AskModel,
  gpu: (s: Station) => Promise<number | undefined>,
  /**
   * A full-access turn: the user wants something *done* (often outside the
   * repo), so the lead must be a CLI that can act, whatever the router says.
   */
  needsTools = false,
): Promise<ChatPlan> {
  if (!eligible.length)
    throw new ChatError(
      409,
      "Connect a provider or install an Ollama model in Project settings.",
    );
  const choices = [...eligible]
    .reverse()
    .sort(
      (a, b) => Number(b.harness === "ollama") - Number(a.harness === "ollama"),
    );
  const roster = eligible.map((s, i) => ({
    id: i,
    provider: s.harness,
    model: s.model ?? "default",
    access:
      s.harness === "ollama"
        ? "text only, local and free"
        : s.role === "engineer"
          ? "workspace read/write"
          : "workspace read only",
    ...(!s.model &&
      MODEL_TIERS[s.harness] && { models: MODEL_TIERS[s.harness] }),
    ...(!s.effort && TUNABLE_EFFORT.has(s.harness) && { efforts: EFFORTS }),
  }));
  const brief = [
    "Choose a lead and zero to two read-only assistants for this task. Select a single agent for simple work. All agents already receive conversation history and the shared project notes. An answer from the notes is a text-only task. Prefer a local model for text-only work. An edit requires a workspace writer, inspection requires a workspace reader. Assign helpers only for separate useful tasks.",
    "Spend as little as the work allows. Where a roster entry lists models, pick one: haiku for lookups and simple reads, sonnet for most coding, opus only for hard reasoning, architecture or subtle bugs. Where it lists efforts, pick one: low for short answers and lookups, medium for ordinary edits, high for multi-file changes or debugging, xhigh or max only when the task is genuinely hard. Helpers stay cheap: a local model, or haiku/sonnet at low or medium effort.",
    "Return only JSON with kind (one of answer, inspect, edit), lead (integer roster ID), lead_model and lead_effort (from that entry's lists, omit when it has none), helpers (empty array or objects with integer id, a specific task, and optional model and effort), and reason (short explanation).",
    JSON.stringify(roster),
    "Shared project memory and conversation: " + context.slice(-8000),
    "User task: " + prompt.slice(0, 12000),
  ].join("\n");
  const attempted = new Set<string>();
  for (const coordinator of choices) {
    if (attempted.has(coordinator.harness)) continue;
    attempted.add(coordinator.harness);
    try {
      const raw = await ask(
        coordinator,
        brief,
        true,
        undefined,
        await gpu(coordinator),
      );
      const start = raw.indexOf("{"),
        end = raw.lastIndexOf("}");
      const plan = JSON.parse(raw.slice(start, end + 1)) as {
        kind: string;
        lead: number;
        lead_model?: unknown;
        lead_effort?: unknown;
        helpers?: {
          id: number;
          task: string;
          model?: unknown;
          effort?: unknown;
        }[];
        reason?: string;
      };
      if (
        !["edit", "inspect", "answer"].includes(plan.kind) ||
        !Number.isInteger(plan.lead)
      )
        continue;
      // A coordinator can notice the verification step and overlook the explicit edit preceding it.
      const command = prompt.trim();
      const requestsEdit =
        /^(?:please\s+)?(?:implement|refactor|rebuild|migrate|patch|fix)\b/i.test(
          command,
        ) ||
        /\b(?:create|edit|update|delete|rename|write)\s+(?:the\s+|a\s+)?(?:file\b|[\w./-]+\.[\w-]+\b)/i.test(
          command,
        );
      const readOnly =
        /\b(?:read.only (?:task|review)|do not (?:edit|modify|change|write)|without (?:editing|modifying|changing))\b/i.test(
          command,
        ) || /^(?:explain|plan|how|review|describe|why)\b/i.test(command);
      const asked =
        requestsEdit && !readOnly
          ? "edit"
          : (plan.kind as "edit" | "inspect" | "answer");
      // With no workspace agent at all, a small local router's "inspect" — or an
      // "edit" the prompt never asked for — is usually a writing task it misread. Refusing it outright leaves a
      // local-only setup unable to answer anything; answering from the chat
      // context — and saying so in the reason — is the useful failure. An
      // explicitly requested edit still refuses: nothing here can make one.
      const blind =
        (asked === "inspect" || (asked === "edit" && !requestsEdit)) &&
        eligible.every((s) => s.harness === "ollama");
      const kind = needsTools ? "edit" : blind ? "answer" : asked;
      // An attached image needs a lead that can look at it. Enforced here, not
      // left to the router: a 2 GB coordinator reads "[Attached: x.png
      // (image/png)]" and still picks itself. Only when a seat that can see
      // exists — with local models alone, the local lead says it cannot.
      const blindToImages = (s: Station) =>
        s.harness === "ollama" &&
        /\(image\//.test(prompt) &&
        eligible.some((e) => e.harness !== "ollama");
      const canLead = (s: Station) =>
        !blindToImages(s) &&
        (kind === "answer" ||
          (s.harness !== "ollama" &&
            (kind !== "edit" || s.role === "engineer")));
      const lead =
        eligible[plan.lead] && canLead(eligible[plan.lead]!)
          ? eligible[plan.lead]
          : eligible.find(canLead);
      if (!lead)
        throw new ChatError(
          409,
          "This task needs a connected workspace provider. Connect Codex or Claude Code in Project settings.",
        );
      const agents: ChatTurn["agents"] = [];
      for (const helper of (Array.isArray(plan.helpers)
        ? plan.helpers
        : []
      ).slice(0, 2)) {
        const seat = eligible[helper.id];
        if (
          !seat ||
          seat.workspace !== lead.workspace ||
          typeof helper.task !== "string" ||
          !helper.task.trim()
        )
          continue;
        const assignment = agents.length ? "scout" : "planner";
        agents.push({
          assignment,
          task: helper.task.trim().slice(0, 800),
          station: {
            ...tuneSeat(seat, helper.model, helper.effort, HELPER_CEILING),
            id: assignment + "/" + seat.id,
            role: seat.harness === "ollama" ? "worker" : "reviewer",
          },
        });
      }
      // The router's model and effort describe the seat it picked. When that
      // pick was refused and another seat substituted, the substitute keeps
      // its defaults rather than inheriting a choice made for something else.
      const kept = lead === eligible[plan.lead];
      const tunedLead = kept
        ? tuneSeat(lead, plan.lead_model, plan.lead_effort)
        : lead;
      agents.push({
        assignment: "lead",
        station:
          kind !== "edit" && lead.harness !== "ollama"
            ? { ...tunedLead, role: "reviewer" }
            : tunedLead,
      });
      return {
        coordinator,
        kind,
        agents,
        reason:
          (typeof plan.reason === "string"
            ? plan.reason.slice(0, 260)
            : "Assigned by " + coordinator.id) +
          (blind
            ? " (No workspace agent is available, either none is connected or all are at their usage cap, so this was answered from the chat context without reading files.)"
            : ""),
      };
    } catch (err) {
      if (err instanceof ChatError) throw err;
    }
  }
  throw new ChatError(
    503,
    "The available routing models could not return a valid assignment. Check provider status and retry.",
  );
}
