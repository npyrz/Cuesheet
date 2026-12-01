import { describe, expect, it } from "vitest";
import {
  admit,
  formatSize,
  isImage,
  MAX_FILE_BYTES,
  MAX_FILES,
} from "./attachments.js";

const f = (name: string, size = 10) => ({ name, size });

describe("composer attachments", () => {
  it("admits ordinary files in order", () => {
    expect(admit([], [f("a.png"), f("b.txt")])).toEqual({
      accepted: [0, 1],
      problems: [],
    });
  });

  it("refuses empty and oversize files by name, keeping the rest", () => {
    const r = admit(
      [],
      [f("ok.txt"), f("zero.txt", 0), f("big.zip", MAX_FILE_BYTES + 1)],
    );
    expect(r.accepted).toEqual([0]);
    expect(r.problems).toHaveLength(2);
    expect(r.problems[0]).toContain("zero.txt");
    expect(r.problems[1]).toContain("big.zip");
  });

  it("counts files already held against the per-message cap", () => {
    const held = Array.from({ length: MAX_FILES - 1 }, (_, i) => ({
      file: { name: `h${String(i)}` },
    }));
    const r = admit(held, [f("last.txt"), f("extra.txt")]);
    expect(r.accepted).toEqual([0]);
    expect(r.problems).toEqual([expect.stringContaining("extra.txt")]);
  });

  it("formats sizes and recognises images", () => {
    expect(formatSize(512)).toBe("512 B");
    expect(formatSize(2048)).toBe("2 KB");
    expect(formatSize(3 * 1024 * 1024)).toBe("3.0 MB");
    expect(isImage("image/png")).toBe(true);
    expect(isImage("application/pdf")).toBe(false);
  });
});
