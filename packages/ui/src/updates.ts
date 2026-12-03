/**
 * The Desk's standing "update your Cuesheet" notice.
 *
 * Every merge to `main` publishes a Latest release (`.github/workflows/
 * release.yml`), and the daemon's release check turns a release newer than
 * this checkout into `phase: "available"`. So "a PR landed on main" reaches
 * the user as this notice — deliberately not as "a PR was *opened*", which is
 * nothing an install can move to: source installs follow published releases,
 * never a branch tip.
 *
 * Reads `GET /updates`, which answers from memory. The network check runs on
 * the daemon's own four-hour timer, so polling this costs nothing and cannot
 * hit GitHub's unauthenticated rate limit from a tab left open.
 */

/** The slice of the daemon's `UpdateStatus` the notice reads. */
export interface UpdateSummary {
  phase: string;
  version?: string;
}

/** Often enough to notice a check that just finished, rare enough to ignore. */
export const UPDATE_POLL_MS = 5 * 60 * 1000;

/**
 * The sentence to show, or `null` when nothing needs the user.
 *
 * `dismissed` is per version: "later" silences this release, and the next
 * merge to `main` is a new reason to speak up.
 */
export function updateNotice(
  status: UpdateSummary | null | undefined,
  dismissed?: string,
): string | null {
  if (!status?.version || status.version === dismissed) return null;
  if (status.phase === "available")
    return `Update your Cuesheet: release ${status.version} has been published.`;
  if (status.phase === "ready")
    return `Cuesheet ${status.version} is downloaded and ready to install.`;
  return null;
}
