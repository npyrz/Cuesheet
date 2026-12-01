import { describe, expect, it } from "vitest";
import { shortPath } from "./format.js";

describe("shortPath", () => {
  it("keeps the tail, which is the part that identifies the file", () => {
    expect(shortPath("/Users/noah/code/api/src/limit.ts")).toBe(
      "…/src/limit.ts",
    );
  });

  it("leaves a short path alone", () => {
    expect(shortPath("src/limit.ts")).toBe("src/limit.ts");
  });

  it("handles Windows separators", () => {
    expect(shortPath("C:\\Users\\noah\\code\\api\\src\\limit.ts")).toBe(
      "…/src/limit.ts",
    );
  });
});
