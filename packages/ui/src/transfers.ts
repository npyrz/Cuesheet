/**
 * Words for transfer records. Kept apart from the components so the wording
 * of a receipt is tested without rendering anything.
 */
import type {
  TransferJobProgress,
  TransferRecord,
  TransferSkip,
} from "@cuesheet/core";
import { formatSize } from "./attachments.js";

const REASONS: Record<TransferSkip["reason"], string> = {
  settling: "still settling",
  locked: "still open",
  changed: "changed while read",
  temporary: "temporary",
  link: "links",
  name: "unportable names",
};

/** "2 still settling, 1 temporary" — what was left for a later transfer. */
export function describeSkips(skipped: readonly TransferSkip[]): string {
  const counts = new Map<TransferSkip["reason"], number>();
  for (const s of skipped)
    counts.set(s.reason, (counts.get(s.reason) ?? 0) + 1);
  return [...counts].map(([reason, n]) => `${n} ${REASONS[reason]}`).join(", ");
}

export function transferHeadline(r: TransferRecord): string {
  const total = r.manifest.files.length;
  const bytes = r.manifest.files.reduce((n, f) => n + f.size, 0);
  const what = `${r.manifest.name} → ${r.destination.name}`;
  switch (r.status) {
    case "sending":
      return `${what}: sending ${r.progress.files}/${total} files (${formatSize(r.progress.bytes)} of ${formatSize(bytes)})`;
    case "verified": {
      const k = r.receipt!;
      const already = k.alreadyPresent
        ? `, ${k.alreadyPresent} already there`
        : "";
      return `${what}: ${k.files} files verified (${formatSize(k.bytes)}; ${k.placed} copied${already})`;
    }
    case "failed":
      return `${what}: failed after ${r.attempts} attempt${r.attempts === 1 ? "" : "s"}`;
    case "interrupted":
      return `${what}: interrupted, resuming`;
    case "queued":
      return `${what}: waiting for the destination`;
  }
}

export const jobFinished = (status: TransferJobProgress["status"]) =>
  status === "succeeded" || status === "failed" || status === "interrupted";

export function jobLine(job: TransferJobProgress): string {
  switch (job.status) {
    case "waiting":
      return `${job.name}: starts once the batch is verified`;
    case "queued":
      return `${job.name}: queued on the destination's availability`;
    case "running":
      return `${job.name}: running`;
    case "succeeded":
      return `${job.name}: succeeded`;
    case "failed":
      return job.exitCode !== undefined && job.exitCode !== null
        ? `${job.name}: failed with exit code ${job.exitCode}`
        : `${job.name}: failed`;
    case "interrupted":
      return `${job.name}: interrupted on the destination and not run again`;
  }
}
