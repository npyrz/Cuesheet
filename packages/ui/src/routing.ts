/**
 * What the chat shows about routing and agent windows, kept out of the
 * components so the rules are testable (vitest does not collect `.tsx`).
 */
import type { ChatTurn, HarnessProbe, Station } from "@cuesheet/core";

const PROVIDER: Record<string, string> = {
  codex: "Codex",
  "claude-code": "Claude Code",
  ollama: "Ollama",
};
export const providerName = (id: string) => PROVIDER[id] ?? id;

/** Harness id → the model its probe says a model-less seat runs *now*. */
export type DefaultModels = Readonly<Record<string, string>>;

export function defaultModelsOf(
  probes: readonly Pick<HarnessProbe, "harness" | "defaultModel">[],
): DefaultModels {
  const known: Record<string, string> = {};
  for (const p of probes) if (p.defaultModel) known[p.harness] = p.defaultModel;
  return known;
}

/**
 * For the roster card, where the provider is printed beside it: the seat's
 * model, else the CLI's probed default, else "default model" — never the
 * provider's name again, which is what made "Claude Code · Claude Code" rows.
 */
export function seatModel(
  station: Pick<Station, "harness" | "model">,
  known: DefaultModels = {},
): string {
  return station.model ?? known[station.harness] ?? "default model";
}

/**
 * `opus · high`; `gpt-5-codex` when a live seat runs the CLI's default; the
 * provider's name when nothing better is known, because these labels often
 * stand alone. `known` is the *current* default, so callers pass it only for
 * a pending or live turn: a finished turn relabelled with today's config
 * would claim a model it may not have run.
 */
export function seatLabel(station: Station, known: DefaultModels = {}): string {
  return [
    station.model ?? known[station.harness] ?? providerName(station.harness),
    station.effort,
  ]
    .filter(Boolean)
    .join(" · ");
}

export interface RouteLine {
  /** Left column: what this line is about. */
  key: string;
  /** Right column: the decision. */
  value: string;
  tone?: "lead" | "helper" | "reason" | "meta" | "warn";
}

/**
 * The coordinator's decision as the lines the routing card types out. These
 * are the plan the daemon actually recorded — the card animates real data,
 * it never invents a "thought process" the router did not have.
 */
export function routeLines(chat: ChatTurn): RouteLine[] {
  const lines: RouteLine[] = [];
  if (chat.coordinator)
    lines.push({
      key: "router",
      value: `${seatLabel(chat.coordinator)} (${providerName(chat.coordinator.harness)})`,
      tone: "meta",
    });
  if (chat.kind) lines.push({ key: "task", value: chat.kind, tone: "meta" });
  if (chat.access === "full")
    lines.push({
      key: "access",
      value: "full: lead may run commands outside the project",
      tone: "warn",
    });
  for (const a of chat.agents) {
    const where =
      a.station.harness === "ollama"
        ? "local"
        : providerName(a.station.harness);
    lines.push({
      key: a.assignment,
      value:
        `${seatLabel(a.station)} · ${where}` + (a.task ? ` — ${a.task}` : ""),
      tone: a.assignment === "lead" ? "lead" : "helper",
    });
  }
  if (chat.review) {
    const reviewer = chat.review.reviewer;
    lines.push({
      key: "reviewer",
      value: reviewer
        ? seatLabel(reviewer) + " · read-only"
        : "Unavailable · this turn will require review",
      tone: reviewer ? "helper" : "warn",
    });
    if (chat.review.check)
      lines.push({ key: "check", value: chat.review.check.name, tone: "meta" });
  }
  if (chat.reason)
    lines.push({ key: "why", value: chat.reason, tone: "reason" });
  return lines;
}

/** `42s`, `3m 05s`, `1h 02m`. */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${String(s)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${String(m)}m ${String(s % 60).padStart(2, "0")}s`;
  return `${String(Math.floor(m / 60))}h ${String(m % 60).padStart(2, "0")}m`;
}

export type WindowState = "open" | "min" | "max" | "closed";

/**
 * Grid rows for the agent windows: a minimized window is just its title bar,
 * an open one shares the space (the lead twice as much, it does the work),
 * and a maximized one takes everything while the rest collapse to bars.
 * Closed windows are not laid out at all.
 */
export function windowRows(
  windows: readonly { id: string; lead: boolean }[],
  state: Readonly<Record<string, WindowState>>,
): string {
  const max = windows.find((w) => state[w.id] === "max");
  return windows
    .filter((w) => state[w.id] !== "closed")
    .map((w) => {
      const s = state[w.id] ?? "open";
      if (max) return w.id === max.id ? "minmax(0, 1fr)" : "auto";
      if (s === "min") return "auto";
      return w.lead ? "minmax(120px, 2fr)" : "minmax(100px, 1fr)";
    })
    .join(" ");
}

/** Prompts for an empty chat, as Codex offers: one click fills the composer. */
export const SUGGESTIONS = [
  "Explain how this project is structured and where to start",
  "Find a bug or failing test and fix it",
  "Review my uncommitted changes for problems",
  "Suggest three improvements, ranked by impact",
] as const;
