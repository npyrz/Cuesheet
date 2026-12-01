import { randomUUID } from "node:crypto";
import {
  isTerminalStatus,
  type ChatTurn,
  type HarnessProbe,
  type Run,
  type Station,
} from "@cuesheet/core";
import { allHarnessSetup } from "@cuesheet/core/setup";
import type { RunStore } from "./store.js";

export class ChatError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function chatModels(
  configured: Station[],
  probes: HarnessProbe[],
  root: string,
): Station[] {
  const available = new Map(
    probes.filter((p) => p.installed && p.authed).map((p) => [p.harness, p]),
  );
  const supported = allHarnessSetup().map((provider) => provider.id);
  const seats: Station[] = configured
    .filter((s) => {
      const p = available.get(s.harness);
      return (
        supported.includes(s.harness) &&
        s.role !== "caller" &&
        p &&
        (s.harness !== "ollama" || (s.model && p.models?.includes(s.model)))
      );
    })
    .map((s) => ({ ...s, workspace: s.workspace ?? root }));
  for (const harness of supported) {
    const p = available.get(harness);
    if (
      !p ||
      (harness !== "ollama" && configured.some((s) => s.harness === harness))
    )
      continue;
    if (harness === "ollama") {
      // Small local jobs should not page in the largest model just because its name sorts first.
      const bySize = [...(p.models ?? [])].sort(
        (a, b) =>
          (p.modelBytes?.[a] ?? Infinity) - (p.modelBytes?.[b] ?? Infinity),
      );
      for (const model of bySize.filter(
        (m) => !seats.some((s) => s.harness === "ollama" && s.model === m),
      ))
        seats.push({
          id: "ollama/" + model,
          harness,
          model,
          workspace: root,
          role: "worker",
        });
    } else
      seats.push({
        id: harness,
        harness,
        workspace: root,
        role: "engineer",
        paths: ["**"],
        deny: [".git/**"],
      });
  }
  return seats;
}

export function planChat(
  prompt: string,
  seats: Station[],
  options: {
    model?: string;
    team: boolean;
    capped: readonly string[];
    context?: string;
  },
): Pick<ChatTurn, "agents" | "reason"> {
  const text = prompt.trim();
  const classify = /^(yes|continue|go ahead|do (it|that)|proceed)\b/i.test(text)
    ? (options.context ?? "") + " " + text
    : text;
  const inquiry =
    /^(what|why|how (?:does|do|would|can)|explain|describe|summari[sz]e|review|analy[sz]e|compare|plan|inspect|find|list|where|which)\b/i.test(
      classify.trim(),
    );
  const textOnly =
    /\b(poem|story|paragraph|haiku|email|project memory|project notes)\b/i.test(
      classify,
    ) && !/\b(file|repo|codebase|disk)\b/i.test(classify);
  const changes =
    !textOnly &&
    !inquiry &&
    /\b(fix|make|add|build|implement|update|create|rename|change|remove|edit|write|refactor|migrate|rebuild|optimi[sz]e|install|test|patch|delete)\b/i.test(
      classify,
    );
  const inspect =
    !textOnly &&
    /\b(repo|codebase|project|files?|function|bug|tests?|module|workspace|implementation)\b/i.test(
      classify,
    );
  const analysis =
    /\b(design|plan|explain|review|architecture|analy[sz]e)\b/i.test(classify);
  const eligible = seats.filter(
    (s) => !options.capped.includes(s.harness) && s.role !== "caller",
  );
  const preference = changes
    ? ["codex", "claude-code"]
    : inspect || analysis
      ? ["claude-code", "codex", "ollama"]
      : ["ollama", "claude-code", "codex"];
  const rank = (s: Station) => {
    const i = preference.indexOf(s.harness);
    return i < 0 ? 9 : i;
  };
  const ranked = [...eligible].sort((a, b) => rank(a) - rank(b));
  const lead = ranked.find(
    (s) =>
      (!options.model || options.model === s.id) &&
      (!changes || s.role === "engineer") &&
      (!inspect || s.harness !== "ollama"),
  );
  if (!lead)
    throw new ChatError(
      409,
      changes || inspect
        ? "This task needs an available workspace agent. Choose or configure Claude Code or Codex."
        : "No eligible model is available. Check model setup, sign-in, and usage.",
    );
  const agents: ChatTurn["agents"] = [];
  if (options.team && (changes || analysis || inspect)) {
    const pool = eligible.filter(
      (s) =>
        s.workspace === lead.workspace &&
        ["ollama", "codex", "claude-code"].includes(s.harness),
    );
    const planner =
      pool.find((s) => s.harness === "ollama") ??
      pool.find((s) => s.harness !== lead.harness) ??
      pool[0];
    if (planner)
      agents.push({
        assignment: "planner",
        station: {
          ...planner,
          id: "planner/" + planner.id,
          role: planner.harness === "ollama" ? "worker" : "reviewer",
        },
      });
    const scout =
      pool.find(
        (s) => s.harness !== "ollama" && s.harness !== planner?.harness,
      ) ?? pool.find((s) => s.harness !== "ollama");
    if (
      scout &&
      changes &&
      (classify.length > 200 ||
        /\b(rebuild|migrate|refactor|architecture)\b/i.test(classify))
    )
      agents.push({
        assignment: "scout",
        station: { ...scout, role: "reviewer", id: "scout/" + scout.id },
      });
  }
  agents.push({ assignment: "lead", station: lead });
  return {
    agents,
    reason: options.model
      ? "Selected model"
      : changes
        ? "Workspace edits"
        : inspect
          ? "Project inspection"
          : analysis
            ? "Analysis and planning"
            : "Conversation",
  };
}

