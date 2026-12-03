import {
  open,
  lstat,
  readFile,
  writeFile,
  rename,
  unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { ChatError } from "./chat.js";

const limit = 32 * 1024;
const editing = new Set<string>();
export async function readChatMemory(root: string) {
  const file = join(root, "CUESHEET.md");
  let text = "";
  try {
    const st = await lstat(file);
    if (!st.isFile())
      throw new ChatError(409, "CUESHEET.md must be a regular file.");
    if (st.size > limit)
      throw new ChatError(413, "CUESHEET.md exceeds 32 KiB.");
    const fd = await open(file, "r");
    try {
      const bytes = Buffer.alloc(limit + 1);
      const { bytesRead } = await fd.read(bytes, 0, bytes.length, 0);
      if (bytesRead > limit)
        throw new ChatError(413, "CUESHEET.md exceeds 32 KiB.");
      text = bytes.toString("utf8", 0, bytesRead);
    } finally {
      await fd.close();
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  return { text, revision: createHash("sha256").update(text).digest("hex") };
}
export async function saveChatMemory(
  root: string,
  text: string,
  revision: string,
) {
  if (Buffer.byteLength(text) > limit)
    throw new ChatError(413, "Project memory is limited to 32 KiB.");
  if (editing.has(root))
    throw new ChatError(409, "Another window is saving this memory.");
  editing.add(root);
  const temp = join(root, ".cuesheet-memory-" + randomUUID() + ".tmp");
  try {
    if ((await readChatMemory(root)).revision !== revision)
      throw new ChatError(
        409,
        "Project memory has changed. Reopen it before saving.",
      );
    await writeFile(temp, text, { flag: "wx" });
    await rename(temp, join(root, "CUESHEET.md"));
    return await readChatMemory(root);
  } finally {
    editing.delete(root);
    await unlink(temp).catch(() => undefined);
  }
}

/**
 * Context a project already carries for other agents, in the order it is
 * trusted. A project moved into Cuesheet from Claude Code or Codex has its
 * conventions in `CLAUDE.md` / `AGENTS.md`; reading those means the first
 * turn starts informed instead of from nothing. `CLAUDE.local.md` is left
 * out on purpose: it is personal and usually gitignored.
 */
export const CONTEXT_FILES = [
  "AGENTS.md",
  "CLAUDE.md",
  ".claude/CLAUDE.md",
  "GEMINI.md",
  ".github/copilot-instructions.md",
  ".cursorrules",
] as const;
const PER_FILE = 12 * 1024;
const TOTAL = 16 * 1024;

export interface ProjectContext {
  text: string;
  /** Where `text` came from: `CUESHEET.md`, the imported files, or nothing. */
  sources: string[];
  /** No memory and no context file: the first turn should build the notes. */
  fresh: boolean;
}

async function readSmall(root: string, rel: string): Promise<string | null> {
  try {
    const st = await lstat(join(root, rel));
    if (!st.isFile()) return null;
    const text = await readFile(join(root, rel), "utf8");
    return text.trim() ? text.slice(0, PER_FILE) : null;
  } catch {
    return null;
  }
}

/**
 * What agents should know about this project before a turn.
 *
 * `CUESHEET.md` when it has anything in it; otherwise the agent context files
 * above, labelled by source; otherwise the README, which at least names the
 * project. Read every turn rather than copied once, so an edit to `AGENTS.md`
 * reaches the next turn — nothing is written to the user's repository here.
 */
export async function projectContext(root: string): Promise<ProjectContext> {
  const memory = await readChatMemory(root).catch(() => ({ text: "" }));
  if (memory.text.trim())
    return { text: memory.text, sources: ["CUESHEET.md"], fresh: false };
  const parts: string[] = [];
  const sources: string[] = [];
  let left = TOTAL;
  for (const rel of CONTEXT_FILES) {
    if (left <= 0) break;
    const text = await readSmall(root, rel);
    if (!text) continue;
    const shown = text.slice(0, left);
    left -= shown.length;
    parts.push(`## From ${rel}\n${shown}`);
    sources.push(rel);
  }
  if (!sources.length) {
    const readme = await readSmall(root, "README.md");
    if (readme) {
      parts.push(`## From README.md\n${readme.slice(0, 6000)}`);
      sources.push("README.md");
    }
  }
  return {
    text: parts.join("\n\n"),
    sources,
    // A README alone does not describe how to work in the project, so the
    // first turn still builds notes; it just starts from the README.
    fresh: !sources.some((s) => s !== "README.md"),
  };
}

/** The `## Project notes` section a first-turn lead was asked to end with. */
export function extractNotes(report: string): string | null {
  const m = /^#{1,3}\s*Project notes\s*$/im.exec(report);
  if (!m) return null;
  const rest = report.slice(m.index + m[0].length);
  const end = /^#{1,2}\s+\S/m.exec(rest);
  const body = (end ? rest.slice(0, end.index) : rest).trim();
  return body.length >= 40 ? body.slice(0, 16 * 1024) : null;
}

/**
 * Writes first notes only when `CUESHEET.md` has nothing in it yet.
 *
 * "Nothing" includes an existing file that is empty or whitespace — the
 * editor can save one, and `projectContext` already treats it as no memory,
 * so every turn asked for first notes. This used to create the file with
 * `wx`, which threw those notes away on `EEXIST` every single time. It now
 * goes through `saveChatMemory` against the revision it just read, so a
 * human save that lands in between wins and the seed is dropped instead.
 */
export async function seedChatMemory(root: string, notes: string) {
  const text =
    "# Project notes\n\n" +
    "<!-- Written by Cuesheet from the first agent turn. Edit freely. -->\n\n" +
    notes.trim() +
    "\n";
  // Unreadable (a directory, over the limit): not ours to replace.
  const current = await readChatMemory(root).catch(() => null);
  if (!current || current.text.trim()) return;
  await saveChatMemory(root, text, current.revision).catch((e: unknown) => {
    if (!(e instanceof ChatError && e.status === 409)) throw e;
  });
}
