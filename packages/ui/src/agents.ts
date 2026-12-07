/**
 * The agent panel's model: what each agent's stream says, line by line, and
 * the telemetry the panel draws over it (elapsed time, activity, tokens).
 *
 * Pure, so a test reaches it; `ChatParts.tsx` only draws the result. Every
 * figure here is read off events the agent actually emitted: the panel's
 * decoration is animation, never invented numbers.
 */
import type { Run, RunEvent } from "@cuesheet/core";
import { isTerminalStatus } from "@cuesheet/core/types";

export type AgentState =
  "queued" | "running" | "done" | "failed" | "stopped" | "skipped";

export type LineKind =
  "out" | "cmd" | "file" | "tool" | "step" | "meta" | "err" | "done" | "fail";

export interface AgentLine {
  kind: LineKind;
  text: string;
  /** Repeats of the same line in a row, folded into one ("× 3"). */
  count?: number;
}

// ── Concise view ─────────────────────────────────────────────────────────────
//
// The console's default. It says what the agent is *doing* — "Searching for
// 'commons'", "Edited chat.ts", "Running tests" — and never the command line
// or what it printed. A PowerShell invocation wrapping a ripgrep pipeline is
// 300 characters that say "searching", and the 125 lines it returned are the
// model's input, not news. The raw view keeps all of it one click away.
//
// Summaries are read off the command and the tool's input only. Nothing here
// guesses at what a result *meant*; a failed command says it failed, by its
// exit code, because that is the one part of a result worth a line.

const clip = (s: string, n: number) =>
  s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s;

