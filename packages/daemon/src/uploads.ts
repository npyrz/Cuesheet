/**
 * Files and images attached to a chat turn.
 *
 * The only channel every harness shares is a file on disk plus a path in the
 * brief — the CLIs get their brief on stdin and read files with their own
 * tools. So an upload is written under the project and *referenced*, never
 * inlined: inlining would push a binary through `max_brief_bytes`, the chat
 * title and the replayed conversation.
 *
 * Stored **inside the project root** (`.cuesheet/uploads/<id>/<name>`), not
 * under `~/.cuesheet`: a headless Claude Code run is confined to its working
 * directory and has nowhere to answer a "may I read outside it?" prompt, so a
 * file outside the workspace would simply not be readable. The directory
 * carries its own `.gitignore`, so an attachment never shows up as an untracked
 * change in the Git view and nothing of the user's own `.gitignore` is touched.
 */
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import nodePath from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ChatAttachment } from "@cuesheet/core";
import { ChatError } from "./chat.js";
import type { ProjectRuntime } from "./projects.js";

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_ATTACHMENTS = 8;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Reserved on Windows even with an extension: `con.txt` opens the console.
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

const TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  json: "application/json",
  md: "text/markdown",
  csv: "text/csv",
  txt: "text/plain",
  log: "text/plain",
  zip: "application/zip",
};

export function uploadsRoot(projectRoot: string): string {
  return nodePath.join(projectRoot, ".cuesheet", "uploads");
}

/**
 * A filename that is safe on every platform this daemon runs on.
 *
 * Both separators are split on regardless of host, because the name comes from
 * a browser that may be on a different OS than the daemon. The extension
 * survives truncation — a `.png` with its tail cut off is no longer an image.
 */
export function safeFileName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? "";
  // Per character rather than a regex over `\u0000-\u001f`, which is a lint
  // error by itself and says less than a comparison against 32.
  let name = [...base]
    .map((c) => (c.charCodeAt(0) < 32 || '<>:"|?*'.includes(c) ? "_" : c))
    .join("")
    .trim();
  name = name.replace(/^\.+/, "").replace(/[. ]+$/, "");
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot).slice(0, 16) : "";
  let out = stem.slice(0, 100) + ext;
  if (RESERVED.test(stem)) out = "_" + out;
  return out === "" ? "file" : out;
}

export function guessType(name: string): string {
  const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  return TYPES[ext] ?? "application/octet-stream";
}

export async function storeUpload(
  projectRoot: string,
  rawName: string,
  data: Buffer,
): Promise<ChatAttachment> {
  if (data.length === 0) throw new ChatError(400, "That file is empty.");
  if (data.length > MAX_UPLOAD_BYTES)
    throw new ChatError(
      413,
      `Files are limited to ${String(MAX_UPLOAD_BYTES / 1024 / 1024)} MB.`,
    );
  const name = safeFileName(rawName);
  const id = randomUUID();
  const root = uploadsRoot(projectRoot);
  const dir = nodePath.join(root, id);
  await mkdir(dir, { recursive: true });
  // `wx`: written once. A second upload must not rewrite a file the user may
  // have edited, and EEXIST here just means an earlier upload got there first.
  await writeFile(nodePath.join(root, ".gitignore"), "*\n", {
    flag: "wx",
  }).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "EEXIST") throw e;
  });
  const path = nodePath.join(dir, name);
  try {
    await writeFile(path, data);
  } catch (e) {
    await rm(dir, { recursive: true, force: true });
    throw e;
  }
  return { id, name, size: data.length, type: guessType(name), path };
}

/**
 * Turn client-supplied ids back into files — and nothing else.
 *
 * The client never sends a path. An id must be a UUID (so it cannot contain a
 * separator) and must name a directory this daemon wrote, which holds exactly
 * one file.
 */
export async function resolveAttachments(
  projectRoot: string,
  ids: readonly string[],
): Promise<ChatAttachment[]> {
  const out: ChatAttachment[] = [];
  for (const id of new Set(ids)) {
    const dir = nodePath.join(uploadsRoot(projectRoot), id);
    const names = UUID.test(id)
      ? await readdir(dir).catch(() => [] as string[])
      : [];
    const name = names[0];
    if (name === undefined)
      throw new ChatError(
        400,
        "An attached file is no longer available. Attach it again.",
      );
    const path = nodePath.join(dir, name);
    out.push({
      id,
      name,
      size: (await stat(path)).size,
      type: guessType(name),
      path,
    });
  }
  return out;
}

export function registerUploadRoutes(
  app: FastifyInstance,
  runtimeFor: (
    req: FastifyRequest,
    reply: FastifyReply,
  ) => Promise<ProjectRuntime | null>,
): void {
  // Encapsulated, so the raw-bytes parser and the large body limit apply to
  // this one route and not to every JSON endpoint on the daemon. Raw bytes
  // rather than base64-in-JSON (a third larger, and over Fastify's 1 MB default
  // anyway) or multipart (no dependency for it, and a file at a time is enough).
  void app.register(async (scope) => {
    scope.addContentTypeParser(
      "application/octet-stream",
      { parseAs: "buffer", bodyLimit: MAX_UPLOAD_BYTES },
      (_req, body, done) => done(null, body),
    );
    scope.post(
      "/projects/:id/uploads",
      { bodyLimit: MAX_UPLOAD_BYTES },
      async (req, reply) => {
        const rt = await runtimeFor(req, reply);
        if (!rt) return reply;
        const { name } = req.query as { name?: unknown };
        if (
          typeof name !== "string" ||
          !name.trim() ||
          !Buffer.isBuffer(req.body)
        )
          return reply.code(400).send({
            error:
              "Send the file's bytes as application/octet-stream with ?name=.",
          });
        try {
          const { path: _path, ...file } = await storeUpload(
            rt.project.root,
            name,
            req.body,
          );
          return reply.code(201).send(file);
        } catch (e) {
          if (e instanceof ChatError)
            return reply.code(e.status).send({ error: e.message });
          throw e;
        }
      },
    );
  });
}
