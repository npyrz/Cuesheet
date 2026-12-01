import { describe, expect, it } from "vitest";
import { isDismiss, trapIndex } from "./keys.js";

describe("trapIndex", () => {
  it("cycles forwards and backwards within the modal", () => {
    expect(trapIndex("Tab", false, { count: 4, current: 3 })).toBe(0);
    expect(trapIndex("Tab", true, { count: 4, current: 0 })).toBe(3);
  });

  it("enters at the top going forwards and the bottom going back", () => {
    // What a click on the scrim leaves behind: focus outside the trap.
    expect(trapIndex("Tab", false, { count: 4, current: -1 })).toBe(0);
    expect(trapIndex("Tab", true, { count: 4, current: -1 })).toBe(3);
  });

  it("ignores every key but Tab", () => {
    expect(trapIndex("ArrowDown", false, { count: 4, current: 0 })).toBeNull();
  });

  it("ignores a modal with nothing focusable in it", () => {
    expect(trapIndex("Tab", false, { count: 0, current: -1 })).toBeNull();
  });
});

describe("dismiss", () => {
  it("knows both spellings of Escape", () => {
    // One spelling, in one place — `LedgerPanel` had its own, on an element
    // nothing ever focused.
    expect(isDismiss("Escape")).toBe(true);
    expect(isDismiss("Esc")).toBe(true);
    expect(isDismiss("Delete")).toBe(false);
  });
});
