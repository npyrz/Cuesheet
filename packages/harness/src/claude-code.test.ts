/**
 * The mapper is tested against a *captured* stream, not an invented one.
 *
 * `fixtures/claude-code-stream.jsonl` is a real `claude -p --output-format
 * stream-json --verbose` run (paths scrubbed, thinking signatures redacted,
 * the 80 `thinking_tokens` lines trimmed to two). A mapper written from memory
 * handles a format nobody ships; this one handles the format that arrived.
 *
 * The live end-to-end test at the bottom is gated on `CUESHEET_E2E=1`. CI has
 * no logged-in `claude`, and a default-on test that costs tokens is a test
 * people delete.
 */
import { readFile } from "node:fs/promises";
import { mkdtemp, symlink, writeFile } from "node:fs/promises";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { checkPath, type Station } from "@cuesheet/core";
import {
  buildArgs,
  claudeCodeHarness,
  claudeConnectorArgs,
  createClaudeCodeHarness,
  createStreamState,
  observedStation,
  mapRateLimit,
  mapStreamEvent,
  mergeUsage,
  parseVersion,
} from "./claude-code.js";
import { exerciseHarness } from "./contract.js";
import { run } from "./spawn.js";
import type { HarnessEvent, UsageWindow } from "./types.js";

const FIXTURE = fileURLToPath(
  new URL("./fixtures/claude-code-stream.jsonl", import.meta.url),
);

let lines: unknown[];

beforeAll(async () => {
  const text = await readFile(FIXTURE, "utf8");
  lines = text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as unknown);
});

function station(overrides: Partial<Station> = {}): Station {
  return {
    id: "opus",
    harness: "claude-code",
    role: "engineer",
    workspace: "/tmp/scratch",
    paths: ["**"],
    deny: [".git/**", "**/*.env"],
    ...overrides,
  };
}

function mapAll(overrides: Partial<Station> = {}) {
  const state = createStreamState(station(overrides));
  const events: HarnessEvent[] = [];
  for (const line of lines) events.push(...mapStreamEvent(line, state));
  return { events, state };
}

describe("buildArgs", () => {
  it("asks for the streaming JSON format, verbosely", () => {
    // `--verbose` is not decoration: `--output-format stream-json` under
    // `--print` requires it, and the CLI refuses to start without it.
    const args = buildArgs(station());
    expect(args).toContain("--print");
    expect(args.join(" ")).toContain("--output-format stream-json");
    expect(args).toContain("--verbose");
  });

  it("always sets a permission mode", () => {
    // A headless run that hits a permission prompt has nowhere to show it and
    // waits forever — a hung run with no visible cause.
    expect(buildArgs(station())).toContain("--permission-mode");
  });

  it("does not default to bypassing permissions", () => {
    // `bypassPermissions` also lifts the CLI's guards outside the workspace.
    expect(buildArgs(station()).join(" ")).not.toContain("bypassPermissions");
  });

  it("passes the Station's model through, and omits it when unset", () => {
    expect(buildArgs(station({ model: "opus" })).join(" ")).toContain(
      "--model opus",
    );
    expect(buildArgs(station({ model: undefined }))).not.toContain("--model");
  });

  it("passes the coordinator's effort through, and omits it when unset", () => {
    expect(buildArgs(station({ effort: "high" })).join(" ")).toContain(
      "--effort high",
    );
    expect(buildArgs(station())).not.toContain("--effort");
  });

  it("never puts the prompt in argv", () => {
    // The prompt is text the user typed; on Windows a `.cmd` is routed through
    // `cmd.exe`, and argv is where quoting bugs become injection bugs.
    expect(buildArgs(station()).join(" ")).not.toContain("prompt");
  });
});

describe("Commons connector registration", () => {
  it("registers the daemon as a user-scoped HTTP MCP server", () => {
    expect(
      claudeConnectorArgs({
        name: "cuesheet-commons",
        url: "http://127.0.0.1:7373/mcp",
      }),
    ).toEqual([
      "mcp",
      "add",
      "--scope",
      "user",
      "--transport",
      "http",
      "cuesheet-commons",
      "http://127.0.0.1:7373/mcp",
    ]);
  });
});

describe("parseVersion", () => {
  it("extracts the number from the CLI's banner", () => {
    expect(parseVersion("2.1.221 (Claude Code)\n")).toBe("2.1.221");
  });

  it("falls back to the whole line when the shape changes", () => {
    expect(parseVersion("Claude Code v9\n")).toBe("Claude Code v9");
  });
});

