import { useEffect, useRef, useState } from "react";
import { apiOrigin, bridge } from "../api/base.js";
import {
  BROWSER_PARTITION,
  emptyHistory,
  parseAddress,
  refusedOrigin,
  step,
  visit,
  type History,
} from "../browser.js";
import { shortcutLabel } from "../panes.js";

const keys = (key: string, shift = false) =>
  shortcutLabel(bridge()?.platform ?? navigator.platform, key, shift);

/**
 * The parts of Electron's `<webview>` element this pane uses. Declared here
 * rather than importing Electron's types: the UI is one build for the
 * Electron window, a browser tab and the phone, and only the first has it.
 */
interface WebviewElement extends HTMLElement {
  loadURL(url: string): Promise<void>;
  goBack(): void;
  goForward(): void;
  canGoBack(): boolean;
  canGoForward(): boolean;
  reload(): void;
  stop(): void;
  getURL(): string;
}

/**
 * A browser in the side panel.
 *
 * In the desktop app it is a real `<webview>`: a top-level page in its own
 * sandboxed process and partition, so sites that refuse to be framed —
 * Google, GitHub, most sign-in pages — load as they would in a browser, and
 * a sign-in persists. The shell decides the guest's options and refuses any
 * attach that does not match this pane (`desktop/src/launch.ts`).
 *
 * Anywhere else (a browser tab, the phone) it falls back to a sandboxed
 * `<iframe>`, which is the best a web page can do: framing-hostile sites stay
 * blank there, so "open in your browser" is always one click away.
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
  const embedded = bridge()?.embeddedBrowser === true;
  const [address, setAddress] = useState("");
  const [error, setError] = useState("");
  // The frame fallback keeps its own history: a cross-origin frame's is
  // unreadable. The webview has a real one, mirrored into `nav`.
  const [history, setHistory] = useState<History>(emptyHistory);
  const [current, setCurrent] = useState<string | null>(null);
  const [reloads, setReloads] = useState(0);
  const [nav, setNav] = useState({ back: false, forward: false });
  const [loading, setLoading] = useState(false);
  const [title, setTitle] = useState("");
  const view = useRef<WebviewElement | null>(null);
  const ready = useRef(false);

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
    if (embedded) {
      // Before the guest is ready, `src` carries the first page; after it,
      // navigation goes through the guest so its own history records it.
      if (view.current && ready.current)
        view.current.loadURL(parsed.url).catch(() => undefined);
      setCurrent((c) => c ?? parsed.url);
      return;
    }
    setCurrent(parsed.url);
    setHistory((h) => visit(h, parsed.url));
    setReloads((n) => n + 1);
  };

  useEffect(() => {
    if (request) go(request.url);
    // Keyed on the request alone: only a new request should navigate.
  }, [request?.url, request?.nonce]);

  // The webview reports its own navigation; the address bar follows it.
  const mounted = current !== null;
  useEffect(() => {
    const el = view.current;
    if (!embedded || !el) return;
    const sync = () => {
      setNav({ back: el.canGoBack(), forward: el.canGoForward() });
      const url = el.getURL();
      if (url && url !== "about:blank") setAddress(url);
    };
    const onReady = () => {
      ready.current = true;
      sync();
    };
    const onStart = () => setLoading(true);
    const onStop = () => {
      setLoading(false);
      sync();
    };
    const onTitle = (e: Event) =>
      setTitle((e as Event & { title?: string }).title ?? "");
    const onFail = (e: Event) => {
      const fail = e as Event & {
        errorCode?: number;
        errorDescription?: string;
        isMainFrame?: boolean;
        validatedURL?: string;
      };
      // -3 is an aborted load (a redirect, or the user navigating again).
      if (fail.isMainFrame && fail.errorCode !== -3)
        setError(
          `Could not load ${fail.validatedURL ?? "the page"}: ${fail.errorDescription ?? "error " + String(fail.errorCode)}`,
        );
    };
    el.addEventListener("dom-ready", onReady);
    el.addEventListener("did-navigate", sync);
    el.addEventListener("did-navigate-in-page", sync);
    el.addEventListener("did-start-loading", onStart);
    el.addEventListener("did-stop-loading", onStop);
    el.addEventListener("page-title-updated", onTitle);
    el.addEventListener("did-fail-load", onFail);
    return () => {
      el.removeEventListener("dom-ready", onReady);
      el.removeEventListener("did-navigate", sync);
      el.removeEventListener("did-navigate-in-page", sync);
      el.removeEventListener("did-start-loading", onStart);
      el.removeEventListener("did-stop-loading", onStop);
      el.removeEventListener("page-title-updated", onTitle);
      el.removeEventListener("did-fail-load", onFail);
      ready.current = false;
    };
  }, [embedded, mounted]);

  const move = (by: -1 | 1) => {
    if (embedded) {
      if (by < 0) view.current?.goBack();
      else view.current?.goForward();
      return;
    }
    const next = step(history, by);
    setHistory(next);
    setCurrent(next.entries[next.index] ?? null);
    setAddress(next.entries[next.index] ?? "");
  };

  const canBack = embedded ? nav.back : history.index > 0;
  const canForward = embedded
    ? nav.forward
    : history.index < history.entries.length - 1;

  return (
    <>
      <header>
        <strong>Browser</strong>
        {title && <span title={title}>{title}</span>}
        <button
          className="icon-button"
          aria-label="Close browser"
          title={`Close (${keys("b", true)})`}
          onClick={onClose}
        >
          ×
        </button>
      </header>
      <div className="browser-bar" data-loading={loading || undefined}>
        <button
          className="icon-button"
          aria-label="Back"
          disabled={!canBack}
          onClick={() => move(-1)}
        >
          ‹
        </button>
        <button
          className="icon-button"
          aria-label="Forward"
          disabled={!canForward}
          onClick={() => move(1)}
        >
          ›
        </button>
        <button
          className="icon-button"
          aria-label={loading ? "Stop loading" : "Reload"}
          disabled={!current}
          onClick={() => {
            if (!embedded) setReloads((n) => n + 1);
            else if (loading) view.current?.stop();
            else view.current?.reload();
          }}
        >
          {loading ? "×" : "↻"}
        </button>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            go(address);
          }}
        >
          <input
            aria-label="Address"
            placeholder="google.com or localhost:5173"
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
            href={address || current}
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
        embedded ? (
          <webview
            ref={(el) => {
              view.current = el as unknown as WebviewElement | null;
            }}
            className="browser-frame browser-view"
            src={current}
            partition={BROWSER_PARTITION}
            // Lets window.open reach the shell's handler, which loads the
            // page in this view instead of opening a bare window.
            allowpopups
          />
        ) : (
          <>
            <iframe
              key={current + "#" + String(reloads)}
              className="browser-frame"
              title="Browser preview"
              src={current}
              // Scripts and same-origin because a dev server needs both;
              // never the Desk's own origin, which `refusedOrigin` keeps out.
              // No top-navigation: a framed page cannot replace the Desk.
              sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"
              referrerPolicy="no-referrer"
            />
            <p className="browser-note">
              Blank? Many public sites refuse to be shown inside another page;
              the desktop app opens them properly.
              <a href={current} target="_blank" rel="noreferrer">
                Open in your browser ↗
              </a>
            </p>
          </>
        )
      ) : (
        <div className="browser-empty">
          <h2>Browse without leaving the thread</h2>
          <p>
            {embedded
              ? "Type any address above. Sign-ins stay in this browser, separate from Cuesheet."
              : "Type an address above. Local dev servers work best: start one in the terminal and it shows up here."}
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
