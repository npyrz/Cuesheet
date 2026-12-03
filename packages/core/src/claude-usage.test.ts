/**
 * The payload below is the docs' own example, not a capture: the status-line
 * schema is documented (code.claude.com/docs/en/statusline), and nothing in CI
 * runs an interactive Claude Code session to capture one. If a captured payload
 * ever disagrees with this, the capture wins and this test changes.
 */
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { describe, expect, it } from "vitest";
import {
  claudeUsageFile,
  claudeUsageWindows,
  describeClaudeUsage,
  pickClaudeRateLimits,
  readClaudeUsage,
  recordClaudeStatusline,
} from "./claude-usage.js";

const DOCUMENTED = {
  session_id: "not-stored",
  cwd: "/also/not/stored",
  rate_limits: {
    five_hour: { used_percentage: 23.5, resets_at: 1738425600 },
    seven_day: { used_percentage: 41.2, resets_at: 1738857600 },
    spend_limit: {
      used_percentage: 62.8,
      resets_at: 1740787200,
      used_usd: 314.12,
      limit_usd: 500,
      period: "monthly",
    },
  },
};
/** Before every documented reset, so no window is dropped as expired. */
const BEFORE = 1738000000 * 1000;

describe("Claude Code status-line usage", () => {
  it("keeps only the documented windows and fields", () => {
    expect(pickClaudeRateLimits(DOCUMENTED)).toEqual({
      five_hour: { used_percentage: 23.5, resets_at: 1738425600 },
      seven_day: { used_percentage: 41.2, resets_at: 1738857600 },
      spend_limit: { used_percentage: 62.8, resets_at: 1740787200 },
    });
    expect(pickClaudeRateLimits({})).toBeNull();
    expect(pickClaudeRateLimits({ rate_limits: {} })).toBeNull();
  });

  it("reads 0–100 percentages as fractions, never as raw numbers", () => {
    const windows = claudeUsageWindows(
      { version: 1, seenAt: "2025-02-01T00:00:00.000Z", ...DOCUMENTED },
      BEFORE,
      true,
    );
    expect(windows.map((w) => w.window)).toEqual([
      "five_hour",
      "seven_day",
      "spend_limit",
    ]);
    const used = windows.map((w) => (w.state === "measured" ? w.used : NaN));
    [0.235, 0.412, 0.628].forEach((expected, i) =>
      expect(used[i]).toBeCloseTo(expected, 9),
    );
    expect(windows[0]).toMatchObject({
      seenAt: "2025-02-01T00:00:00.000Z",
      resetsAt: new Date(1738425600 * 1000).toISOString(),
    });
  });

  it("drops off-schema values instead of clamping them into a claim", () => {
    expect(
      pickClaudeRateLimits({
        rate_limits: {
          five_hour: { used_percentage: 140 },
          seven_day: { used_percentage: "41" },
          spend_limit: { used_percentage: 120 },
        },
      }),
    ).toEqual({ spend_limit: { used_percentage: 120 } });
    // Over-limit spend is a spent window when asked for.
    const overSpend = {
      version: 1,
      seenAt: "2025-02-01T00:00:00.000Z",
      rate_limits: { spend_limit: { used_percentage: 120 } },
    };
    expect(claudeUsageWindows(overSpend, Date.now(), true)).toMatchObject([
      { window: "spend_limit", used: 1 },
    ]);
  });

  it("keeps a soft spend budget away from the pre-run check by default", () => {
    // Spend can pass 100, so it is not a wall; a measured window would feed
    // `block_at` and refuse Claude runs on a gateway's soft budget.
    expect(
      claudeUsageWindows(
        { version: 1, seenAt: "2025-02-01T00:00:00.000Z", ...DOCUMENTED },
        BEFORE,
      ).map((w) => w.window),
    ).toEqual(["five_hour", "seven_day"]);
  });

  it("forgets a window once it has reset", () => {
    const after = 1738425600 * 1000 + 1;
    expect(
      claudeUsageWindows(
        { version: 1, seenAt: "2025-02-01T00:00:00.000Z", ...DOCUMENTED },
        after,
        true,
      ).map((w) => w.window),
    ).toEqual(["seven_day", "spend_limit"]);
  });

  it("round-trips through the relay file and keeps a reading across an empty session", async () => {
    const dir = await mkdtemp(nodePath.join(tmpdir(), "cuesheet-cc-usage-"));
    const file = nodePath.join(dir, "usage", "claude-code.json");
    expect(await readClaudeUsage(file, BEFORE)).toEqual([]);

    const at = new Date("2025-02-01T00:00:00.000Z");
    expect(await recordClaudeStatusline(DOCUMENTED, file, at)).not.toBeNull();
    const stored = await readFile(file, "utf8");
    expect(stored).not.toContain("not-stored");

    // A new session has no `rate_limits` until its first response.
    expect(await recordClaudeStatusline({ session_id: "x" }, file)).toBeNull();
    const windows = await readClaudeUsage(file, BEFORE, true);
    expect(describeClaudeUsage(windows)).toBe("5h 24% · 7d 41% · spend 63%");

    await writeFile(file, "{ torn", "utf8");
    expect(await readClaudeUsage(file, BEFORE)).toEqual([]);
  });

  it("lives under ~/.cuesheet on both platforms", () => {
    expect(
      claudeUsageFile({ platform: "win32", homedir: "C:\\Users\\a" }),
    ).toBe("C:\\Users\\a\\.cuesheet\\usage\\claude-code.json");
    expect(claudeUsageFile({ platform: "darwin", homedir: "/Users/a" })).toBe(
      "/Users/a/.cuesheet/usage/claude-code.json",
    );
  });
});
