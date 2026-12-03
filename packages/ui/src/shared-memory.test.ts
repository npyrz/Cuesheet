import { describe, expect, it } from "vitest";
import {
  classifyConflict,
  editorText,
  isDirty,
  MEMORY_LIMIT,
  memoryMeter,
  memoryOrigin,
  memoryOutline,
  memoryStats,
} from "./shared-memory.js";

const imported = {
  text: "## From AGENTS.md\nUse npm.",
  sources: ["AGENTS.md"],
};

describe("shared memory editor", () => {
  it("shows imported context when CUESHEET.md is only whitespace", () => {
    // The daemon treats this file as empty and agents read AGENTS.md; the
    // editor used to show the blank file and hide that.
    const load = { text: "  \n\n", revision: "r", imported };
    expect(memoryOrigin(load)).toEqual({
      kind: "imported",
      sources: ["AGENTS.md"],
      text: imported.text,
    });
    expect(editorText(load)).toBe("");
  });

  it("prefers saved notes, and reports a project with nothing at all", () => {
    expect(memoryOrigin({ text: "Notes.", revision: "r" })).toEqual({
      kind: "saved",
    });
    expect(memoryOrigin({ text: "", revision: "r" })).toEqual({
      kind: "empty",
    });
  });

  it("does not call a CRLF file edited the moment it opens", () => {
    const load = { text: "a\r\nb\r\n", revision: "r" };
    expect(editorText(load)).toBe("a\nb\n");
    expect(isDirty("a\nb\n", load.text)).toBe(false);
    expect(isDirty("a\nb\nc", load.text)).toBe(true);
  });

  it("measures the limit in UTF-8 bytes, as the daemon does", () => {
    const emoji = "😀".repeat(MEMORY_LIMIT / 4);
    expect(emoji.length).toBe(MEMORY_LIMIT / 2);
    expect(memoryMeter(emoji)).toMatchObject({ over: false, ratio: 1 });
    expect(memoryMeter(emoji + "x")).toMatchObject({ over: true, tone: "bad" });
    expect(memoryMeter("x".repeat(29_000)).tone).toBe("warn");
    expect(memoryMeter("").label).toBe("0 / 32 KiB");
  });

  it("outlines headings but not ones inside code fences", () => {
    const text = "# Notes\nx\n```\n# not a heading\n```\n## Tests\n";
    const outline = memoryOutline(text);
    expect(outline.map((h) => [h.level, h.text])).toEqual([
      [1, "Notes"],
      [2, "Tests"],
    ]);
    expect(text.slice(outline[1]!.offset).startsWith("## Tests")).toBe(true);
  });

  it("counts lines and words", () => {
    expect(memoryStats("")).toEqual({ lines: 0, words: 0 });
    expect(memoryStats("one two\nthree")).toEqual({ lines: 2, words: 3 });
  });

  it("tells a moved file from a save that was only locked", () => {
    expect(classifyConflict("a", { text: "", revision: "a" })).toBe("busy");
    expect(classifyConflict("a", { text: "x", revision: "b" })).toBe(
      "changed",
    );
  });
});
