/**
 * The three states every surface has and none of them had all of: nothing
 * yet, nothing to show, and nothing worked.
 *
 * Step 44. Before this, each surface invented its own — and the invention was
 * usually two states doing the work of three. The project view read
 * *"Reading this project's configuration…"* forever when `/stations` failed,
 * because `stations === null` meant both "in flight" and "the fetch threw";
 * the run list read *"No runs yet."* during the first fetch, which is a claim
 * about a project made before anybody asked it anything. A loading state that
 * is really an error, and an empty state that is really a loading state, are
 * the same bug: a surface reporting a fact it does not have.
 *
 * So the decision is made once, here, where a test can reach it — the same
 * division `posture.ts`, `runview.ts` and `limits.ts` already make. The `.tsx`
 * renders what comes back and decides nothing.
 */

/** How the last read of whatever a surface draws went. */
export type Load =
  | { status: "loading" }
  | { status: "ready" }
  | { status: "failed"; error: string };

export const LOADING: Load = { status: "loading" };
export const READY: Load = { status: "ready" };

/** What a given surface calls each of the three. */
export interface SurfaceCopy {
  /** In flight, as a sentence about what is being read. */
  loading: string;
  /** Read, and there is genuinely nothing — the headline. */
  empty: string;
  /** The sentence under it, if the headline is not the whole story. */
  emptyDetail?: string;
  /** The one action that fills it, if there is one. */
  action?: string;
  /** Names what could not be read. The cause is appended, never replaced. */
  failed: string;
}

export interface SurfaceState {
  kind: "loading" | "empty" | "error";
  title: string;
  detail: string | null;
  action: string | null;
  /** Whether trying again is the sensible response. Only ever true on error. */
  retry: boolean;
}

/**
 * Which of the three a surface is in, or `null` for "draw the real thing".
 *
 * `count` is how many rows the surface would draw right now, and it is what
 * separates the interesting cases from the obvious ones:
 *
 * - **Loading beats empty.** A zero you have not finished counting is not a
 *   zero. "No runs yet" during the first fetch is a statement about the
 *   project, made before the project was asked.
 * - **An error beats loading.** A failed fetch that keeps rendering a
 *   progress sentence is the worst of the three, because it never resolves
 *   and the screen keeps promising that it will.
 * - **Neither beats content.** A refresh that fails over a list that is
 *   already on screen leaves the list there. What is drawn is still true —
 *   it just may be a minute old — and blanking it to announce the failure
 *   trades something true for something loud. That is the error *banner's*
 *   job, which the shell already has.
 *
 * The cause is appended to `failed` rather than replacing it, because the two
 * sentences answer different questions: ours says what is missing from this
 * screen, the daemon's says why. `ECONNREFUSED` alone, centred in a pane,
 * tells you neither.
 */
export function describeSurface(
  load: Load,
  count: number,
  copy: SurfaceCopy,
): SurfaceState | null {
  if (count > 0) return null;

  if (load.status === "failed") {
    const cause = load.error.trim();
    return {
      kind: "error",
      title: copy.failed,
      detail: cause === "" ? null : cause,
      action: null,
      retry: true,
    };
  }

  if (load.status === "loading") {
    return {
      kind: "loading",
      title: copy.loading,
      detail: null,
      action: null,
      retry: false,
    };
  }

  return {
    kind: "empty",
    title: copy.empty,
    detail: copy.emptyDetail ?? null,
    action: copy.action ?? null,
    retry: false,
  };
}

export const providerCopy: SurfaceCopy = {
  loading: "Checking providers…",
  empty: "No providers registered.",
  failed: "Could not check providers.",
};
