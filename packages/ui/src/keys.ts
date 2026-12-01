/**
 * Where Tab goes inside a modal, as an index into its focusable elements.
 *
 * A trap rather than the browser's own order, because `role="dialog"` with
 * `aria-modal` tells a screen reader the rest of the page is inert and does
 * nothing whatever to the tab order. Without this, the third Tab out of the
 * Add-a-Station panel lands on the Stop button of a live run behind the scrim
 * — reachable, invisible, and one Enter away.
 *
 * `current` of -1 means focus is somewhere outside the trap, which is what a
 * click on the scrim leaves behind: Tab from there enters at the top, and
 * Shift+Tab at the bottom.
 */
export function trapIndex(
  key: string,
  shift: boolean,
  list: { count: number; current: number },
): number | null {
  if (key !== "Tab" || list.count <= 0) return null;
  const { count, current } = list;
  if (current < 0) return shift ? count - 1 : 0;
  return shift ? (current - 1 + count) % count : (current + 1) % count;
}

/**
 * Whether a keystroke means "put this away".
 *
 * One spelling, in one place. Escape is the only dismissal this app has and
 * every modal was writing its own check for it — which is how `LedgerPanel`
 * ended up with an `onKeyDown` on an element nothing ever focused, listening
 * for a key that could therefore never reach it.
 */
export function isDismiss(key: string): boolean {
  return key === "Escape" || key === "Esc";
}