/** The last two segments of a path: enough to recognise, short enough to read. */
export function shortPath(p: string): string {
  const parts = p
    .replace(/^["']|["']$/g, "")
    .split(/[\\/]+/)
    .filter(Boolean);
  return parts.slice(-2).join("/") || p;
}

const SHELLS =
  /^(?:"[^"]*[\\/])?(?:[\w.-]*[\\/])*(?:bash|zsh|sh|pwsh|powershell|cmd)(?:\.exe)?"?$/i;

/**
 * The command a shell wrapper runs. Codex reports every command as the shell
 * invocation that carried it — `/bin/zsh -lc "…"` on macOS, a full
 * `powershell.exe -Command "…"` path on Windows — so the wrapper is peeled
 * off before anything is recognised.
 */
export function unwrapShell(command: string): string {
  const m =
    /^\s*("[^"]+"|\S+)\s+(?:-NoProfile\s+|-NoLogo\s+|-NonInteractive\s+)*(?:-lc|-c|-Command|\/c|\/s \/c)\s+([\s\S]*)$/i.exec(
      command,
    );
  if (!m || !SHELLS.test(m[1]!)) return command.trim();
  let inner = m[2]!.trim();
  const q = inner[0];
  if ((q === '"' || q === "'") && inner.endsWith(q))
    inner = inner.slice(1, -1).replace(/\\(["\\])/g, "$1");
  return inner.trim();
}

/** The first argument that is not a flag, unquoted. */
function firstArg(args: string[]): string | undefined {
  const a = args.find((x) => !x.startsWith("-"));
  return a?.replace(/^["']|["']$/g, "");
}

// Plumbing, not intent: `pwd && rg …` is a search, and `for f in …; do cat`
// is a read. Shell keywords land here too, because the split below is by
// separator, not by grammar.
const TRIVIAL =
  /^(?:pwd|cd|set-location|sl|echo|write-output|write-host|true|:|export|set|for|foreach|if|while|do|then|else|fi|done|select-object|sort-object|sort|uniq|wc|out-string)$/i;

/** Split on `&&`, `||`, `;` and `|` outside quotes: `rg 'a|b'` is one search. */
function segments(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote) {
      cur += c;
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
      cur += c;
    } else if (c === ";" || c === "|" || line.startsWith("&&", i)) {
      out.push(cur);
      cur = "";
      if (line[i + 1] === c) i++;
    } else cur += c;
  }
  out.push(cur);
  return out;
}

const GIT: Record<string, string> = {
  status: "Checking git status",
  diff: "Reviewing changes",
  log: "Reading git history",
  show: "Inspecting a commit",
  blame: "Reading git history",
  add: "Staging changes",
  commit: "Committing",
  checkout: "Switching branches",
  switch: "Switching branches",
  branch: "Checking branches",
  stash: "Stashing changes",
  grep: "Searching the code",
};

/** One shell segment as a short phrase, or null when it says nothing. */
function describeSegment(segment: string): string | null {
  const words = segment.trim().split(/\s+/);
  const prog = (words[0] ?? "")
    .replace(/^["']|["']$/g, "")
    .split(/[\\/]/)
    .pop()!
    .replace(/\.(?:exe|cmd|ps1)$/i, "")
    .toLowerCase();
  const args = words.slice(1);
  const sub = firstArg(args)?.toLowerCase() ?? "";
  if (!prog || TRIVIAL.test(prog) || /^[$[(]/.test(prog)) return null;
  switch (prog) {
    case "rg":
    case "grep":
    case "egrep":
    case "findstr":
    case "select-string":
    case "ag": {
      if (args.includes("--files")) return "Listing files";
      // The pattern, quoted, when it is short and plainly a search term. A
      // regex full of escapes is code, and the user asked not to see code.
      const quoted = /(['"])(.{1,40}?)\1/.exec(args.join(" "))?.[2];
      return quoted && !/[\\{}()[\]^$]/.test(quoted)
        ? `Searching for “${quoted}”`
        : "Searching the code";
    }
    case "cat":
    case "type":
    case "get-content":
    case "gc":
    case "head":
    case "tail":
    case "less":
    case "more":
    case "bat": {
      const file = firstArg(args);
      return file ? "Reading " + shortPath(file) : "Reading a file";
    }
    case "sed":
    case "awk":
      return /-n\b/.test(args.join(" ")) || prog === "awk"
        ? "Reading a file"
        : "Editing a file";
    case "ls":
    case "dir":
    case "get-childitem":
    case "gci":
    case "find":
    case "fd":
    case "tree":
      return "Listing files";
    case "git":
      return GIT[sub] ?? ("Running git " + sub).trim();
    case "npm":
    case "pnpm":
    case "yarn":
    case "bun":
    case "npx":
    case "vitest":
    case "jest":
    case "tsc":
    case "eslint":
    case "prettier": {
      const line = segment.toLowerCase();
      if (/\b(?:vitest|jest|test|mocha)\b/.test(line)) return "Running tests";
      if (/\b(?:typecheck|tsc)\b/.test(line)) return "Type-checking";
      if (/\b(?:lint|eslint)\b/.test(line)) return "Linting";
      if (/\b(?:prettier|format)\b/.test(line)) return "Checking formatting";
      if (/\bbuild\b/.test(line)) return "Building";
      if (/\b(?:install|ci|add)\b/.test(line)) return "Installing packages";
      return "Running " + prog + (sub ? " " + sub : "");
    }
    case "node":
    case "python":
    case "python3":
    case "py":
    case "deno":
    case "tsx":
    case "ts-node":
      return "Running a script";
    case "apply_patch":
      return "Applying a patch";
    case "mkdir":
    case "new-item":
    case "touch":
      return "Creating files";
    case "rm":
    case "del":
    case "remove-item":
      return "Removing files";
    case "cp":
    case "mv":
    case "copy-item":
    case "move-item":
      return "Moving files";
    case "curl":
    case "wget":
    case "invoke-webrequest":
    case "invoke-restmethod":
      return "Fetching a URL";
    default:
      return "Running " + clip(prog, 24);
  }
}

/** A shell command as what it is for: "Searching for “opus”", "Running tests". */
export function describeCommand(command: string): string {
  const inner = unwrapShell(command);
  // Only the first line: the rest of a heredoc is the script, not the intent.
  for (const segment of segments(inner.split("\n")[0]!)) {
    const said = describeSegment(segment);
    if (said) return said;
  }
  return "Running a command";
}

/** "mcp__cuesheet-commons__memory_search" → "memory search". */
function toolLabel(name: string): string {
  const bare = name.startsWith("mcp__") ? name.split("__").pop()! : name;
  return bare.replace(/[_-]+/g, " ").trim() || name;
}

/** A tool call as one short phrase, read off its input. */
function describeTool(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const str = (k: string) =>
    typeof i[k] === "string" && i[k] ? (i[k] as string) : undefined;
  // A description the agent wrote for its own call is the best summary there
  // is: Claude's Bash and Task tools both carry one.
  const description = str("description");
  if (description) return clip(description, 90);
  const command = str("command");
  if (command) return describeCommand(command);
  const pattern = str("pattern");
  if (pattern)
    return /[\\{}()[\]^$]/.test(pattern) || pattern.length > 40
      ? "Searching the code"
      : `Searching for “${pattern}”`;
  const url = str("url");
  if (url) {
    try {
      return "Fetching " + new URL(url).host;
    } catch {
      return "Fetching a page";
    }
  }
  const query = str("query");
  if (query) return `Looking up “${clip(query, 40)}”`;
  if (Array.isArray(i["todos"])) return "Updating its task list";
  const path = str("path") ?? str("notebook_path");
  const label = toolLabel(name);
  return path
    ? label.charAt(0).toUpperCase() + label.slice(1) + " " + shortPath(path)
    : "Using " + label;
}

/**
 * Narration, stripped to what a glance needs: no fenced code, first
 * paragraph only. The full answer is in the chat; this is the status line.
 */
function narration(chunk: string): string {
  const text = chunk
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .trim()
    .split(/\n\s*\n/)[0]!
    .replace(/\s+/g, " ")
    .trim();
  // An unrecognised CLI event is passed through as its JSON (see the harness
  // mappers). That is a debugging aid, not an update.
  if (!text || /^(?:\{"|\[\{)/.test(text)) return "";
  return clip(text, 280);
}

function conciseLines(e: RunEvent): AgentLine[] | null {
  switch (e.t) {
    case "text": {
      const text = narration(e.chunk);
      return text ? [{ kind: "out", text }] : [];
    }
    case "file":
      return [
        {
          kind: "file",
          text: (e.op === "read" ? "Read " : "Edited ") + shortPath(e.path),
        },
      ];
    case "tool": {
      const input = e.input as Record<string, unknown> | undefined;
      if (e.name.startsWith("agent.")) return null;
      if (e.name === "tool.result") return [];
      if (e.name === "shell.result") {
        const code = input?.["exitCode"];
        if (typeof code !== "number" || code === 0) return [];
        return [{ kind: "err", text: `Command failed (exit ${String(code)})` }];
      }
      if (e.name === "stderr") {
        const first = String(e.input).trim().split("\n")[0] ?? "";
        return first ? [{ kind: "err", text: clip(first, 160) }] : [];
      }
      // Claude's file tools are followed by a `file` event for the same path,
      // which already says "Read x" / "Edited x". Two lines for one act is
      // exactly the noise this view exists to remove.
      if (input && typeof input["file_path"] === "string") return [];
      return [{ kind: "step", text: describeTool(e.name, e.input) }];
    }
    default:
      return null;
  }
}

function finishText(input: unknown): {
  text: string;
  failed: boolean;
} {
  const { status, error } = (input ?? {}) as {
    status?: string;
    error?: string;
  };
  const s = status ?? "done";
  return {
    text: s + (error ? ": " + error : ""),
    failed: s === "failed",
  };
}

/**
 * One event as one or more classified lines. Concise by default (see above);
 * `raw` is the full stream, commands and output included, text keeping its
 * own breaks.
 */
export function eventLines(e: RunEvent, raw = false): AgentLine[] {
  if (!raw) {
    const concise = conciseLines(e);
    if (concise) return concise;
  }
  switch (e.t) {
    case "text": {
      const text = e.chunk.replace(/\n+$/, "");
      return text ? [{ kind: "out", text }] : [];
    }
    case "file":
      return [{ kind: "file", text: e.op + " " + e.path }];
    case "tool": {
      const input = e.input as Record<string, unknown> | undefined;
      if (e.name === "shell" && input && "command" in input)
        return [{ kind: "cmd", text: String(input.command) }];
      if (e.name === "shell.result" && input && "output" in input)
        return [
          { kind: "out", text: String(input.output).replace(/\n+$/, "") },
        ];
      if (e.name === "stderr") return [{ kind: "err", text: String(e.input) }];
      if (e.name === "tool.result")
        return [{ kind: "out", text: String(e.input) }];
      if (e.name === "agent.model")
        return [
          { kind: "meta", text: "model " + String(input?.model ?? "unknown") },
        ];
      if (e.name === "agent.started")
        return [
          {
            kind: "meta",
            text: "link established · " + String(input?.model ?? "agent"),
          },
        ];
      if (e.name === "agent.finished") {
        const f = finishText(e.input);
        return [{ kind: f.failed ? "fail" : "done", text: f.text }];
      }
      return [
        {
          kind: "tool",
          text: e.name + " " + (JSON.stringify(e.input) ?? "").slice(0, 1600),
        },
      ];
    }
    case "denial":
      return [{ kind: "err", text: "denied: " + e.reason }];
    case "verdict":
      return [{ kind: "meta", text: "verdict " + e.verdict.decision }];
    default:
      return [];
  }
}

type TextEvent = Extract<RunEvent, { t: "text" }>;

/**
 * The last `limit` lines of an agent's stream. In the concise view a line
 * repeated back to back ("Read chat.ts" three times) folds into one with a
 * count; the raw view shows every one, because there a repeat is evidence.
 *
 * Consecutive `text` events are joined before anything reads them. Ollama
 * streams fragments of words — "Add", " rate", " limiter" (see the note in
 * `harness/src/ollama.ts`) — so one line per event drew a word per line, and
 * a code fence split across two frames could not be recognised as one.
 */
export function agentLines(
  events: readonly RunEvent[],
  limit = 400,
  raw = false,
): AgentLine[] {
  const out: AgentLine[] = [];
  const emit = (lines: AgentLine[]) => {
    for (let j = lines.length - 1; j >= 0 && out.length < limit; j--) {
      const line = lines[j]!;
      const prev = out.at(-1);
      if (!raw && prev && prev.kind === line.kind && prev.text === line.text)
        prev.count = (prev.count ?? 1) + 1;
      else out.push({ ...line });
    }
  };
  // Walking newest-first, so fragments are prepended as they are gathered.
  let text: TextEvent | null = null;
  const flush = () => {
    if (text) emit(eventLines(text, raw));
    text = null;
  };
  for (let i = events.length - 1; i >= 0 && out.length < limit; i--) {
    const e = events[i]!;
    if (e.t === "text") {
      text = text ? { ...e, chunk: e.chunk + text.chunk } : e;
      continue;
    }
    flush();
    emit(eventLines(e, raw));
  }
  flush();
  return out.reverse();
}

export function agentState(events: readonly RunEvent[], run: Run): AgentState {
  const finished = events.findLast(
    (e) =>
      e.t === "tool" &&
      (e.name === "agent.finished" || e.name === "agent.started"),
  );
  if (finished?.t === "tool" && finished.name === "agent.finished") {
    const status = (finished.input as { status?: string } | undefined)?.status;
    return status === "failed" || status === "stopped" || status === "skipped"
      ? status
      : "done";
  }
  if (isTerminalStatus(run.status))
    return run.status === "done"
      ? "done"
      : run.status === "failed"
        ? "failed"
        : "stopped";
  return events.length ? "running" : "queued";
}

export interface Telemetry {
  /** From the agent's first event to its finish, or to `now` while live. */
  ms: number;
  events: number;
  tools: number;
  files: number;
  tokens: number;
  /** Events per bucket over the last `span`, scaled 0..1 to the busiest. */
  activity: number[];
}

/**
 * Telemetry for one agent. `now` is passed in so a test can pin it and the
 * panel can tick it once a second.
 */
export function telemetry(
  events: readonly RunEvent[],
  now: number,
  live: boolean,
  buckets = 18,
  spanMs = 54_000,
): Telemetry {
  let tools = 0;
  let files = 0;
  let tokens = 0;
  const counts = new Array<number>(buckets).fill(0);
  const times = events.map((e) => Date.parse(e.at)).filter(Number.isFinite);
  const first = times.length ? Math.min(...times) : null;
  const last = times.length ? Math.max(...times) : null;
  // A finished agent's sparkline ends where it ended, not at "now".
  const end = live ? now : (last ?? now);
  for (const e of events) {
    if (e.t === "tool" && !e.name.startsWith("agent.")) tools++;
    if (e.t === "file") files++;
    if (e.t === "cost") tokens += e.tokensIn + e.tokensOut;
    const t = Date.parse(e.at);
    const age = end - t;
    if (Number.isFinite(t) && age >= 0 && age < spanMs)
      counts[buckets - 1 - Math.floor((age / spanMs) * buckets)]!++;
  }
  const peak = Math.max(1, ...counts);
  return {
    ms: first === null ? 0 : Math.max(0, end - first),
    events: events.length,
    tools,
    files,
    tokens,
    activity: counts.map((c) => c / peak),
  };
}

/** `12.4k` style, for a HUD cell that has room for four characters. */
export function compact(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return (n / 1000).toFixed(n < 10_000 ? 1 : 0) + "k";
  return (n / 1_000_000).toFixed(1) + "M";
}
