/**
 * Claude Code's plan usage, as Claude Code's own status line reports it.
 *
 * For a long time the `claude-code` row of the limits strip could only say
 * "not blocked": a headless `claude -p` run emits `rate_limit_event` lines that
 * carry a *status*, never a percentage, and there is no CLI command to ask.
 *
 * The documented surface that does carry a percentage is the JSON Claude Code
 * pipes to a configured `statusLine` command
 * (https://code.claude.com/docs/en/statusline, "Full JSON schema"):
 *
 * ```
 * "rate_limits": {
 *   "five_hour":   { "used_percentage": 23.5, "resets_at": 1738425600 },
 *   "seven_day":   { "used_percentage": 41.2, "resets_at": 1738857600 },
 *   "spend_limit": { "used_percentage": 62.8, "resets_at": 1740787200, ... }
 * }
 * ```
 *
 * `used_percentage` is documented as 0–100 (spend can exceed 100 once over the
 * limit) and `resets_at` as Unix epoch seconds. So `cuesheet statusline`
 * relays that object into `~/.cuesheet/usage/claude-code.json`, and the
 * harness's `usage()` reads the two plan windows back as `measured` windows.
 *
 * Enabling the relay is what first lets `block_at` and fallback routing act
 * on Claude Code: before it, no Claude window was ever measured short of
 * overage.
 *
 * The alternative most third-party monitors use was rejected: reading the
 * CLI's stored OAuth token and calling an undocumented usage endpoint. That
 * puts a credential in a second process, an expired token tempts a refresh
 * that rotates the CLI's own refresh token and signs the user out, and the
 * response shape could only be written from memory — which this project does
 * not do. The schema below was read from the docs, not recalled.
 *
 * **Lives in `core`, not beside the stream mapper in `claude-code.ts`.** The
 * relay is a CLI command and the CLI depends on `core` alone; the harness reads
 * the same file. The stream-format confinement argument in `claude-code.ts` is
 * about the run stream, which this file does not touch.
 *
 * **Not yet checked against a captured status-line payload.** The parser is
 * strict — anything off-schema yields no window rather than a guess — so a
 * drift shows up as the old "not blocked" row, never as a wrong bar.
 */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import nodePath from "node:path";
import { configDir, hostEnv, pathFor, type HostEnv } from "./paths.js";
import type { UsageWindow } from "./types.js";

/** The windows the docs name, in display order. Anything else is ignored. */
export const CLAUDE_STATUSLINE_WINDOWS = [
  "five_hour",
  "seven_day",
  "spend_limit",
] as const;

/** `~/.cuesheet/usage/claude-code.json` — what the status-line relay last saw. */
export function claudeUsageFile(env: HostEnv = hostEnv()): string {
  return pathFor(env).join(configDir(env), "usage", "claude-code.json");
}

/** One window, reduced to the two documented fields this file reads. */
interface StoredWindow {
  used_percentage: number;
  resets_at?: number;
}

/** What the relay writes. `seenAt` is when Claude Code said it, not when we read it. */
export interface ClaudeUsageSnapshot {
  version: 1;
  seenAt: string;
  rate_limits: Partial<
    Record<(typeof CLAUDE_STATUSLINE_WINDOWS)[number], StoredWindow>
  >;
}

/**
 * The documented `rate_limits` object, reduced to the known windows and the
 * two fields read here, or `null` when it carried nothing usable.
 *
 * Reduction is deliberate: the status-line payload also carries the session
 * id, transcript path and working directory, and none of that belongs in a
 * file whose only job is a percentage.
 */
export function pickClaudeRateLimits(
  input: unknown,
): ClaudeUsageSnapshot["rate_limits"] | null {
  const limits = record(record(input)?.["rate_limits"]);
  if (limits === null) return null;
  const picked: ClaudeUsageSnapshot["rate_limits"] = {};
  for (const key of CLAUDE_STATUSLINE_WINDOWS) {
    const row = record(limits[key]);
    const used = row?.["used_percentage"];
    const reset = row?.["resets_at"];
    if (typeof used !== "number" || !Number.isFinite(used) || used < 0)
      continue;
    // Only spend is documented as able to pass 100. A plan window above it is
    // off-schema, and off-schema is dropped rather than clamped into a claim.
    if (key !== "spend_limit" && used > 100) continue;
    picked[key] = {
      used_percentage: used,
      ...(typeof reset === "number" && Number.isFinite(reset)
        ? { resets_at: reset }
        : {}),
    };
  }
  return Object.keys(picked).length === 0 ? null : picked;
}

