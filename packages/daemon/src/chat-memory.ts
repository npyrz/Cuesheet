import { open, lstat, writeFile, rename, unlink } from "node:fs/promises";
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
