import { memo, useMemo } from "react";
import { parseMarkdown, type Inline } from "../markdown.js";

function Spans({ parts }: { parts: Inline[] }) {
  return (
    <>
      {parts.map((p, i) =>
        p.kind === "code" ? (
          <code key={i}>{p.text}</code>
        ) : p.kind === "bold" ? (
          <strong key={i}>{p.text}</strong>
        ) : p.kind === "link" ? (
          // `target="_blank"`: the shell opens it in the system browser
          // rather than replacing the Desk (see `setWindowOpenHandler`).
          <a key={i} href={p.href} target="_blank" rel="noreferrer">
            {p.text}
          </a>
        ) : (
          p.text
        ),
      )}
    </>
  );
}

/** Renders an agent's answer. See `markdown.ts` for why there is no HTML path. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  return (
    <div className="md">
      {blocks.map((b, i) =>
        b.kind === "code" ? (
          <pre key={i} data-lang={b.lang || undefined}>
            <code>{b.text}</code>
          </pre>
        ) : b.kind === "table" ? (
          <div key={i} className="md-table">
            <table>
              <thead>
                <tr>
                  {b.head.map((cell, j) => (
                    <th key={j}>
                      <Spans parts={cell} />
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {b.rows.map((row, r) => (
                  <tr key={r}>
                    {row.map((cell, j) => (
                      <td key={j}>
                        <Spans parts={cell} />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : b.kind === "heading" ? (
          <p key={i} className="md-h" data-level={b.level}>
            <Spans parts={b.text} />
          </p>
        ) : b.kind === "list" ? (
          b.ordered ? (
            <ol key={i}>
              {b.items.map((item, j) => (
                <li key={j}>
                  <Spans parts={item} />
                </li>
              ))}
            </ol>
          ) : (
            <ul key={i}>
              {b.items.map((item, j) => (
                <li key={j}>
                  <Spans parts={item} />
                </li>
              ))}
            </ul>
          )
        ) : (
          <p key={i}>
            <Spans parts={b.text} />
          </p>
        ),
      )}
    </div>
  );
});