/**
 * A snapshot as usage windows.
 *
 * A window whose `resets_at` has passed is dropped, as Claude Code itself
 * drops it: after a reset the old percentage says nothing about now. Before
 * the reset an old reading is still a *floor* — usage inside a window only
 * grows — which is why it is safe for the pre-run check to act on it, and why
 * `seenAt` travels with it so the strip can say how old it is.
 *
 * **`spend_limit` is left out unless asked for.** The docs say it can run past
 * 100, so it is not a wall, and a `measured` window feeds `block_at`: reporting
 * it to the daemon would let a gateway's soft spend budget refuse Claude runs.
 * The status line itself still prints it.
 */
export function claudeUsageWindows(
  snapshot: unknown,
  now: number = Date.now(),
  includeSpend = false,
): UsageWindow[] {
  const body = record(snapshot);
  const seenAt = body?.["seenAt"];
  if (
    body?.["version"] !== 1 ||
    typeof seenAt !== "string" ||
    !Number.isFinite(Date.parse(seenAt))
  )
    return [];
  const limits = pickClaudeRateLimits(body);
  if (limits === null) return [];
  return CLAUDE_STATUSLINE_WINDOWS.flatMap((key): UsageWindow[] => {
    const row = limits[key];
    if (row === undefined || (key === "spend_limit" && !includeSpend))
      return [];
    const resets =
      row.resets_at === undefined ? undefined : row.resets_at * 1000;
    if (resets !== undefined && resets <= now) return [];
    return [
      {
        window: key,
        state: "measured",
        // Over-limit spend is a spent window, not 140% of one.
        used: Math.min(row.used_percentage, 100) / 100,
        seenAt,
        ...(resets === undefined
          ? {}
          : { resetsAt: new Date(resets).toISOString() }),
      },
    ];
  });
}

/** Never throws: a missing or torn file is "nothing relayed yet". */
export async function readClaudeUsage(
  file: string = claudeUsageFile(),
  now: number = Date.now(),
  includeSpend = false,
): Promise<UsageWindow[]> {
  try {
    return claudeUsageWindows(
      JSON.parse(await readFile(file, "utf8")) as unknown,
      now,
      includeSpend,
    );
  } catch {
    return [];
  }
}

/**
 * Store what one status-line invocation reported. Returns the snapshot it
 * wrote, or `null` when the payload had no usage — in which case the previous
 * snapshot is kept, because the docs say `rate_limits` is absent until a
 * session's first API response, and a fresh session must not erase a good
 * reading from the one before it.
 *
 * Written to a temporary file and renamed so a concurrent reader never sees a
 * half-written file. Claude Code may run several sessions, each refreshing its
 * status line; the last writer wins, and every writer reports the same account.
 */
export async function recordClaudeStatusline(
  payload: unknown,
  file: string = claudeUsageFile(),
  now: Date = new Date(),
): Promise<ClaudeUsageSnapshot | null> {
  const limits = pickClaudeRateLimits(payload);
  if (limits === null) return null;
  const snapshot: ClaudeUsageSnapshot = {
    version: 1,
    seenAt: now.toISOString(),
    rate_limits: limits,
  };
  await mkdir(nodePath.dirname(file), { recursive: true });
  const temporary = `${file}.${String(process.pid)}.${String(now.getTime())}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(snapshot), "utf8");
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  return snapshot;
}

/** `5h 24% · 7d 41%` — what the relay prints as the status line itself. */
export function describeClaudeUsage(windows: readonly UsageWindow[]): string {
  const labels: Record<string, string> = {
    five_hour: "5h",
    seven_day: "7d",
    spend_limit: "spend",
  };
  return windows
    .flatMap((window) =>
      window.state === "measured"
        ? [
            `${labels[window.window] ?? window.window} ${String(Math.round(window.used * 100))}%`,
          ]
        : [],
    )
    .join(" · ");
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
