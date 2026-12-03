/**
 * The shared-memory editor's model: where the notes agents read come from,
 * how full the file is, and whether the draft differs from what is saved.
 *
 * Pure, so a test reaches it (vitest does not collect `.tsx`);
 * `SharedMemory.tsx` only draws the result. Named apart from `memory.ts`,
 * which is the Commons inbox's — a different store with different rules.
 */

/** The daemon's ceiling for `CUESHEET.md`, in UTF-8 bytes (`chat-memory.ts`). */
export const MEMORY_LIMIT = 32 * 1024;

/** What `GET /projects/:id/chat-memory` answers. */
export interface MemoryLoad {
  text: string;
  revision: string;
  imported?: { text: string; sources: string[] };
}

/**
 * What the next agent turn will actually be given.
 *
 * - `saved`: `CUESHEET.md` has content, and that is all agents read.
 * - `imported`: it is blank or missing, so agents read the project's own
 *   context files (`AGENTS.md`, `CLAUDE.md`…) live, every turn.
 * - `empty`: neither exists; the first turn is asked to write notes.
 *
 * Decided on `text.trim()`, as the daemon decides it. The editor used to test
 * `text` alone, so a whitespace-only file hid the imported context that
 * agents were in fact receiving and showed a blank box instead.
 */
export type MemoryOrigin =
  | { kind: "saved" }
  | { kind: "imported"; sources: string[]; text: string }
  | { kind: "empty" };

export function memoryOrigin(load: MemoryLoad): MemoryOrigin {
  if (load.text.trim()) return { kind: "saved" };
  if (load.imported && load.imported.sources.length > 0)
    return {
      kind: "imported",
      sources: load.imported.sources,
      text: load.imported.text,
    };
  return { kind: "empty" };
}

/**
 * Line endings as a textarea reports them. A browser normalises a textarea's
 * value to LF, so a `CUESHEET.md` saved with CRLF on Windows would otherwise
 * read as "edited" the moment it opened.
 */
export const normalizeEol = (text: string): string =>
  text.replace(/\r\n?/g, "\n");

/** The editor's starting text: saved notes only, never the imported files. */
export function editorText(load: MemoryLoad): string {
  return load.text.trim() ? normalizeEol(load.text) : "";
}

export function isDirty(draft: string, saved: string): boolean {
  return normalizeEol(draft) !== normalizeEol(saved);
}

export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

export interface Meter {
  bytes: number;
  /** 0..1, clamped, for the bar. */
  ratio: number;
  tone: "ok" | "warn" | "bad";
  over: boolean;
  /** `4.2 / 32 KiB`. */
  label: string;
}

/** Bytes, not characters: the daemon refuses on `Buffer.byteLength`. */
export function memoryMeter(text: string, limit = MEMORY_LIMIT): Meter {
  const bytes = utf8Bytes(text);
  const ratio = Math.min(1, bytes / limit);
  const kib = (n: number) =>
    (n / 1024).toFixed(n < 10 * 1024 && n % 1024 !== 0 ? 1 : 0);
  return {
    bytes,
    ratio,
    over: bytes > limit,
    tone: bytes > limit ? "bad" : ratio >= 0.85 ? "warn" : "ok",
    label: `${kib(bytes)} / ${kib(limit)} KiB`,
  };
}

export interface Heading {
  level: number;
  text: string;
  /** Offset of the heading line in the text, for jumping the caret to it. */
  offset: number;
}

/** `#`–`###` headings outside fenced code, for the outline. */
export function memoryOutline(text: string): Heading[] {
  const out: Heading[] = [];
  let offset = 0;
  let fenced = false;
  for (const line of text.split("\n")) {
    if (/^\s*```/.test(line)) fenced = !fenced;
    else if (!fenced) {
      const m = /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(line);
      if (m) out.push({ level: m[1]!.length, text: m[2]!, offset });
    }
    offset += line.length + 1;
  }
  return out;
}

export function memoryStats(text: string): { lines: number; words: number } {
  const trimmed = text.trim();
  return {
    lines: trimmed ? text.split("\n").length : 0,
    words: trimmed ? trimmed.split(/\s+/).length : 0,
  };
}

/**
 * What a refused save means.
 *
 * The daemon answers 409 for two different things: the file moved on since
 * this draft was opened (another window, or an agent's first-turn seed), or
 * another save is in flight this instant. Re-reading tells them apart — a
 * revision that moved is a real conflict to show side by side; one that did
 * not was the lock, and the same save will go through on retry.
 */
export function classifyConflict(
  base: string,
  latest: MemoryLoad,
): "changed" | "busy" {
  return latest.revision === base ? "busy" : "changed";
}