describe("mapping a captured stream", () => {
  it("produces the assistant's text", () => {
    const { events } = mapAll();
    const text = events
      .filter((e): e is Extract<HarnessEvent, { t: "text" }> => e.t === "text")
      .map((e) => e.chunk)
      .join("");
    expect(text).toContain("greeting.txt");
  });

  it("reports the resolved model as an event, never as answer text", () => {
    const state = createStreamState(station());
    const events = mapStreamEvent(
      { type: "system", subtype: "init", model: "claude-test-1" },
      state,
    );
    expect(events).toEqual([
      { t: "tool", name: "agent.model", input: { model: "claude-test-1" } },
    ]);
    const { events: all } = mapAll();
    expect(
      all.some((e) => e.t === "text" && e.chunk.startsWith("Started ")),
    ).toBe(false);
  });

  it("drops thinking blocks", () => {
    // The model's scratchpad is long and the run log is meant to be readable.
    const { events } = mapAll();
    const text = events
      .filter((e): e is Extract<HarnessEvent, { t: "text" }> => e.t === "text")
      .map((e) => e.chunk)
      .join("");
    expect(text).not.toContain("The user wants me to create a file");
  });

  it("drops thinking_tokens noise", () => {
    // 80 of these arrive in a 5-second run; rendering them buries the output.
    const state = createStreamState(station());
    const events = mapStreamEvent(
      { type: "system", subtype: "thinking_tokens", estimated_tokens: 4 },
      state,
    );
    expect(events).toEqual([]);
  });

  it("turns a tool_use into a tool event and a file event", () => {
    const { events } = mapAll();
    // The first *call*: `agent.model` from the init line precedes it.
    const tool = events.find(
      (e) => e.t === "tool" && !e.name.startsWith("agent."),
    );
    expect(tool).toMatchObject({ t: "tool", name: "Write" });
    const file = events.find((e) => e.t === "file");
    expect(file).toMatchObject({ t: "file", op: "write" });
  });

  it("does not echo tool results back as output", () => {
    // They are the model's *input*. Rendering them doubles every tool call.
    const state = createStreamState(station());
    const userLine = lines.find(
      (line) => (line as { type?: string }).type === "user",
    );
    expect(mapStreamEvent(userLine, state)).toEqual([]);
  });

  it("reports the result's totals, not the sum of the streamed estimates", () => {
    // Usage repeats on every content block of a message (two blocks, one
    // `message.id`, identical `usage` — see the fixture), and the streamed
    // counts are a live estimate of the same spend the result settles. Adding
    // both is how a limits ledger reports double.
    const { state } = mapAll();
    expect(state.total()).toEqual({
      tokensIn: 17 + 25303 + 24950,
      tokensOut: 317,
      // The same three numbers, now also reported split. `tokensIn` is still
      // the sum — the breakdown is *of* it, not additional to it, which is the
      // one thing a ledger reading both must not get wrong.
      cacheWrite: 25303,
      cacheRead: 24950,
      usd: 0.055307,
    });
  });

  it("keeps the breakdown inside the total, never beside it", () => {
    // Stated as arithmetic rather than as a comment, because the opposite
    // convention is one file away: `codex`'s cache figure is a subset of its
    // input too, but its *stream* says so, whereas this API reports the three
    // side by side and the summing happens here.
    const { state } = mapAll();
    const cost = state.total();
    expect((cost.cacheRead ?? 0) + (cost.cacheWrite ?? 0)).toBeLessThan(
      cost.tokensIn,
    );
  });

  it("counts cache tokens as input, because they are billed", () => {
    // Counting only `input_tokens` would report 17 for a run that consumed
    // 50,270 — and the limits strip exists so nobody is surprised by a bill.
    const { state } = mapAll();
    expect(state.total().tokensIn).toBeGreaterThan(50_000);
  });

  it("streams a live cost estimate while the run is in flight", () => {
    const { state } = mapAll();
    // Drained after the fact here; the harness drains at the end of the run.
    expect(state.drainCost().length).toBeGreaterThan(0);
  });

  it("does not mark a successful run as errored", () => {
    const { state } = mapAll();
    expect(state.errored).toBe(false);
  });

  it("flags a failure and keeps its message", () => {
    const state = createStreamState(station());
    mapStreamEvent(
      {
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        result: "the model refused",
        usage: { input_tokens: 5, output_tokens: 0 },
      },
      state,
    );
    expect(state.errored).toBe(true);
  });

  it("reports a file the CLI touched outside the leash", () => {
    // The honest limit: the CLI's own Write tool has already run by the time
    // we see this, so a denial here is a report rather than a prevention. It
    // is still how an operator finds out a Station is reaching too far.
    const state = createStreamState(station({ deny: ["**/*.txt"] }));
    const events = mapStreamEvent(
      {
        type: "assistant",
        message: {
          id: "m-deny",
          content: [
            {
              type: "tool_use",
              name: "Write",
              input: { file_path: "/tmp/scratch/greeting.txt" },
            },
          ],
        },
      },
      state,
    );
    expect(events.find((e) => e.t === "denial")).toBeDefined();
  });

  it("does not report a write inside a workspace reached through a symlink", () => {
    // The regression this guards: the CLI reports paths it has already
    // resolved, so a workspace at `/tmp/api` — where `/tmp` is a symlink to
    // `/private/tmp` on macOS — saw every one of its own writes arrive as
    // `/private/tmp/api/...` and flagged each as an escape. A symlinked
    // `~/code` does the same on any platform. `run()` resolves the workspace
    // once so the synchronous check compares like with like; this asserts the
    // resolved form is what makes the difference.
    const resolved = createStreamState(
      station({ workspace: "/private/tmp/scratch" }),
    );
    const events = mapStreamEvent(
      {
        type: "assistant",
        message: {
          id: "m-symlink",
          content: [
            {
              type: "tool_use",
              name: "Write",
              input: { file_path: "/private/tmp/scratch/hello.md" },
            },
          ],
        },
      },
      resolved,
    );
    expect(events.find((e) => e.t === "file")).toBeDefined();
    expect(events.find((e) => e.t === "denial")).toBeUndefined();
  });

  it("turns an unrecognised event into text rather than an error", () => {
    // A new event type in the next CLI release must degrade to a visible line,
    // not a failed run. The README calls harness churn the permanent tax.
    const state = createStreamState(station());
    const events = mapStreamEvent(
      { type: "some_future_thing", detail: 1 },
      state,
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.t).toBe("text");
  });

  it("ignores a non-object line", () => {
    expect(mapStreamEvent(42, createStreamState(station()))).toEqual([]);
  });
});

