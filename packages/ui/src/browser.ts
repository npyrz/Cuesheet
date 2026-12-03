/**
 * The browser pane's decisions, kept out of the `.tsx` so a test can reach
 * them: what an address-bar entry means, which URLs the pane refuses to
 * frame, and which URLs in terminal output are worth offering.
 *
 * The pane is a sandboxed `<iframe>`, not Electron's `<webview>`. A webview
 * would mean relaxing the shell's `sandbox: true` window for a feature only
 * the desktop app could then have — and the daemon-first rule says anything
 * only the desktop can do is a design error. An iframe works in the Electron
 * window, a browser tab and the phone alike. Its known cost is that many
 * public sites refuse to be framed (`X-Frame-Options`, `frame-ancestors`),
 * which is why "open in your browser" is always one click away. What the
 * pane is for — the dev server the agents just started — frames fine.
 */

export type Parsed = { ok: true; url: string } | { ok: false; error: string };

const LOCAL_HOST =
  /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)(:\d+)?$/i;

/**
 * An address-bar entry as a URL, or why not.
 *
 * - `localhost:5173`, `127.0.0.1:8080/x` → `http://…`: a dev server is never
 *   TLS, and guessing https for one is the classic blank-pane bug.
 * - `example.com` → `https://example.com`.
 * - `0.0.0.0` is rewritten to `localhost`: servers print it as their bind
 *   address, and Chromium refuses to navigate to it.
 * - Anything that is not http(s) is refused. `javascript:`, `file:` and
 *   `data:` in a frame next to the Desk are not features.
 */
export function parseAddress(input: string): Parsed {
  const raw = input.trim();
  if (!raw) return { ok: false, error: "Enter a URL." };
  let candidate = raw;
  if (!/^[a-z][a-z\d+.-]*:\/\//i.test(raw)) {
    if (/^[a-z][a-z\d+.-]*:(?!\d)/i.test(raw))
      return { ok: false, error: "Only http and https pages can be opened." };
    const host = raw.split(/[/?#]/, 1)[0]!;
    if (/\s/.test(raw) || (!host.includes(".") && !LOCAL_HOST.test(host)))
      return { ok: false, error: `“${raw}” is not a URL.` };
    candidate = (LOCAL_HOST.test(host) ? "http://" : "https://") + raw;
  }
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return { ok: false, error: `“${raw}” is not a URL.` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    return { ok: false, error: "Only http and https pages can be opened." };
  if (url.hostname === "0.0.0.0") url.hostname = "localhost";
  return { ok: true, url: url.href };
}

/**
 * Whether the pane must refuse to frame this URL.
 *
 * The daemon's own origin is the one that matters: the frame is sandboxed
 * with `allow-scripts allow-same-origin` (dev servers need both), and that
 * pair on a same-origin document can reach out of the sandbox and into the
 * Desk — which can open a terminal. `appOrigin` is the origin the Desk is
 * served from, and `daemonOrigin` where its API lives (they differ in dev and
 * in Electron).
 */
export function refusedOrigin(
  url: string,
  appOrigin: string,
  daemonOrigin: string,
): string | null {
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    return "Not a URL.";
  }
  const same = (o: string) => {
    try {
      return new URL(o).origin === origin;
    } catch {
      return false;
    }
  };
  if (same(appOrigin) || same(daemonOrigin))
    return "Cuesheet's own address cannot be opened inside Cuesheet.";
  return null;
}

/** Local server URLs printed in terminal output, newest first, deduplicated. */
export function localUrls(lines: readonly string[], limit = 6): string[] {
  const found: string[] = [];
  const pattern =
    /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d{2,5})?(?:\/[^\s"'<>)\]]*)?/gi;
  for (let i = lines.length - 1; i >= 0 && found.length < limit; i--) {
    for (const match of lines[i]!.match(pattern) ?? []) {
      const parsed = parseAddress(match.replace(/[.,;:]+$/, ""));
      if (parsed.ok && !found.includes(parsed.url)) found.push(parsed.url);
    }
  }
  return found.slice(0, limit);
}

/** A back/forward stack the pane keeps itself: a cross-origin frame's own history is unreadable. */
export interface History {
  entries: string[];
  index: number;
}

export const emptyHistory: History = { entries: [], index: -1 };

export function visit(h: History, url: string): History {
  if (h.entries[h.index] === url) return h;
  const entries = [...h.entries.slice(0, h.index + 1), url].slice(-50);
  return { entries, index: entries.length - 1 };
}

export function step(h: History, by: -1 | 1): History {
  const index = h.index + by;
  return index < 0 || index >= h.entries.length ? h : { ...h, index };
}

/** Mirrors `BROWSER_PARTITION` in `desktop/src/launch.ts`, which refuses any other. */
export const BROWSER_PARTITION = "persist:cuesheet-browser";
