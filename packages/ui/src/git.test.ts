import { describe, expect, it } from "vitest";
import type { GitStatus } from "@cuesheet/core";
import { ago, diffLineKind, syncAction } from "./git.js";

const status = (over: Partial<GitStatus>): GitStatus => ({
  repo: true,
  branch: "beta",
  head: "abc",
  upstream: "origin/beta",
  ahead: 0,
  behind: 0,
  files: [],
  remote: "git@github.com:a/b.git",
  web: "https://github.com/a/b",
  fetchedAt: null,
  ...over,
});

describe("git view decisions", () => {
  it("shows the one sync action that moves the branch forward", () => {
    expect(syncAction(status({ upstream: null })).label).toBe("publish branch");
    expect(syncAction(status({ ahead: 2, behind: 1 })).route).toBe("pull");
    expect(syncAction(status({ ahead: 2 })).label).toBe("push origin 2↑");
    expect(syncAction(status({})).route).toBe("fetch");
    // No remote at all: nothing to publish to, so fetch (which explains).
    expect(syncAction(status({ upstream: null, remote: null })).route).toBe(
      "fetch",
    );
  });

  it("reads timestamps as relative ages", () => {
    const now = Date.parse("2026-11-30T12:00:00Z");
    expect(ago("2026-11-30T11:59:50Z", now)).toBe("just now");
    expect(ago("2026-11-30T11:30:00Z", now)).toBe("30m ago");
    expect(ago("2026-11-28T12:00:00Z", now)).toBe("2d ago");
    expect(ago(null, now)).toBe("");
  });

  it("classifies diff lines, headers before additions", () => {
    expect(diffLineKind("+++ b/a.ts")).toBe("meta");
    expect(diffLineKind("+added")).toBe("add");
    expect(diffLineKind("-gone")).toBe("del");
    expect(diffLineKind("@@ -1 +1 @@")).toBe("hunk");
    expect(diffLineKind(" same")).toBe("ctx");
  });
});
