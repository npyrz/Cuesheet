import { describe, expect, it } from "vitest";
import { parseInline, parseMarkdown } from "./markdown.js";

describe("answer markdown", () => {
  it("parses fences, headings, lists and paragraphs", () => {
    const blocks = parseMarkdown(
      "## Plan\n\n1. First\n2. **Second**\n\n- a\n- b\n\n```ts\nconst x = 1;\n```\nDone.",
    );
    expect(blocks.map((b) => b.kind)).toEqual([
      "heading",
      "list",
      "list",
      "code",
      "paragraph",
    ]);
    expect(blocks[1]).toMatchObject({ ordered: true });
    expect(blocks[3]).toEqual({
      kind: "code",
      lang: "ts",
      text: "const x = 1;",
    });
  });

  it("keeps markup it does not recognise as literal text", () => {
    expect(parseInline("<img src=x onerror=alert(1)> and `code`")).toEqual([
      { kind: "text", text: "<img src=x onerror=alert(1)> and " },
      { kind: "code", text: "code" },
    ]);
    expect(parseInline("a ** b")).toEqual([{ kind: "text", text: "a ** b" }]);
  });

  it("parses a table — the shape a real file-listing answer came back in", () => {
    const blocks = parseMarkdown(
      "Files:\n\n| File | Description |\n|---|---|\n| `server.mjs` | Serves **HTML** |\n| a \\| b | pipe |\n\nDone.",
    );
    expect(blocks.map((b) => b.kind)).toEqual([
      "paragraph",
      "table",
      "paragraph",
    ]);
    const table = blocks[1] as Extract<
      ReturnType<typeof parseMarkdown>[number],
      { kind: "table" }
    >;
    expect(table.head).toEqual([
      [{ kind: "text", text: "File" }],
      [{ kind: "text", text: "Description" }],
    ]);
    expect(table.rows[0]![0]).toEqual([{ kind: "code", text: "server.mjs" }]);
    expect(table.rows[1]![0]).toEqual([{ kind: "text", text: "a | b" }]);
  });

  it("leaves pipes without a rule row as text", () => {
    expect(parseMarkdown("| not | a table |").map((b) => b.kind)).toEqual([
      "paragraph",
    ]);
  });

  it("links http(s) only", () => {
    expect(parseInline("see [docs](https://x.test/a) now")).toEqual([
      { kind: "text", text: "see " },
      { kind: "link", text: "docs", href: "https://x.test/a" },
      { kind: "text", text: " now" },
    ]);
    expect(parseInline("[x](javascript:alert(1))")).toEqual([
      { kind: "text", text: "[x](javascript:alert(1))" },
    ]);
  });

  it("runs an unclosed fence to the end", () => {
    expect(parseMarkdown("```\nopen")).toEqual([
      { kind: "code", lang: "", text: "open" },
    ]);
  });
});
