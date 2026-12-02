/**
 * The terminal pane's model: how daemon terminal events become lines on
 * screen. Pure so it is tested; `TerminalPane.tsx` only draws the result.
 *
 * Not to be confused with the agent output windows beside a chat turn —
 * those show what an *agent* ran. This is the user's own shell.
 */
import { apiOrigin } from "./api/base.js";

export type TerminalEvent =
  | { seq: number; type: "output"; stream: "stdout" | "stderr"; text: string }
  | { seq: number; type: "start"; command: string; cwd: string }
  | {
      seq: number;
      type: "exit";
      code: number | null;
      cwd: string;
      stopped: boolean;
      ms: number;
    }
  | { seq: number; type: "closed" };

export interface TerminalInfo {
  id: string;
  projectId: string;
  title: string;
  cwd: string;
  shell: string;
  running: string | null;
  createdAt: string;
}

export interface Line {
  seq: number;
  kind: "out" | "err" | "cmd" | "exit" | "note";
  text: string;
}

export interface Screen {
  lines: Line[];
  seq: number;
  cwd: string | null;
  running: string | null;
  closed: boolean;
}

export const MAX_LINES = 4000;

export const blankScreen: Screen = {
  lines: [],
  seq: 0,
  cwd: null,
  running: null,
  closed: false,
};

// CSI, OSC and the two-byte escapes. The pane renders plain text; colour
// codes from a tool that ignored NO_COLOR would otherwise print as garbage.
const ANSI =
  // eslint-disable-next-line no-control-regex
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;

export function stripAnsi(text: string): string {
  // A bare carriage return (progress bars) keeps only what was drawn last.
  const plain = text.replace(ANSI, "");
  const cr = plain.lastIndexOf("\r");
  return cr === -1 ? plain : plain.slice(cr + 1);
}

function seconds(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Fold one event into the screen. Events at or below the last sequence
 * number are ignored, which makes a reconnect's backlog replay idempotent.
 */
export function apply(screen: Screen, e: TerminalEvent): Screen {
  if (e.seq <= screen.seq) return screen;
  let line: Line | null = null;
  let { cwd, running, closed } = screen;
  switch (e.type) {
    case "output":
      line = {
        seq: e.seq,
        kind: e.stream === "stderr" ? "err" : "out",
        text: stripAnsi(e.text),
      };
      break;
    case "start":
      cwd = e.cwd;
      running = e.command;
      line = { seq: e.seq, kind: "cmd", text: e.command };
      break;
    case "exit":
      cwd = e.cwd;
      running = null;
      if (e.stopped || e.code !== 0)
        line = {
          seq: e.seq,
          kind: "exit",
          text: e.stopped
            ? `stopped after ${seconds(e.ms)}`
            : `exit ${e.code ?? "?"} · ${seconds(e.ms)}`,
        };
      break;
    case "closed":
      closed = true;
      running = null;
      line = { seq: e.seq, kind: "note", text: "terminal closed" };
      break;
  }
  const lines = line ? [...screen.lines, line] : screen.lines;
  return {
    lines:
      lines.length > MAX_LINES ? lines.slice(lines.length - MAX_LINES) : lines,
    seq: e.seq,
    cwd,
    running,
    closed,
  };
}

/** The last path segment, for a compact prompt. */
export function shortCwd(cwd: string | null): string {
  if (!cwd) return "";
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) ?? cwd;
}

/** Earlier commands, newest last, without consecutive repeats. */
export function remember(history: string[], command: string): string[] {
  const c = command.trim();
  if (!c || history.at(-1) === c) return history;
  return [...history, c].slice(-100);
}

export function terminalSocketUrl(projectId: string, id: string): string {
  const path = `/api/projects/${encodeURIComponent(projectId)}/terminals/${encodeURIComponent(id)}/ws`;
  const origin = apiOrigin();
  if (origin !== "") return `${origin.replace(/^http/, "ws")}${path}`;
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  return `${scheme}//${location.host}${path}`;
}
