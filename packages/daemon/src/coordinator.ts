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
import { ChatError, isUiWork, UI_MODEL, uiChange, uiLead } from "./chat.js";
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
/**
 * How long each coordinator took to route, remembered for the daemon's life.
 *
 * The order used to be fixed: a local model first, because it is free. On a
 * machine where that model does not fit in VRAM it routes on the CPU — a
 * 14B model took 25 s on the GPU this was measured on, against about 4 s for
 * Claude's smallest tier — and every turn paid that before any agent
 * started. A free router that makes each turn six times slower is not the
 * cheap option, so a coordinator that has proven slow is tried after the
 * others. Unmeasured ones keep their place: nothing is demoted on a guess.
 */
export interface RouteLatency {
  record(key: string, ms: number): void;
  get(key: string): number | undefined;
}

/** Above this a coordinator counts as slow and yields its turn. */
export const SLOW_ROUTE_MS = 8_000;
/** One coordinator's budget. A route is a few hundred tokens of JSON. */
export const ROUTE_TIMEOUT_MS = 30_000;

/**
 * How long a measurement counts. A demoted coordinator is only tried when the
 * others fail, so without an expiry one cold start would cost the free router
 * for the rest of the daemon's life. After this it is unmeasured again, keeps
 * its usual place, and the next route re-samples it.
 */
export const ROUTE_LATENCY_TTL_MS = 15 * 60_000;

export function createRouteLatency(now: () => number = Date.now): RouteLatency {
  const seen = new Map<string, { ms: number; at: number }>();
  const live = (key: string) => {
    const entry = seen.get(key);
    if (entry && now() - entry.at > ROUTE_LATENCY_TTL_MS) {
      seen.delete(key);
      return undefined;
    }
    return entry;
  };
  return {
    record(key, ms) {
      const last = live(key)?.ms;
      // Weighted to the newest, so one slow sample among fast ones fades.
      seen.set(key, {
        ms: last === undefined ? ms : last * 0.4 + ms * 0.6,
        at: now(),
      });
    },
    get: (key) => live(key)?.ms,
  };
}

export const routeKey = (s: Station) => s.harness + "/" + (s.model ?? "");

/** Fast and unmeasured first, in their given order; then slow, fastest first. */
export function orderByLatency(
  choices: readonly Station[],
  latency: RouteLatency,
): Station[] {
  const slow = (s: Station) => (latency.get(routeKey(s)) ?? 0) > SLOW_ROUTE_MS;
  return [
    ...choices.filter((s) => !slow(s)),
    ...choices
      .filter(slow)
      .sort((a, b) => latency.get(routeKey(a))! - latency.get(routeKey(b))!),
  ];
}

const sharedLatency = createRouteLatency();

/**
 * A prompt that is about the workspace: it asks to read or go through files,
 * or names one. A router that calls that a text-only "answer" sends it to a
 * model that cannot open a file, which then answers from the file *name* —
 * correct by luck at best. Measured: "what does server.mjs do?" was routed to
 * a local model that described a file it never read.
 */
