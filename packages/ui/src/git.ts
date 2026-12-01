/**
 * The Git view's decisions, kept out of the component so they are testable:
 * which one sync button to show, how old a timestamp reads, how a diff line
 * is coloured.
 */
import type { GitStatus } from "@cuesheet/core";

export interface SyncAction {
  route: "fetch" | "pull" | "push";
  verb: string;
  label: string;
  icon: string;
}

/**
 * One primary button, as GitHub Desktop has: whatever moves the branch
 * forward. Behind wins over ahead, because pushing a branch that is behind
 * its upstream is refused anyway — pulling first is the only way through.
 */
export function syncAction(s: GitStatus): SyncAction {
  if (s.branch && !s.upstream && s.remote)
    return {
      route: "push",
      verb: "publish",
      label: "publish branch",
      icon: "⇡",
    };
  if (s.behind > 0)
    return {
      route: "pull",
      verb: "pull",
      label: `pull origin ${s.behind}↓`,
      icon: "⇣",
    };
  if (s.ahead > 0)
    return {
      route: "push",
      verb: "push",
      label: `push origin ${s.ahead}↑`,
      icon: "⇡",
    };
  return { route: "fetch", verb: "fetch", label: "fetch origin", icon: "⟳" };
}

export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "";
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (Number.isNaN(s)) return "";
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return m + "m ago";
  const h = Math.round(m / 60);
  if (h < 24) return h + "h ago";
  const d = Math.round(h / 24);
  if (d < 30) return d + "d ago";
  return new Date(iso).toLocaleDateString();
}

export type DiffLineKind = "add" | "del" | "hunk" | "meta" | "ctx";
export function diffLineKind(line: string): DiffLineKind {
  if (
    /^(diff --git|index |--- |\+\+\+ |new file|deleted file|similarity|rename |old mode|new mode)/.test(
      line,
    )
  )
    return "meta";
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "ctx";
}
