import { mkdtemp, realpath, rm, writeFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run } from "@cuesheet/harness";
import type { ProjectRuntime } from "./projects.js";
import {
  cleanSummary,
  echoesRules,
  githubWeb,
  parseBranches,
  parseLog,
  parseStatus,
  pickCommitModel,
  registerGitRoutes,
  type GitStatus,
} from "./git-routes.js";

describe("git parsing", () => {
  it("reads porcelain v2: branch, ahead/behind, kinds, spaces and renames", () => {
    const raw = [
      "# branch.oid abc123",
      "# branch.head beta",
      "# branch.upstream origin/beta",
      "# branch.ab +2 -1",
      "1 .M N... 100644 100644 100644 aaa bbb src/a file.ts",
      "1 A. N... 000000 100644 100644 000 ccc added.ts",
      "2 R. N... 100644 100644 100644 ddd eee R100 new.ts",
      "old.ts",
      "u UU N... 100644 100644 100644 100644 f1 f2 f3 clash.ts",
      "? notes.md",
      "",
    ].join("\0");
    const s = parseStatus(raw);
    expect([s.branch, s.upstream, s.ahead, s.behind]).toEqual([
      "beta",
      "origin/beta",
      2,
      1,
    ]);
    expect(s.files).toEqual([
      { path: "src/a file.ts", kind: "modified", staged: false },
      { path: "added.ts", kind: "added", staged: true },
      { path: "new.ts", from: "old.ts", kind: "renamed", staged: true },
      { path: "clash.ts", kind: "conflicted", staged: true },
      { path: "notes.md", kind: "untracked", staged: false },
    ]);
  });

  it("treats an unborn branch and a detached head honestly", () => {
    expect(
      parseStatus("# branch.oid (initial)\0# branch.head main\0").head,
    ).toBe(null);
    expect(
      parseStatus("# branch.oid abc\0# branch.head (detached)\0").branch,
    ).toBe(null);
  });

  it("parses log records and branch refs, skipping remote HEAD", () => {
    const log = parseLog(
      [
        "a1",
        "a",
        "Ann",
        "2026-11-30T10:00:00Z",
        "Fix it",
        "HEAD -> beta, origin/beta",
      ].join("\x1f") + "\x1e\n",
    );
    expect(log[0]).toMatchObject({
      subject: "Fix it",
      refs: ["HEAD -> beta", "origin/beta"],
    });
    const branches = parseBranches(
      [
        ["refs/heads/beta", "beta", "origin/beta", "a1", "d", "*"].join("\x1f"),
        ["refs/remotes/origin/HEAD", "origin", "", "a1", "d", " "].join("\x1f"),
        ["refs/remotes/origin/main", "origin/main", "", "b2", "d", " "].join(
          "\x1f",
        ),
      ].join("\n"),
    );
    expect(branches.map((b) => [b.name, b.remote, b.current])).toEqual([
      ["beta", false, true],
      ["origin/main", true, false],
    ]);
  });

  it("recognises GitHub remotes and nothing else", () => {
    expect(githubWeb("git@github.com:acme/app.git")).toBe(
      "https://github.com/acme/app",
    );
    expect(githubWeb("https://github.com/acme/app")).toBe(
      "https://github.com/acme/app",
    );
    expect(githubWeb("https://gitlab.com/acme/app.git")).toBe(null);
  });

  it("picks a coder model that fits, else the largest that fits", () => {
    const bytes = {
      "qwen3:1.7b": 1.3e9,
      "qwen2.5-coder:7b": 4.7e9,
      "llama3:70b": 40e9,
    };
    expect(pickCommitModel(Object.keys(bytes), bytes)).toBe("qwen2.5-coder:7b");
    expect(pickCommitModel(["qwen3:1.7b", "llama3:70b"], bytes)).toBe(
      "qwen3:1.7b",
    );
    expect(pickCommitModel([], {})).toBe(null);
  });

  it("rejects a summary that repeats the instructions", () => {
    expect(echoesRules("imperative mood, at most 72 characters")).toBe(true);
    expect(echoesRules("Add notes file and extend README")).toBe(false);
  });

  it("cleans a model's summary line", () => {
    expect(cleanSummary('"Commit message: Add git view"\nmore')).toBe(
      "Add git view",
    );
  });
});

