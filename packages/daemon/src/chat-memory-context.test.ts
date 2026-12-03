import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { extractNotes, projectContext, seedChatMemory } from "./chat-memory.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(nodePath.join(tmpdir(), "cuesheet-ctx-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

describe("project context for a project new to Cuesheet", () => {
  it("imports agent context files, labelled, and ignores the README then", async () => {
    await writeFile(nodePath.join(root, "AGENTS.md"), "Use pnpm.");
    await mkdir(nodePath.join(root, ".claude"));
    await writeFile(
      nodePath.join(root, ".claude", "CLAUDE.md"),
      "Tabs, not spaces.",
    );
    await writeFile(nodePath.join(root, "README.md"), "# App");
    const ctx = await projectContext(root);
    expect(ctx.sources).toEqual(["AGENTS.md", ".claude/CLAUDE.md"]);
    expect(ctx.text).toContain("## From AGENTS.md\nUse pnpm.");
    expect(ctx.fresh).toBe(false);
  });

  it("prefers CUESHEET.md once it has content", async () => {
    await writeFile(nodePath.join(root, "AGENTS.md"), "Use pnpm.");
    await writeFile(nodePath.join(root, "CUESHEET.md"), "Our notes.");
    expect(await projectContext(root)).toEqual({
      text: "Our notes.",
      sources: ["CUESHEET.md"],
      fresh: false,
    });
  });

  it("falls back to the README and still asks the first turn for notes", async () => {
    await writeFile(nodePath.join(root, "README.md"), "# App\nA tool.");
    const ctx = await projectContext(root);
    expect(ctx.sources).toEqual(["README.md"]);
    expect(ctx.fresh).toBe(true);
    expect(
      (await projectContext(await mkdtemp(nodePath.join(tmpdir(), "e-"))))
        .fresh,
    ).toBe(true);
  });

  it("keeps the first lead's notes, and never overwrites existing memory", async () => {
    const report =
      "Done the task.\n\n## Project notes\n- TypeScript monorepo with npm workspaces\n- Tests: npm test\n\n## Unrelated\nx";
    const notes = extractNotes(report);
    expect(notes).toBe(
      "- TypeScript monorepo with npm workspaces\n- Tests: npm test",
    );
    await seedChatMemory(root, notes!);
    expect(
      await readFile(nodePath.join(root, "CUESHEET.md"), "utf8"),
    ).toContain("npm workspaces");
    await seedChatMemory(
      root,
      "- something else entirely, long enough to count",
    );
    expect(
      await readFile(nodePath.join(root, "CUESHEET.md"), "utf8"),
    ).not.toContain("something else");
    expect(extractNotes("no section here")).toBe(null);
  });

  it("seeds an existing but blank CUESHEET.md instead of dropping the notes", async () => {
    // A blank file reads as "no memory", so every turn asked for first notes;
    // creating with `wx` then threw each one away on EEXIST.
    await writeFile(nodePath.join(root, "CUESHEET.md"), "  \r\n\n");
    expect((await projectContext(root)).fresh).toBe(true);
    await seedChatMemory(root, "- Build with npm run build, test with vitest");
    const ctx = await projectContext(root);
    expect(ctx.sources).toEqual(["CUESHEET.md"]);
    expect(ctx.text).toContain("npm run build");
  });

  it("leaves an unreadable CUESHEET.md alone", async () => {
    await mkdir(nodePath.join(root, "CUESHEET.md"));
    await seedChatMemory(root, "- notes long enough to have been extracted");
    expect((await projectContext(root)).sources).not.toContain("CUESHEET.md");
  });
});
