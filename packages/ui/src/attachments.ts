/**
 * Which files the composer will take, decided here rather than in
 * `ChatDesk.tsx` — vitest does not collect `.tsx`, so a rule in the component
 * is a rule no test reaches. The limits mirror the daemon's (`uploads.ts`);
 * the daemon is the authority, this only saves a round trip to hear "no".
 */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_FILES = 8;

export interface Picked {
  /** Stable React key; a file's name is not unique. */
  key: string;
  file: File;
  /** Set once uploaded, so a retry after a failed send does not upload twice. */
  id?: string;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export const isImage = (type: string) => type.startsWith("image/");

/**
 * Split what was just chosen into what fits and why the rest does not.
 * Reported rather than dropped silently: a file that quietly never attaches is
 * worse than a refusal, because the agent then answers without it.
 */
export function admit(
  held: readonly { file: { name: string } }[],
  incoming: readonly { name: string; size: number }[],
): { accepted: number[]; problems: string[] } {
  const accepted: number[] = [];
  const problems: string[] = [];
  incoming.forEach((f, i) => {
    if (held.length + accepted.length >= MAX_FILES)
      problems.push(
        `${f.name}: at most ${String(MAX_FILES)} files per message.`,
      );
    else if (f.size === 0) problems.push(`${f.name}: the file is empty.`);
    else if (f.size > MAX_FILE_BYTES)
      problems.push(
        `${f.name}: ${formatSize(f.size)} is over the ${formatSize(MAX_FILE_BYTES)} limit.`,
      );
    else accepted.push(i);
  });
  return { accepted, problems };
}
