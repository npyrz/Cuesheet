/**
 * Just enough Markdown for an agent's answer: fences, headings, lists,
 * paragraphs, and `code` / **bold** inline.
 *
 * Parsed into data and rendered as React elements, never as HTML. An answer
 * is model output, and a model can be talked into writing `<img onerror>` by
 * whatever file it read — so there is no `innerHTML` path to get wrong, and
 * no sanitiser dependency to keep current. Anything this does not recognise
 * stays literal text, which is the safe failure.
 */

export type Inline = { kind: "text" | "code" | "bold"; text: string };
export type Block =
  | { kind: "code"; lang: string; text: string }
  | { kind: "heading"; level: number; text: Inline[] }
  | { kind: "list"; ordered: boolean; items: Inline[][] }
  | { kind: "paragraph"; text: Inline[] };

const ITEM = /^\s*(?:[-*+]|(\d+)[.)])\s+(.*)$/;

export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  const pattern = /`([^`\n]+)`|\*\*([^*\n]+)\*\*/g;
  let at = 0;
  for (const m of text.matchAll(pattern)) {
    if (m.index > at) out.push({ kind: "text", text: text.slice(at, m.index) });
    out.push(
      m[1] !== undefined
        ? { kind: "code", text: m[1] }
        : { kind: "bold", text: m[2] ?? "" },
    );
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push({ kind: "text", text: text.slice(at) });
  return out;
}

export function parseMarkdown(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length)
      blocks.push({ kind: "paragraph", text: parseInline(para.join("\n")) });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = /^\s*```\s*([\w+-]*)\s*$/.exec(line);
    if (fence) {
      flush();
      const body: string[] = [];
      // An unclosed fence runs to the end, as it does in every renderer.
      while (++i < lines.length && !/^\s*```\s*$/.test(lines[i]!))
        body.push(lines[i]!);
      blocks.push({
        kind: "code",
        lang: fence[1] ?? "",
        text: body.join("\n"),
      });
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      blocks.push({
        kind: "heading",
        level: heading[1]!.length,
        text: parseInline(heading[2]!),
      });
      continue;
    }
    const item = ITEM.exec(line);
    if (item) {
      flush();
      const ordered = item[1] !== undefined;
      const last = blocks.at(-1);
      const list =
        last?.kind === "list" && last.ordered === ordered
          ? last
          : (blocks[blocks.push({ kind: "list", ordered, items: [] }) - 1] as {
              kind: "list";
              ordered: boolean;
              items: Inline[][];
            });
      list.items.push(parseInline(item[2]!));
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    para.push(line);
  }
  flush();
  return blocks;
}
