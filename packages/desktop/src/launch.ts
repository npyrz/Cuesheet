/**
 * The facts the main process and the preload have to agree on.
 *
 * **This module imports nothing.** The preload runs sandboxed — no `require`,
 * no `node:*`, no filesystem — so a single `import "node:path"` anywhere in
 * its import graph is a preload that throws before it can expose the bridge,
 * and a window that comes up with no `window.cuesheet` and no error worth
 * reading. Path resolution lives next door in `ui-entry.ts`, which only the
 * main process imports.
 */

/**
 * How the bound daemon port reaches the preload.
 *
 * `additionalArguments` is the sandbox-safe channel: a sandboxed preload has
 * no Node, but it does get `process.argv`. The alternative, a synchronous IPC
 * round-trip on first paint, is a slower way to learn the same number.
 */
export const DAEMON_PORT_FLAG = "--cuesheet-daemon-port=";

/** The IPC channel behind `window.cuesheet.chooseDirectory()`. */
export const CHOOSE_DIRECTORY_CHANNEL = "cuesheet:choose-directory";

/**
 * The IPC channel behind `window.cuesheet.setActiveProject()`.
 *
 * The one message that travels renderer → main, and it is `send` rather than
 * `invoke` because there is no answer: the Desk is telling the shell what it
 * is showing, not asking permission. Step 41 — the window title and the tray
 * follow the switcher, and only the Desk knows where the switcher went.
 */
export const ACTIVE_PROJECT_CHANNEL = "cuesheet:active-project";

/** Where the Desk's dev server listens. Mirrors `strictPort: 5173` in the UI's vite config. */
export const DEFAULT_DEV_SERVER = "http://localhost:5173";

export function daemonPortArg(port: number): string {
  return `${DAEMON_PORT_FLAG}${port}`;
}

/**
 * What to hand the preload — which depends on where the page came from, and
 * getting this backwards costs you the whole dev loop.
 *
 * `apiOrigin()` in the UI prefers `daemonPort` over a relative URL whenever it
 * is present. That is right for a `file://` page, which has no origin to be
 * relative *to*. It is wrong for the Vite dev server: the page is served from
 * `http://localhost:5173`, an absolute `http://127.0.0.1:7373` is a different
 * origin, the daemon sends no CORS headers — deliberately, because a loopback
 * daemon that answers any website is a vulnerability, not a feature — and
 * every fetch dies as "Failed to fetch" behind a window that otherwise looks
 * fine. The dev server proxies `/api` and `/ws` precisely so relative works.
 *
 * So the dev server gets no port, and says so out loud here rather than in a
 * comment nobody reads while chasing a CORS error.
 */
export function bridgeArguments(
  source: "dev-server" | "file",
  port: number,
): string[] {
  return source === "dev-server" ? [] : [daemonPortArg(port)];
}

/**
 * The port the main process passed, or `undefined` when nothing passed one.
 *
 * `undefined` is a real answer rather than a failure: `apiOrigin()` in the UI
 * treats a missing port as "same origin", which is exactly right for the dev
 * server and for a browser pointed straight at the daemon.
 */
export function parseDaemonPort(argv: readonly string[]): number | undefined {
  for (const arg of argv) {
    if (!arg.startsWith(DAEMON_PORT_FLAG)) continue;
    const raw = arg.slice(DAEMON_PORT_FLAG.length);
    // Digits only, deliberately: `parseInt` reads "73.7" as 73 and the Desk
    // would then fetch, forever and quietly, from a port nothing is on.
    if (!/^\d{1,5}$/.test(raw)) continue;
    const port = Number(raw);
    if (port > 0 && port <= 65535) return port;
  }
  return undefined;
}

/** Where a dev build should look for a running Vite. */
export function devServerUrl(
  env: Record<string, string | undefined> = process.env,
): string {
  const configured = env["CUESHEET_DEV_SERVER"];
  return configured !== undefined && configured !== ""
    ? configured
    : DEFAULT_DEV_SERVER;
}

/**
 * Whether a URL the window is navigating to is the app loading itself.
 *
 * Step 45 put the first real external links on screen — the install links the
 * README has always drawn on the Add-a-Station panel — and every one of them
 * carries `target="_blank"`, which `setWindowOpenHandler` catches. This is
 * the guard behind that mechanism, because a plain `<a href>` is a
 * *navigation* rather than a window-open: it replaces this window's contents,
 * so the Desk becomes a web page with no address bar and no way back, while
 * the daemon goes on running behind it.
 *
 * `file:` is the packaged Desk. `devServer` is Vite's origin in development,
 * and `null` in a packaged build — compared by origin rather than by prefix,
 * so `http://localhost:5173.evil.test` is not mistaken for `localhost:5173`.
 */
export function staysInApp(url: string, devServer: string | null): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // Not a URL at all is not a place this window is allowed to go.
    return false;
  }
  if (parsed.protocol === "file:") return true;
  if (devServer === null) return false;
  try {
    return parsed.origin === new URL(devServer).origin;
  } catch {
    return false;
  }
}

/**
 * The one partition the Desk's browser panel may use. Persistent, so a site
 * you sign in to stays signed in, and separate from the Desk's own session,
 * so nothing a page stores can reach the Desk or the daemon's cookies.
 */
export const BROWSER_PARTITION = "persist:cuesheet-browser";

/**
 * Whether the renderer may attach a `<webview>` with these parameters.
 *
 * The browser panel is the only legitimate `<webview>` in the app, so
 * anything that does not look exactly like it is refused: a different
 * partition (for example the Desk's own session) or a starting page that is
 * not a web page. `about:blank` is allowed because a webview may be created
 * before it has anywhere to go.
 */
export function webviewAllowed(params: {
  src?: string;
  partition?: string;
}): boolean {
  if (params.partition !== BROWSER_PARTITION) return false;
  const src = params.src ?? "";
  if (src === "" || src === "about:blank") return true;
  return isWebUrl(src);
}

/** http(s), and nothing else, for anywhere the browser panel may go. */
export function isWebUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}
