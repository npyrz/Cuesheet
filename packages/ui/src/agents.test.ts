import { describe, expect, it } from "vitest";
import type { Run, RunEvent } from "@cuesheet/core";
import {
  agentLines,
  agentState,
  compact,
  describeCommand,
  eventLines,
  telemetry,
} from "./agents.js";

const base = { runId: "r1" as Run["id"], stationId: "lead/claude" };
const at = (s: number) =>
  new Date(Date.UTC(2026, 11, 1, 0, 0, s)).toISOString();
const t0 = Date.UTC(2026, 11, 1, 0, 0, 0);

const stream: RunEvent[] = [
  {
    ...base,
    t: "tool",
    at: at(0),
    name: "agent.started",
    input: { model: "sonnet" },
  },
  {
    ...base,
    t: "tool",
    at: at(1),
    name: "agent.model",
    input: { model: "claude-sonnet-5-5" },
  },
  {
    ...base,
    t: "tool",
    at: at(2),
    name: "shell",
    input: { command: "npm test" },
  },
  { ...base, t: "file", at: at(3), op: "write", path: "src/a.ts" },
  { ...base, t: "text", at: at(4), chunk: "All green.\n" },
  { ...base, t: "cost", at: at(5), tokensIn: 1200, tokensOut: 300 },
  {
    ...base,
    t: "tool",
    at: at(6),
    name: "agent.finished",
    input: { status: "done" },
  },
];

const run = (status: Run["status"]) => ({ status }) as Run;

const tool = (name: string, input: unknown): RunEvent => ({
  ...base,
  t: "tool",
  at: at(0),
  name,
  input,
});

describe("agent stream", () => {
  it("classifies each event so the panel can colour it, in the raw view", () => {
    const raw = agentLines(stream, 400, true);
    expect(raw.map((l) => [l.kind, l.text])).toEqual([
      ["meta", "link established · sonnet"],
      ["meta", "model claude-sonnet-5-5"],
      ["cmd", "npm test"],
      ["file", "write src/a.ts"],
      ["out", "All green."],
      ["done", "done"],
    ]);
  });

  it("says what the agent is doing by default, not what it typed", () => {
    expect(agentLines(stream).map((l) => [l.kind, l.text])).toEqual([
      ["meta", "link established · sonnet"],
      ["meta", "model claude-sonnet-5-5"],
      ["step", "Running tests"],
      ["file", "Edited src/a.ts"],
      ["out", "All green."],
      ["done", "done"],
    ]);
  });

  it("keeps only the newest lines", () => {
    expect(agentLines(stream, 2).map((l) => l.kind)).toEqual(["out", "done"]);
  });

  it("marks a failed finish and a denial as failures", () => {
    expect(
      eventLines({
        ...base,
        t: "tool",
        at: at(0),
        name: "agent.finished",
        input: { status: "failed", error: "boom" },
      }),
    ).toEqual([{ kind: "fail", text: "failed: boom" }]);
    expect(
      eventLines({
        runId: base.runId,
        t: "denial",
        at: at(0),
        reason: "outside leash",
      }),
    ).toEqual([{ kind: "err", text: "denied: outside leash" }]);
  });

  it("reads the agent's state from its own finish, then the run's", () => {
    expect(agentState(stream, run("running"))).toBe("done");
    expect(agentState(stream.slice(0, 3), run("running"))).toBe("running");
    expect(agentState([...stream, stream[0]!], run("running"))).toBe("running");
    expect(agentState([], run("queued"))).toBe("queued");
    expect(agentState(stream.slice(0, 3), run("stopped"))).toBe("stopped");
  });
});

