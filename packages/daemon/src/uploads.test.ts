import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ProjectRuntime } from "./projects.js";
import {
  guessType,
  registerUploadRoutes,
  resolveAttachments,
  safeFileName,
  uploadsRoot,
} from "./uploads.js";

describe("safeFileName", () => {
  it("drops directories from either platform and keeps the name", () => {
    expect(safeFileName("..\\..\\secret\\shot.png")).toBe("shot.png");
    expect(safeFileName("/etc/passwd")).toBe("passwd");
    expect(safeFileName("my report (final).pdf")).toBe("my report (final).pdf");
  });

  it("removes characters Windows refuses and trailing dots", () => {
    expect(safeFileName('a<b>c:"d|e?f*.txt')).toBe("a_b_c__d_e_f_.txt");
    expect(safeFileName("note. . ")).toBe("note");
  });

  it("neutralises reserved device names, extension or not", () => {
    expect(safeFileName("con.txt")).toBe("_con.txt");
    expect(safeFileName("NUL")).toBe("_NUL");
    expect(safeFileName("COM1.log")).toBe("_COM1.log");
    expect(safeFileName("console.txt")).toBe("console.txt");
  });

  it("falls back when nothing is left, and keeps the extension when cutting", () => {
    expect(safeFileName("...")).toBe("file");
    expect(safeFileName("")).toBe("file");
    const long = safeFileName("x".repeat(500) + ".png");
    expect(long.endsWith(".png")).toBe(true);
    expect(long.length).toBeLessThan(120);
  });

  it("guesses a type from the extension", () => {
    expect(guessType("a.PNG")).toBe("image/png");
    expect(guessType("noext")).toBe("application/octet-stream");
  });
});

describe("upload routes", () => {
  let app: FastifyInstance;
  let root: string;
  beforeAll(async () => {
    const scratch = await mkdtemp(nodePath.join(tmpdir(), "cuesheet-up-"));
    root = await realpath(scratch);
    app = Fastify();
    const runtime = { project: { id: "p", root } } as unknown as ProjectRuntime;
    registerUploadRoutes(app, async () => runtime);
    await app.ready();
  });
  afterAll(async () => {
    await app?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  const post = (name: string | undefined, body: Buffer | string) =>
    app.inject({
      method: "POST",
      url:
        "/projects/p/uploads" +
        (name === undefined ? "" : "?name=" + encodeURIComponent(name)),
      headers: { "content-type": "application/octet-stream" },
      payload: body,
    });

  it("stores the bytes in the project, git-ignored, and reveals no path", async () => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]);
    const res = await post("..\\shot.png", bytes);
    expect(res.statusCode).toBe(201);
    const body = res.json<Record<string, unknown>>();
    expect(body).toMatchObject({
      name: "shot.png",
      size: 8,
      type: "image/png",
    });
    expect(body).not.toHaveProperty("path");

    const uploads = uploadsRoot(root);
    const dir = nodePath.join(uploads, String(body["id"]));
    expect(await readFile(nodePath.join(dir, "shot.png"))).toEqual(bytes);
    // The folder ignores itself, so an attachment is never an untracked change.
    expect(await readFile(nodePath.join(uploads, ".gitignore"), "utf8")).toBe(
      "*\n",
    );
  });

  it("refuses an empty file and a request with no name", async () => {
    expect((await post("a.txt", Buffer.alloc(0))).statusCode).toBe(400);
    expect((await post(undefined, "hello")).statusCode).toBe(400);
  });

  it("resolves only ids it wrote, and rejects anything shaped like a path", async () => {
    const up = (await post("notes.txt", "hello")).json<{ id: string }>();
    const [file] = await resolveAttachments(root, [up.id]);
    expect(file).toMatchObject({
      id: up.id,
      name: "notes.txt",
      size: 5,
      type: "text/plain",
    });
    expect(file?.path).toBe(
      nodePath.join(uploadsRoot(root), up.id, "notes.txt"),
    );

    for (const bad of ["..", "../..", up.id + "/../..", "nope", "C:\\Windows"])
      await expect(resolveAttachments(root, [bad])).rejects.toThrow(
        /no longer available/,
      );
  });
});