export async function runMetadata(store: RunStore, id: string) {
  return store.metadata
    ? store.metadata(id)
    : ((await store.get(id))?.run ?? null);
}

export async function chatHistory(store: RunStore, parent: string) {
  const turns: string[] = [];
  let id: string | undefined = parent;
  for (let i = 0; i < 8 && id; i++) {
    const run = await runMetadata(store, id);
    if (!run?.chat) break;
    turns.unshift(
      "User: " +
        run.prompt.slice(0, 1500) +
        // A follow-up often says "that screenshot"; without the path the
        // agent cannot find it again.
        (run.chat.attachments?.length
          ? "\n[Attached: " +
            run.chat.attachments.map((a) => a.path).join(", ") +
            "]"
          : "") +
        "\nAssistant: " +
        (run.result?.answer ?? run.error ?? run.status).slice(-3000),
    );
    id = run.chat.parent;
  }
  return turns.join("\n\n").slice(-12000);
}

export interface ChatHead {
  id: string;
  title: string;
  latest: string;
}
const indexes = new WeakMap<RunStore, Promise<Map<string, ChatHead>>>();
export function chatIndex(store: RunStore) {
  let index = indexes.get(store);
  if (!index) {
    index = store
      .list()
      .then((runs) => {
        const heads = new Map<string, ChatHead>();
        for (const r of runs)
          if (r.chat && !heads.has(r.chat.id))
            heads.set(r.chat.id, {
              id: r.chat.id,
              title: r.chat.title,
              latest: r.id,
            });
        return heads;
      })
      .catch((err: unknown) => {
        indexes.delete(store);
        throw err;
      });
    indexes.set(store, index);
  }
  return index;
}

const submitting = new Set<string>();

export async function startChatTurn(
  store: RunStore,
  parent: string | undefined,
  prompt: string,
  submit: (
    identity: Pick<ChatTurn, "id" | "title" | "parent">,
    context?: string,
  ) => Promise<Run>,
) {
  const heads = await chatIndex(store);
  const prior = parent ? await runMetadata(store, parent) : null;
  if (parent && !prior?.chat)
    throw new ChatError(404, "Chat turn was not found in this project.");
  const id = prior?.chat?.id ?? randomUUID();
  const title =
    prior?.chat?.title ?? prompt.replace(/\s+/g, " ").trim().slice(0, 80);
  if (
    prior &&
    (submitting.has(id) ||
      !isTerminalStatus(prior.status) ||
      heads.get(id)?.latest !== parent)
  )
    throw new ChatError(
      409,
      "Wait for the current turn to finish and reply to the latest turn.",
    );
  // Readers keep seeing the last committed turn while a window submits its successor.
  submitting.add(id);
  try {
    const run = await submit(
      { id, title, ...(parent && { parent }) },
      prior?.prompt,
    );
    heads.set(id, { id, title, latest: run.id });
    return run;
  } finally {
    submitting.delete(id);
  }
}