export function readsWorkspace(prompt: string): boolean {
  // Library names that look like files ("Node.js", "Next.js") are about the
  // world, not the workspace, and code pasted into the prompt can be answered
  // from the prompt — so bare "code" and "source" are not workspace words,
  // and a fenced block is removed before looking for file names.
  const text = prompt
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(
      /\b(?:node|next|nuxt|vue|react|express|three|chart|d3|deno|ember|backbone|socket\.io)\.js\b/gi,
      " ",
    );
  return (
    /\b(?:read|open|look (?:at|through)|inspect|scan|list|go through|summari[sz]e|explain|review|describe|walk me through)\b[^.?!\n]*\b(?:files?|repo|repository|codebase|project|director(?:y|ies)|folders?)\b/i.test(
      text,
    ) ||
    /\b[\w./-]+\.(?:[cm]?[jt]sx?|py|rs|go|java|kt|swift|json|toml|ya?ml|md|css|scss|html?|c|cc|cpp|h|hpp|cs|rb|php|sh|ps1|sql)\b/i.test(
      text,
    ) ||
    // A path into the tree. Only explicit ones: "and/or" and "client/server"
    // have a slash too.
    /(?:^|[\s`'"(])(?:\.{1,2}\/|(?:src|lib|app|apps|packages|tests?|docs|scripts|components|pages|public)\/)[\w.-]/i.test(
      text,
    )
  );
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
  options: { latency?: RouteLatency; timeoutMs?: number } = {},
): Promise<ChatPlan> {
  const latency = options.latency ?? sharedLatency;
  const timeoutMs = options.timeoutMs ?? ROUTE_TIMEOUT_MS;
  if (!eligible.length)
    throw new ChatError(
      409,
      "Connect a provider or install an Ollama model in Project settings.",
    );
  const choices = orderByLatency(
    [...eligible]
      .reverse()
      .sort(
        (a, b) =>
          Number(b.harness === "ollama") - Number(a.harness === "ollama"),
      ),
    latency,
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
    "Spend as little as the work allows. Where a roster entry lists models, pick one: haiku for lookups and simple reads, sonnet for most coding, opus for hard reasoning, architecture, subtle bugs, and any UI work (components, styling, screens): UI work is always led by a Claude Code seat on opus. Where it lists efforts, pick one: low for short answers and lookups, medium for ordinary edits, high for multi-file changes or debugging, xhigh or max only when the task is genuinely hard. Helpers stay cheap: a local model, or haiku/sonnet at low or medium effort.",
    "Return only JSON with kind (one of answer, inspect, edit), lead (integer roster ID), lead_model and lead_effort (from that entry's lists, omit when it has none), helpers (empty array or objects with integer id, a specific task, and optional model and effort), and reason (short explanation).",
    JSON.stringify(roster),
    "Shared project memory and conversation: " + context.slice(-8000),
    "User task: " + prompt.slice(0, 12000),
  ].join("\n");
  const attempted = new Set<string>();
  for (const coordinator of choices) {
    if (attempted.has(coordinator.harness)) continue;
    attempted.add(coordinator.harness);
    const started = Date.now();
    try {
      let raw: string;
      try {
        raw = await ask(
          coordinator,
          brief,
          true,
          AbortSignal.timeout(timeoutMs),
          await gpu(coordinator),
        );
      } finally {
        // Recorded whether it answered, failed or timed out: a coordinator
        // that hangs is the slowest kind, not an unmeasured one.
        latency.record(routeKey(coordinator), Date.now() - started);
      }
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
      const routed = plan.kind as "edit" | "inspect" | "answer";
      // A request to build or change UI is an edit even when the router calls
      // it an answer: "create a cool ui for X" is not a question, and as an
      // answer it would stay on a local model that cannot touch the code.
      const edits = (requestsEdit || uiChange(command)) && !readOnly;
      const upgraded =
        !edits &&
        routed === "answer" &&
        readsWorkspace(command) &&
        eligible.some((s) => s.harness !== "ollama");
      const asked = edits ? "edit" : upgraded ? "inspect" : routed;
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
      const routerPick =
        eligible[plan.lead] && canLead(eligible[plan.lead]!)
          ? eligible[plan.lead]
          : eligible.find(canLead);
      // UI work is led by Claude Code on Opus, whatever the router picked.
      // Not for an "answer": a question about colours that needs no files is
      // text, and putting it on the dearest tier buys nothing.
      const ui = kind !== "answer" && isUiWork(command);
      const claude = ui
        ? eligible.filter((s) => s.harness === "claude-code" && canLead(s))
        : [];
      const opusReady = (s: Station) => !s.model || s.model === UI_MODEL;
      // The router's own pick when it already is an Opus-capable Claude seat,
      // so its model and effort choice still applies (`kept` below).
      let lead = claude.find(opusReady) ?? claude[0] ?? routerPick;
      if (routerPick && claude.includes(routerPick) && opusReady(routerPick))
        lead = routerPick;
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
      // Except when the substitution is ours: the router judged the task a
      // quick answer, which is a statement about its size even though it got
      // the seat wrong. Untuned, a Claude seat runs its default tier — the
      // one-sentence file question that motivated `readsWorkspace` ran on
      // Opus. Mid tier, low effort: enough to read a few files properly.
      const tuned = kept
        ? tuneSeat(lead, plan.lead_model, plan.lead_effort)
        : upgraded
          ? tuneSeat(lead, "sonnet", "low")
          : lead;
      // After the tuning above, which would otherwise undo it: the router may
      // have said sonnet, and the `upgraded` substitute is pinned to sonnet.
      // `uiLead` reads the seat as configured, so a pin in `cuesheet.toml`
      // still wins, and the effort the router chose is kept.
      const routedUi = ui ? uiLead(lead) : null;
      const uiModel = routedUi?.station.model;
      const tunedLead = uiModel ? { ...tuned, model: uiModel } : tuned;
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
          (routedUi?.note ?? "") +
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