describe("mapRateLimit", () => {
  const rateLimit = () =>
    lines.find(
      (line) => (line as { type?: string }).type === "rate_limit_event",
    );

  it("reports a status as `not-blocked`, never as 0% used", () => {
    // The captured line says `"status":"allowed"`. That is "you have not been
    // cut off", not "you have consumed nothing", and the difference is the
    // whole reason `UsageWindow` is a union: there is no `used` field on this
    // variant to put a fabricated zero in.
    const [plan] = mapRateLimit(rateLimit());
    expect(plan).toMatchObject({ window: "five_hour", state: "not-blocked" });
    expect(plan).not.toHaveProperty("used");
    expect((plan as { resetsAt?: string }).resetsAt).toMatch(
      /^\d{4}-\d{2}-\d{2}T/,
    );
  });

  it("yields the overage window too, because the line carries one", () => {
    // Six fields arrive and the first version of this mapper read three.
    // `overageStatus` is a second limit with its own clock — the one that
    // decides whether hitting the first costs money or stops you.
    const windows = mapRateLimit(rateLimit());
    expect(windows.map((w) => w.window)).toEqual([
      "five_hour",
      "five_hour overage",
    ]);
    expect(windows[1]).toMatchObject({ state: "not-blocked" });
  });

  it("refuses to guess at a status no capture has explained", () => {
    // The tempting mapping is "not allowed means the cap is reached", drawn as
    // a full bar. That is a measurement invented from a string nobody has
    // seen, and it is this step's own failure mode pointed the other way.
    const [plan] = mapRateLimit({
      rate_limit_info: { rateLimitType: "weekly", status: "warning" },
    });
    expect(plan).toMatchObject({ window: "weekly", state: "unknown" });
    expect(plan).not.toHaveProperty("used");
    expect((plan as { reason?: string }).reason).toContain("warning");
  });

  it("says unknown when the stream reports no status at all", () => {
    const [plan] = mapRateLimit({
      rate_limit_info: { rateLimitType: "weekly" },
    });
    expect(plan).toMatchObject({ window: "weekly", state: "unknown" });
  });

  it("is empty for anything else, so a caller can spread it", () => {
    expect(mapRateLimit({ type: "result" })).toEqual([]);
  });

  it("treats `isUsingOverage` as a measurement, because it is one", () => {
    // The one field in this line that is not a status vocabulary. Overage
    // *begins* where the plan allowance ends, so a runtime reporting it is in
    // overage has reported the plan window spent — `used: 1` as a definition
    // rather than an interpretation.
    //
    // It is also the only route by which any shipped harness reaches
    // `state: "measured"`, and therefore the only way Step 38's pre-run check
    // can refuse a run on real data instead of a test double.
    const [plan] = mapRateLimit({
      rate_limit_info: {
        rateLimitType: "five_hour",
        status: "allowed",
        isUsingOverage: true,
        overageStatus: "allowed",
      },
    });
    expect(plan).toMatchObject({
      window: "five_hour",
      state: "measured",
      used: 1,
    });
  });

  it("does not call a plan in good standing a measurement", () => {
    // The captured line carries `isUsingOverage: false`, and `false` must not
    // become a number in either direction.
    const [plan] = mapRateLimit(rateLimit());
    expect(plan).toMatchObject({ state: "not-blocked" });
  });
});