// Real git processes: several per case, so a loaded Windows runner needs more
// than the default 5 s.
describe("git routes against a real repository", { timeout: 30_000 }, () => {
  let app: FastifyInstance;
  let repo: string;
  let origin: string;
  let scratch: string;
  const g = (...args: string[]) => run("git", args, { cwd: repo });

  beforeAll(async () => {
    scratch = await realpath(
      await mkdtemp(nodePath.join(tmpdir(), "cuesheet-git-")),
    );
    origin = nodePath.join(scratch, "origin.git");
    repo = nodePath.join(scratch, "work");
    await run("git", ["init", "--bare", "-b", "main", origin]);
    await run("git", ["init", "-b", "main", repo]);
    await g("config", "user.email", "test@example.com");
    await g("config", "user.name", "Test");
    await g("config", "commit.gpgsign", "false");
    await g("remote", "add", "origin", origin);
    await writeFile(nodePath.join(repo, "a.txt"), "one\n");
    await g("add", "a.txt");
    await g("commit", "-m", "First");
    app = Fastify();
    const runtime = {
      project: { id: "p", root: repo },
    } as unknown as ProjectRuntime;
    registerGitRoutes(
      app,
      async () => runtime,
      async () =>
        ({ harness: "ollama", installed: false, authed: false }) as never,
      async () => undefined,
    );
    await app.ready();
  }, 60_000);
  afterAll(async () => {
    await app?.close();
    // Windows can hold a just-exited git's handle on the directory briefly.
    await rm(scratch, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    });
  });

  const get = async <T>(url: string) => {
    const res = await app.inject({
      method: "GET",
      url: "/projects/p/git" + url,
    });
    return { code: res.statusCode, body: res.json() as T };
  };
  const post = async <T>(url: string, payload: object = {}) => {
    const res = await app.inject({
      method: "POST",
      url: "/projects/p/git" + url,
      payload,
    });
    return { code: res.statusCode, body: res.json() as T };
  };

  it("commits only the selected files, including odd names, and leaves the rest", async () => {
    await writeFile(nodePath.join(repo, "a.txt"), "two\n");
    await writeFile(nodePath.join(repo, "[x].md"), "star\n");
    await writeFile(nodePath.join(repo, "keep.txt"), "later\n");
    const status = await get<GitStatus>("/status");
    expect(status.body.files.map((f) => f.path).sort()).toEqual([
      "[x].md",
      "a.txt",
      "keep.txt",
    ]);

    const diff = await get<{ diff: string }>(
      "/diff?path=" + encodeURIComponent("a.txt"),
    );
    expect(diff.body.diff).toContain("+two");

    const done = await post<GitStatus>("/commit", {
      summary: "Update a and star",
      description: "- body",
      paths: ["a.txt", "[x].md"],
    });
    expect(done.code).toBe(200);
    expect(done.body.files.map((f) => f.path)).toEqual(["keep.txt"]);
    const log = await get<{ subject: string }[]>("/log");
    expect(log.body.map((c) => c.subject)).toEqual([
      "Update a and star",
      "First",
    ]);
  });

  it("refuses paths git did not report", async () => {
    const res = await post("/commit", {
      summary: "x",
      paths: ["../outside.txt"],
    });
    expect(res.code).toBe(409);
  });

  it("publishes a branch, then reports ahead and behind", async () => {
    const pushed = await post<GitStatus>("/push");
    expect(pushed.code).toBe(200);
    expect(pushed.body.upstream).toBe("origin/main");
    expect(pushed.body.ahead).toBe(0);

    await post("/switch", { branch: "feature/x", create: true });
    const branches =
      await get<{ name: string; current: boolean }[]>("/branches");
    expect(branches.body.find((b) => b.current)?.name).toBe("feature/x");
    expect((await post("/switch", { branch: "-bad", create: true })).code).toBe(
      400,
    );
    await post("/switch", { branch: "main" });

    await unlink(nodePath.join(repo, "keep.txt"));
    const fetched = await post<GitStatus>("/fetch");
    expect(fetched.body.fetchedAt).not.toBe(null);
  });

  it("explains, rather than fails, when no local model can write a message", async () => {
    await writeFile(nodePath.join(repo, "a.txt"), "three\n");
    const res = await post<{ error: string }>("/message", { paths: ["a.txt"] });
    expect(res.code).toBe(409);
    expect(res.body.error).toContain("Ollama");
  });
});
