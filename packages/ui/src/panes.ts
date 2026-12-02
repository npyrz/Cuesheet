/**
 * Which panes the workspace shows, remembered between launches.
 *
 * The layout is one centre column — the thread, or the git view — with two
 * optional companions: a **side panel** on the right (agent output or the
 * browser, one at a time, because two narrow columns help nobody) and a
 * **terminal drawer** under the centre. Both are toggled from the header and
 * by keyboard, and both survive a restart because someone who works with the
 * terminal open wants it open tomorrow.
 *
 * Parsing is forgiving on purpose: this reads `localStorage`, which a
 * previous build (or a person with devtools) may have written anything into.
 */

export type Side = "agents" | "browser" | null;

export interface Panes {
  side: Side;
  terminal: boolean;
  /** Drawer height in pixels. */
  terminalHeight: number;
  sideWidth: number;
}

// Nothing open beside the thread at first: the agent output opens itself
// from a running turn's "watch" link, and an empty panel is just noise.
export const DEFAULT_PANES: Panes = {
  side: null,
  terminal: false,
  terminalHeight: 260,
  sideWidth: 520,
};

export const TERMINAL_MIN = 140;
export const SIDE_MIN = 340;

const clamp = (n: number, lo: number, hi: number) =>
  Math.min(hi, Math.max(lo, n));

export function clampTerminal(px: number, viewport: number): number {
  return Math.round(
    clamp(px, TERMINAL_MIN, Math.max(TERMINAL_MIN, viewport * 0.7)),
  );
}

export function clampSide(px: number, viewport: number): number {
  return Math.round(clamp(px, SIDE_MIN, Math.max(SIDE_MIN, viewport * 0.6)));
}

export function parsePanes(raw: string | null): Panes {
  if (!raw) return DEFAULT_PANES;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return DEFAULT_PANES;
  }
  if (typeof value !== "object" || value === null) return DEFAULT_PANES;
  const v = value as Record<string, unknown>;
  const num = (x: unknown, d: number) =>
    typeof x === "number" && Number.isFinite(x) ? x : d;
  return {
    side:
      v["side"] === "agents" || v["side"] === "browser" || v["side"] === null
        ? (v["side"] as Side)
        : DEFAULT_PANES.side,
    terminal:
      typeof v["terminal"] === "boolean"
        ? v["terminal"]
        : DEFAULT_PANES.terminal,
    terminalHeight: num(v["terminalHeight"], DEFAULT_PANES.terminalHeight),
    sideWidth: num(v["sideWidth"], DEFAULT_PANES.sideWidth),
  };
}

/** Clicking the open side panel's button closes it; any other opens that one. */
export function toggleSide(p: Panes, side: Exclude<Side, null>): Panes {
  return { ...p, side: p.side === side ? null : side };
}

export type PaneKey = "terminal" | "browser" | "agents" | null;

/**
 * The workspace shortcuts: Ctrl/⌘+J terminal, Ctrl/⌘+Shift+B browser,
 * Ctrl/⌘+Shift+A agents. J is the terminal toggle most editors already
 * taught people.
 */
export function paneShortcut(e: {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}): PaneKey {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return null;
  const k = e.key.toLowerCase();
  if (k === "j" && !e.shiftKey) return "terminal";
  if (k === "b" && e.shiftKey) return "browser";
  if (k === "a" && e.shiftKey) return "agents";
  return null;
}

/**
 * A shortcut as the platform writes it: `⇧⌘B` on a Mac, where the handler
 * above accepts ⌘, and `Ctrl+Shift+B` everywhere else. The platform comes
 * from the Electron bridge when there is one; in a browser, from
 * `navigator.platform`.
 */
export function shortcutLabel(
  platform: string | undefined,
  key: string,
  shift = false,
): string {
  const mac = platform === "darwin" || /Mac|iPhone|iPad/.test(platform ?? "");
  return mac
    ? (shift ? "⇧" : "") + "⌘" + key.toUpperCase()
    : "Ctrl+" + (shift ? "Shift+" : "") + key.toUpperCase();
}