describe("usage()", () => {
  it("is empty before any run has overheard a limit", async () => {
    // Not a bug and not a zero: the CLI reports limits only from inside a run,
    // so a harness that has not run has genuinely nothing to report. The
    // daemon turns this into an explicit `unknown` row.
    // `usageFile: null` so this never reads the developer's real relay file.
    expect(await createClaudeCodeHarness({ usageFile: null }).usage()).toEqual(
      [],
    );
  });

  it("reads what the status-line relay measured", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "cuesheet-cc-usage-"));
    const file = path.join(dir, "claude-code.json");
    const resets = Math.floor(Date.now() / 1000) + 3600;
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        seenAt: new Date().toISOString(),
        rate_limits: {
          five_hour: { used_percentage: 50, resets_at: resets },
        },
      }),
    );
    expect(
      await createClaudeCodeHarness({ usageFile: file }).usage(),
    ).toMatchObject([{ window: "five_hour", state: "measured", used: 0.5 }]);
  });

  it("merges one row per window, and a measurement outlives a newer status", () => {
    const old = "2026-01-01T00:00:00.000Z";
    const recent = "2026-01-01T01:00:00.000Z";
    // The case every Cuesheet run produces: the run's overheard status is
    // newer than the relay, and must not replace the bar with "not blocked".
    expect(
      mergeUsage(
        [{ window: "five_hour", state: "measured", used: 0.4, seenAt: old }],
        [
          { window: "five_hour", state: "not-blocked", seenAt: recent },
          { window: "five_hour overage", state: "not-blocked", seenAt: recent },
        ],
      ),
    ).toEqual([
      { window: "five_hour", state: "measured", used: 0.4, seenAt: old },
      { window: "five_hour overage", state: "not-blocked", seenAt: recent },
    ]);
    // A run that later overheard overage knows more than an older relay.
    expect(
      mergeUsage(
        [{ window: "five_hour", state: "measured", used: 0.4, seenAt: old }],
        [{ window: "five_hour", state: "measured", used: 1, seenAt: recent }],
      ),
    ).toMatchObject([{ used: 1 }]);
  });

  it("answers with what the stream said, stamped with when it said it", () => {
    // Driving the mapper directly rather than spawning the CLI: the wiring
    // under test is state → `usage()`, and the stream half is already covered
    // by the captured fixture above.
    const observed: UsageWindow[][] = [];
    const state = createStreamState(
      station(),
      () => undefined,
      (windows) => observed.push(windows),
    );
    for (const line of lines) mapStreamEvent(line, state);

    expect(observed).toHaveLength(1);
    const [plan] = observed[0] as UsageWindow[];
    expect(plan).toMatchObject({ window: "five_hour", state: "not-blocked" });
    // The answer is always historical, and has to be able to say how old.
    expect((plan as { seenAt?: string }).seenAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});

describe("probe", () => {
  it("reports a missing binary without throwing", async () => {
    const harness = (await import("./claude-code.js")).createClaudeCodeHarness({
      bin: "cuesheet-no-such-claude",
    });
    const probe = await harness.probe();
    expect(probe).toMatchObject({ installed: false, authed: false });
    expect(probe.error).toMatch(/PATH/);
  });
});

/**
 * Step 16's done-when, against a real model and a real git repo.
 *
 * Off by default: it spends tokens and needs a logged-in CLI, neither of which
 * a CI matrix has. Run it with `CUESHEET_E2E=1 npm test`.
 */
const live = process.env["CUESHEET_E2E"] === "1" ? describe : describe.skip;

live("claude-code end to end", () => {
  it("streams text, writes a file, and produces a diff", async () => {
    const repo = await realpath(
      await mkdtemp(path.join(tmpdir(), "cuesheet-e2e-")),
    );
    await run("git", ["init", "-q", "."], { cwd: repo });
    await run("git", ["config", "user.email", "e2e@example.com"], {
      cwd: repo,
    });
    await run("git", ["config", "user.name", "E2E"], { cwd: repo });
    await writeFile(path.join(repo, "README.md"), "hello\n", "utf8");
    await run("git", ["add", "-A"], { cwd: repo });
    await run("git", ["commit", "-qm", "init"], { cwd: repo });

    const report = await exerciseHarness(claudeCodeHarness, {
      station: station({ workspace: repo, model: "haiku" }),
      brief:
        "Create a file called greeting.txt containing the single word: hello",
    });

    expect(report.violations).toEqual([]);
    expect(report.result.status).toBe("done");
    expect(report.events.some((event) => event.t === "text")).toBe(true);
    expect(report.result.diff?.patch).toContain("greeting.txt");
    expect(report.result.cost?.tokensOut).toBeGreaterThan(0);
  }, 300_000);
});

describe("observedStation", () => {
  /** A directory reached through a symlink, like macOS's /tmp. */
  async function linkedWorkspace(): Promise<{ real: string; link: string }> {
    const real = await mkdtemp(path.join(tmpdir(), "cuesheet-real-"));
    const link = path.join(
      await mkdtemp(path.join(tmpdir(), "cuesheet-link-")),
      "ws",
    );
    // A Windows `dir` symlink needs Developer Mode or elevation and throws
    // EPERM without either, which would make this suite red on an ordinary
    // dev box. A junction needs no privilege, and `realpath` resolves it the
    // same way — so the assertion keeps its meaning here instead of skipping.
    await symlink(
      real,
      link,
      process.platform === "win32" ? "junction" : "dir",
    );
    return { real: await realpath(real), link };
  }

  it("resolves the workspace, which is what stops the false denial", async () => {
    // The fix itself, not a hand-resolved stand-in: `run()` calls this and
    // hands the result to the stream mapper.
    const { real, link } = await linkedWorkspace();
    const observed = await observedStation(station({ workspace: link }), link);
    expect(observed.workspace).toBe(real);
  });

  it("turns a would-be escape into an allowed write", async () => {
    const { real, link } = await linkedWorkspace();
    const configured = station({ workspace: link });
    const fileInside = path.join(real, "hello.md");

    // Before: the configured workspace is the symlink, the CLI reports the
    // resolved path, and a file plainly inside the workspace reads as an
    // escape. This is the bug, asserted so it cannot come back quietly.
    expect(checkPath(configured, fileInside).allowed).toBe(false);

    // After.
    const observed = await observedStation(configured, link);
    expect(checkPath(observed, fileInside).allowed).toBe(true);
  });

  it("falls back to the given path when it cannot be resolved", async () => {
    const missing = path.join(tmpdir(), "cuesheet-not-here-xyz");
    const observed = await observedStation(
      station({ workspace: missing }),
      missing,
    );
    expect(observed.workspace).toBe(missing);
  });

  it("leaves the rest of the Station alone", async () => {
    const { link } = await linkedWorkspace();
    const observed = await observedStation(
      station({ workspace: link, deny: ["**/*.env"] }),
      link,
    );
    expect(observed.id).toBe(station().id);
    expect(observed.deny).toEqual(["**/*.env"]);
  });
});

describe("the worker seat, observed", () => {
  it("reports a worker's write as a denial, even inside its own leash", () => {
    // The captured stream's Station allows `**`, so nothing here is a leash
    // violation. What is violated is the seat, and the harness can only say
    // so after the fact: the CLI's Write tool has already run by the time the
    // line arrives. A report, not a prevention — the same honest limit this
    // file's header states for leashes.
    const { events } = mapAll({ role: "worker" });
    const denials = events.filter((event) => event.t === "denial");
    expect(denials).toContainEqual(
      expect.objectContaining({
        t: "denial",
        reason: expect.stringContaining("never writes"),
      }),
    );
  });

  it("says nothing about an engineer writing the same file", () => {
    const { events } = mapAll();
    expect(events.filter((event) => event.t === "denial")).toEqual([]);
  });
});
