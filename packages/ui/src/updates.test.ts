import { describe, expect, it } from "vitest";
import { updateNotice } from "./updates.js";

describe("the update notice", () => {
  it("speaks only when there is something to install", () => {
    expect(updateNotice(undefined)).toBeNull();
    expect(updateNotice({ phase: "idle", version: "build-1-abc" })).toBeNull();
    expect(updateNotice({ phase: "checking" })).toBeNull();
    expect(updateNotice({ phase: "error", version: "build-1-abc" })).toBeNull();
    expect(updateNotice({ phase: "available", version: "build-2-def" })).toBe(
      "Update your Cuesheet: release build-2-def has been published.",
    );
    expect(updateNotice({ phase: "ready", version: "1.2.0" })).toMatch(
      /ready to install/,
    );
  });

  it("stays quiet for a dismissed release but not for the next one", () => {
    const dismissed = "build-2-def";
    expect(
      updateNotice({ phase: "available", version: "build-2-def" }, dismissed),
    ).toBeNull();
    expect(
      updateNotice({ phase: "available", version: "build-3-fed" }, dismissed),
    ).not.toBeNull();
  });
});