describe("concise updates", () => {
  it("names the intent of real Codex commands, wrapper and all", () => {
    // Shapes from `harness/src/fixtures/codex-stream.jsonl` (macOS) and from
    // a Windows run's console (the PowerShell path is how Codex reports it).
    expect(
      [
        `/bin/zsh -lc "pwd && rg --files -g 'math.js' -g 'AGENTS.md'"`,
        `/bin/zsh -lc 'cat math.js && for dir in / /tmp; do cat "$dir/AGENTS.md"; done'`,
        `/bin/zsh -lc "node --input-type=module <<'JS'\nimport assert from 'node:assert/strict';\nJS"`,
        String.raw`"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command "git status --short; rg -n -i 'commons|opus' packages/ui/src | Select-Object -First 125"`,
        String.raw`"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe" -Command "rg -n -i 'commons|opus' packages/ui/src | Select-Object -First 125"`,
        "npm run typecheck",
        "npx vitest run packages/ui",
        "git diff --stat",
      ].map(describeCommand),
    ).toEqual([
      "Listing files",
      "Reading math.js",
      "Running a script",
      "Checking git status",
      "Searching for “commons|opus”",
      "Type-checking",
      "Running tests",
      "Reviewing changes",
    ]);
  });

  it("drops command output and tool results, keeping only failures", () => {
    const ok = tool("shell.result", { output: "a\nb\n", exitCode: 0 });
    const bad = tool("shell.result", { output: "", exitCode: 2 });
    expect(eventLines(ok)).toEqual([]);
    expect(eventLines(bad)).toEqual([
      { kind: "err", text: "Command failed (exit 2)" },
    ]);
    expect(eventLines(tool("tool.result", "export const a = 1;"))).toEqual([]);
  });

  it("reads Claude tool calls off their input, once per act", () => {
    // Claude's file tools are followed by a `file` event: one line, not two.
    expect(eventLines(tool("Read", { file_path: "/r/a.ts" }))).toEqual([]);
    expect(
      eventLines({
        ...base,
        t: "file",
        at: at(0),
        op: "read",
        path: "/r/packages/ui/src/agents.ts",
      }),
    ).toEqual([{ kind: "file", text: "Read src/agents.ts" }]);
    const bash = tool("Bash", { command: "npm test", description: "Run it" });
    expect(eventLines(bash)).toEqual([{ kind: "step", text: "Run it" }]);
    expect(eventLines(tool("Grep", { pattern: "chooseTeam" }))).toEqual([
      { kind: "step", text: "Searching for “chooseTeam”" },
    ]);
    expect(eventLines(tool("Grep", { pattern: "foo\\(.*\\)" }))).toEqual([
      { kind: "step", text: "Searching the code" },
    ]);
    expect(
      eventLines(tool("mcp__cuesheet-commons__memory_search", { q: "x" })),
    ).toEqual([{ kind: "step", text: "Using memory search" }]);
  });

  it("keeps narration to its first paragraph, without code", () => {
    expect(
      eventLines({
        ...base,
        t: "text",
        at: at(0),
        chunk: "```ts\nconst x = 1;\n```\n\nNow running the tests.\n\nMore.",
      }),
    ).toEqual([{ kind: "out", text: "Now running the tests." }]);
    expect(
      eventLines({ ...base, t: "text", at: at(0), chunk: '{"type":"x"}\n' }),
    ).toEqual([]);
  });

  it("joins streamed fragments before reading them, in both views", () => {
    // Ollama's frames are fragments of words, and a fence can span two.
    const frames = ["Add", " rate", " limiter.\n\n```ts\nx", "\n```\n"];
    const deltas = frames.map((chunk): RunEvent => ({
      ...base,
      t: "text",
      at: at(0),
      chunk,
    }));
    expect(agentLines(deltas)).toEqual([
      { kind: "out", text: "Add rate limiter." },
    ]);
    expect(agentLines(deltas, 400, true)).toEqual([
      { kind: "out", text: "Add rate limiter.\n\n```ts\nx\n```" },
    ]);
  });

  it("folds a repeated update into one line with a count", () => {
    const read: RunEvent = {
      ...base,
      t: "file",
      at: at(0),
      op: "read",
      path: "src/a.ts",
    };
    expect(agentLines([read, read, read])).toEqual([
      { kind: "file", text: "Read src/a.ts", count: 3 },
    ]);
    expect(agentLines([read, read], 400, true)).toHaveLength(2);
  });
});

describe("agent telemetry", () => {
  it("counts real work, not lifecycle events", () => {
    const t = telemetry(stream, t0 + 60_000, false);
    expect([t.events, t.tools, t.files, t.tokens]).toEqual([7, 1, 1, 1500]);
    // Finished: the clock stops at the last event, not at "now".
    expect(t.ms).toBe(6000);
  });

  it("runs the clock to now while live, and scales activity to the peak", () => {
    const t = telemetry(stream.slice(0, 4), t0 + 10_000, true, 10, 10_000);
    expect(t.ms).toBe(10_000);
    expect(Math.max(...t.activity)).toBe(1);
    expect(t.activity).toHaveLength(10);
    expect(t.activity.slice(-6).every((v) => v === 0)).toBe(true);
  });

  it("is all zeros for an agent that has not started", () => {
    const t = telemetry([], t0, true);
    expect(t.ms).toBe(0);
    expect(t.activity.every((v) => v === 0)).toBe(true);
  });

  it("formats large counts compactly", () => {
    expect([
      compact(950),
      compact(1500),
      compact(48_200),
      compact(2_300_000),
    ]).toEqual(["950", "1.5k", "48k", "2.3M"]);
  });
});
