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

  it("runs an unclosed fence to the end", () => {
    expect(parseMarkdown("```\nopen")).toEqual([
      { kind: "code", lang: "", text: "open" },
    ]);
  });
});
