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

/** The Claude Code tier every UI turn is led on. See `isUiWork`. */
export const UI_MODEL = "opus";

/**
 * A prompt about user-interface work: components, styling, layout of a screen,
 * anything someone will look at. Such a turn is led by Claude Code on Opus,
 * a standing user preference, enforced in code rather than asked of the router
 * for the same reason the image rule is: a small local router reads the
 * request and picks itself anyway.
 *
 * Deliberately narrow, because a false positive puts an ordinary turn on the
 * most expensive tier. Words that are UI words only some of the time are left
 * out: bare "interface" (this codebase is full of TypeScript ones), "design"
 * ("design the schema"), "layout" ("directory layout"), "react" ("the daemon
 * should react to…"), "page" ("a page of results").
 */
export function isUiWork(prompt: string): boolean {
  // Pasted code is evidence about the code, not about what is being asked.
  const text = prompt.replace(/```[\s\S]*?(?:```|$)/g, " ");
  return (
    /\b(?:ui|ux|gui|frontend|front[- ]end|user[- ]interfaces?|css|scss|sass|tailwind|stylesheets?|styling|restyle|responsive|dark mode|light mode|themes?|theming|animations?|animate|buttons?|modals?|dialogs?|sidebars?|nav ?bars?|toolbars?|tooltips?|dropdowns?|icons?|fonts?|typography|colou?r schemes?|look and feel|mock-?ups?|wireframes?)\b/i.test(
      text,
    ) ||
    /\b(?:landing|login|sign-?in|settings|home|web)\s?pages?\b/i.test(text) ||
    /\b(?:react|vue|svelte|angular)\s+(?:components?|apps?|hooks?|views?)\b/i.test(
      text,
    ) ||
    /\b[\w./-]+\.(?:tsx|jsx|css|scss|sass|less|html?|vue|svelte)\b/i.test(text)
  );
}

/**
 * UI work that asks for something to be built or changed, rather than a
 * question about UI. Both routers otherwise classify by their own verbs, and
 * neither knew "restyle" or "polish" — so "restyle the toolbar" was a
 * conversation, and "create a cool ui" could be judged a text answer.
 */
export function uiChange(prompt: string): boolean {
  return (
    isUiWork(prompt) &&
    /\b(?:create|make|build|add|design|redesign|restyle|style|polish|improve|tweak|fix|update|change|rework|redo)\b/i.test(
      prompt,
    )
  );
}

/**
 * The lead of a UI turn, and what the routing card should say about it. A
 * model pinned in `cuesheet.toml` is kept, for the reason `tuneSeat` gives;
 * the note says so instead of letting the user assume Opus ran.
 */
export function uiLead(seat: Station): { station: Station; note: string } {
  if (seat.harness !== "claude-code")
    return {
      station: seat,
      note: " (UI work goes to Claude Opus; no Claude Code seat could lead.)",
    };
  if (seat.model && seat.model !== UI_MODEL)
    return {
      station: seat,
      note: ` (UI work goes to Claude Opus; seat pinned to ${seat.model}.)`,
    };
  return {
    station: { ...seat, model: UI_MODEL },
    note: " (UI work: Claude Opus.)",
  };
}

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

export function planChat(
  prompt: string,
  seats: Station[],
  options: {
    model?: string;
    team: boolean;
    fullAccess?: boolean;
    review?: boolean;
    hasImages?: boolean;
    capped: readonly string[];
    context?: string;
  },
): Pick<ChatTurn, "agents" | "reason" | "kind"> {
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
  const asksChange =
    /\b(fix|make|add|build|implement|update|create|rename|change|remove|edit|write|refactor|migrate|rebuild|optimi[sz]e|install|test|patch|delete)\b/i.test(
      classify,
    ) || uiChange(classify);
  const readOnly =
    /\b(?:read[- ]only (?:task|review)|do not (?:edit|modify|change|write)|without (?:editing|modifying|changing))\b/i.test(
      classify,
    );
  const findAndFix = /^find\b.*\b(?:and|then) (?:fix|patch|repair)\b/is.test(
    classify.trim(),
  );
  const changes =
    options.review ||
    options.fullAccess ||
    (!textOnly && !readOnly && (!inquiry || findAndFix) && asksChange);
  const inspect =
    options.hasImages ||
    readsWorkspace(classify) ||
    (!textOnly &&
      /\b(repo|codebase|project|files?|function|bug|tests?|module|workspace|implementation)\b/i.test(
        classify,
      ));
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
  const canLead = (s: Station) =>
    (!changes || (s.role === "engineer" && s.harness !== "ollama")) &&
    (!inspect || s.harness !== "ollama");
  let selected: Station | undefined;
  if (options.model !== undefined) {
    const matches = seats.filter((s) => s.id === options.model);
    if (matches.length > 1)
      throw new ChatError(
        409,
        `Model ID "${options.model}" matches multiple seats. Give the configured Station a unique ID.`,
      );
    selected = matches[0];
    if (!selected || selected.role === "caller")
      throw new ChatError(
        409,
        `Selected model "${options.model}" is unavailable. Check its setup and sign-in.`,
      );
    if (options.capped.includes(selected.harness))
      throw new ChatError(
        409,
        `Selected model "${options.model}" has reached its provider usage cap.`,
      );
    if (!canLead(selected))
      throw new ChatError(
        409,
        `Selected model "${options.model}" cannot lead this turn. It requires ${changes ? "a workspace writer" : "a workspace reader"}.`,
      );
  }
  // UI work goes to Claude Code on Opus — the same rule `chooseTeam` enforces,
  // so a turn the routing model failed on lands where it would have. A seat
  // the user picked (`options.model`) still wins: that is a choice made for
  // this turn, and the rule is a default.
  const ui = (changes || inspect || analysis) && isUiWork(classify);
  const claude = ui
    ? ranked.filter((s) => s.harness === "claude-code" && canLead(s))
    : [];
  const picked =
    selected ??
    claude.find((s) => !s.model || s.model === UI_MODEL) ??
    claude[0] ??
    ranked.find(canLead);
  if (!picked)
    throw new ChatError(
      409,
      changes || inspect
        ? "This task needs an available workspace agent. Choose or configure Claude Code or Codex."
        : "No eligible model is available. Check model setup, sign-in, and usage.",
    );
  // A selected seat without a configured model keeps its CLI default, even on UI work.
  const routedUi = ui && !selected ? uiLead(picked) : null;
  const lead = routedUi?.station ?? picked;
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
  const kind = changes ? "edit" : inspect ? "inspect" : "answer";
  agents.push({
    assignment: "lead",
    station:
      kind !== "edit" && lead.role === "engineer"
        ? { ...lead, role: "reviewer" }
        : lead,
  });
  const label = options.model
    ? "Selected model"
    : changes
      ? "Workspace edits"
      : inspect
        ? "Project inspection"
        : analysis
          ? "Analysis and planning"
          : "Conversation";
  return {
    agents,
    kind,
    reason:
      label +
      (options.review ? " · Review required" : options.team ? "" : " · Solo") +
      (routedUi?.note ?? ""),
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
