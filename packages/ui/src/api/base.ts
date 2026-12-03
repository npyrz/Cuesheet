/**
 * Where the daemon is, from wherever this bundle happens to be running.
 *
 * The Desk has three hosts and they disagree about what a relative URL means:
 *
 * - **Vite dev server** — same origin, and `/api` + `/ws` are proxied to
 *   `:7373`. A relative URL is correct and a absolute one would break the
 *   proxy.
 * - **Electron (Step 21)** — the page is loaded from `file://`, where
 *   `fetch("/api/runs")` resolves to `file:///api/runs` and fails with an
 *   error that names neither the daemon nor the port. The preload exposes the
 *   bound port, and that is what the absolute URL is built from.
 * - **Served by the daemon, or a paired phone (M3)** — same origin again, and
 *   relative is right for the same reason as dev.
 *
 * Every fetch and the WebSocket URL go through here. This is one module now
 * and a scavenger hunt across a finished UI later, which is the only reason
 * it exists before there is an Electron shell to need it.
 */

/** What Step 21's preload will expose on `window`. */
export interface CuesheetBridge {
  /** `process.platform` from the main process — "darwin", "win32", … */
  platform: string;
  daemonPort?: number;
  /** The shell can host a real browser view (`<webview>`) for the browser panel. */
  embeddedBrowser?: boolean;
  chooseDirectory?: () => Promise<string | null>;
  /**
   * Tell the shell which project the Desk is showing, `null` for none.
   *
   * Optional like the picker, and for the same reason: a browser has no title
   * bar of ours and no tray, so it has nothing to tell. The Desk never depends
   * on the answer — nothing here reads back — which is what keeps this a shell
   * nicety rather than a second source of truth about the current project.
   */
  setActiveProject?: (project: ActiveProject | null) => void;
}

/** The whole of what the shell is told. See `switcher.ts`. */
export interface ActiveProject {
  id: string;
  name: string;
  root: string;
}

declare global {
  interface Window {
    cuesheet?: CuesheetBridge;
  }
}

export function bridge(): CuesheetBridge | undefined {
  return typeof window === "undefined" ? undefined : window.cuesheet;
}

/**
 * The origin to prefix every daemon URL with. Empty string means "relative",
 * which is the answer in a browser and the answer we want in a browser.
 */
export function apiOrigin(): string {
  const port = bridge()?.daemonPort;
  if (typeof port === "number") return `http://127.0.0.1:${port}`;

  // A `file://` page with no bridge has no sensible origin to guess, but
  // falling back to the default port is strictly better than emitting
  // `file:///api/...` and failing with a confusing error.
  if (typeof location !== "undefined" && location.protocol === "file:") {
    return "http://127.0.0.1:7373";
  }
  return "";
}

/** An HTTP URL for a daemon path — always pass a leading slash. */
export function apiUrl(path: string): string {
  return `${apiOrigin()}/api${path}`;
}

/**
 * The WebSocket URL for one project's events.
 *
 * Project-scoped since Step 32: a socket carries the events of the project you
 * asked for and no other, because the daemon gives each project its own bus
 * rather than filtering a shared one.
 *
 * It now goes through `/api` like every other call. It used to be the one
 * exception — `/ws` at the daemon root, with its own proxy entry — and keeping
 * that would have meant a second spelling of the project path in the dev proxy
 * for no benefit. One prefix, one proxy rule.
 */
export function socketUrl(projectId: string): string {
  const path = `/api/projects/${encodeURIComponent(projectId)}/ws`;
  const origin = apiOrigin();
  if (origin !== "") return `${origin.replace(/^http/, "ws")}${path}`;
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  return `${scheme}//${location.host}${path}`;
}
