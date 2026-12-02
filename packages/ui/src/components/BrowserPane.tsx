import { useEffect, useState } from "react";
import { apiOrigin, bridge } from "../api/base.js";
import { shortcutLabel } from "../panes.js";
import {
  emptyHistory,
  parseAddress,
  refusedOrigin,
  step,
  visit,
  type History,
} from "../browser.js";

const keys = (key: string, shift = false) =>
  shortcutLabel(bridge()?.platform ?? navigator.platform, key, shift);

/**
 * A preview browser in the side panel. See `browser.ts` for why it is a
 * sandboxed iframe rather than an Electron webview, and what that costs.
 *
 * `request` is a URL another surface asked to show (a dev server the
 * terminal printed); `nonce` makes asking for the same URL twice reload it.
 */
export function BrowserPane({
  request,
  suggestions,
  onClose,
}: {
  request: { url: string; nonce: number } | null;
  suggestions: string[];
  onClose: () => void;
}) {
  const [history, setHistory] = useState<History>(emptyHistory);
  const [address, setAddress] = useState("");
  const [error, setError] = useState("");
  const [reloads, setReloads] = useState(0);
  const current = history.entries[history.index] ?? null;

  const go = (input: string) => {
    const parsed = parseAddress(input);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    const refused = refusedOrigin(
      parsed.url,
      location.origin,
      apiOrigin() || location.origin,
    );
    if (refused) {
      setError(refused);
      return;
    }
    setError("");
    setAddress(parsed.url);
    setHistory((h) => visit(h, parsed.url));
    setReloads((n) => n + 1);
  };

  useEffect(() => {
    if (request) go(request.url);
    // Keyed on the request alone: only a new request should navigate.
  }, [request?.url, request?.nonce]);

  const move = (by: -1 | 1) => {
    const next = step(history, by);
    setHistory(next);
    setAddress(next.entries[next.index] ?? "");
  };

  return (
    <>
      <header>
        <strong>Browser</strong>
        <button
          className="icon-button"
          aria-label="Close browser"
          title={`Close (${keys("b", true)})`}
          onClick={onClose}
        >
          ×
        </button>
      </header>
      <div className="browser-bar">
        <button
          className="icon-button"
          aria-label="Back"
          disabled={history.index <= 0}
          onClick={() => move(-1)}
        >
          ‹
        </button>
        <button
          className="icon-button"
          aria-label="Forward"
          disabled={history.index >= history.entries.length - 1}
          onClick={() => move(1)}
        >
          ›
        </button>
        <button
          className="icon-button"
          aria-label="Reload"
          disabled={!current}
          onClick={() => setReloads((n) => n + 1)}
        >
          ↻
        </button>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            go(address);
          }}
        >
          <input
            aria-label="Address"
            placeholder="localhost:5173"
            spellCheck={false}
            autoComplete="off"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            onFocus={(e) => e.currentTarget.select()}
          />
        </form>
        {current && (
          <a
            className="icon-button"
            href={current}
            target="_blank"
            rel="noreferrer"
            aria-label="Open in your browser"
            title="Open in your browser"
          >
            ↗
          </a>
        )}
      </div>
      {error && (
        <p className="browser-error" role="alert">
          {error}
        </p>
      )}
      {current ? (
        <>
          <iframe
            key={current + "#" + String(reloads)}
            className="browser-frame"
            title="Browser preview"
            src={current}
            // Scripts and same-origin because a dev server needs both; never
            // the Desk's own origin, which `refusedOrigin` keeps out. No
            // top-navigation: a framed page cannot replace the Desk.
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"
            referrerPolicy="no-referrer"
          />
          <p className="browser-note">
            Blank? Many public sites refuse to be shown inside another app.
            <a href={current} target="_blank" rel="noreferrer">
              Open in your browser ↗
            </a>
          </p>
        </>
      ) : (
        <div className="browser-empty">
          <h2>Preview a page</h2>
          <p>
            Type an address above. Local dev servers work best: start one in the
            terminal and it shows up here.
          </p>
          {suggestions.length > 0 && (
            <ul aria-label="Local servers">
              {suggestions.map((u) => (
                <li key={u}>
                  <button onClick={() => go(u)}>{u}</button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </>
  );
}
