/**
 * Source control for a project: what GitHub Desktop shows, as daemon routes.
 *
 * Routes rather than an Electron-side `simple-git` because the daemon is the
 * product: the Desk, the CLI and anything later get the same git view through
 * the same HTTP calls, and nothing here is "desktop only".
 *
 * Deliberately absent: force push, reset, rebase, stash drop, branch delete.
 * Every write here is one a user can undo with ordinary git, and the routes
 * that write refuse on bad input rather than guessing. Paths a write touches
 * must be ones `git status` reported — never a string from the request on its
 * own — and git runs with `--literal-pathspecs`, so a file called `*` or
 * `:(top)` is a file, not a pattern.
 */
import {
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type {
  GitBranch as Branch,
  GitCommit as Commit,
  GitFileKind as FileKind,
  GitStatus,
  Station,
} from "@cuesheet/core";

export type { GitStatus };
import {
  fitLocal,
  LOCAL_BRIEF_CHARS,
  LOCAL_CTX,
  resolveHost,
  run,
  which,
} from "@cuesheet/harness";
import type { ProjectRuntime } from "./projects.js";
import type { HarnessProber } from "./stations.js";

// ── Parsing (pure, tested) ──────────────────────────────────────────────────

function kindOf(xy: string): FileKind {
  if (xy.includes("U") || xy === "AA" || xy === "DD") return "conflicted";
  if (xy.includes("R") || xy.includes("C")) return "renamed";
  if (xy.includes("A")) return "added";
  if (xy.includes("D")) return "deleted";
  return "modified";
}

/** `git status --porcelain=v2 --branch -z --untracked-files=all`. */
export function parseStatus(
  raw: string,
): Omit<GitStatus, "remote" | "web" | "fetchedAt"> {
  const out: Omit<GitStatus, "remote" | "web" | "fetchedAt"> = {
    repo: true,
    branch: null,
    head: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    files: [],
  };
  const entries = raw.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (!e) continue;
    if (e.startsWith("# branch.oid ")) {
      const oid = e.slice(13);
      out.head = oid === "(initial)" ? null : oid;
    } else if (e.startsWith("# branch.head ")) {
      const head = e.slice(14);
      out.branch = head === "(detached)" ? null : head;
    } else if (e.startsWith("# branch.upstream ")) out.upstream = e.slice(18);
    else if (e.startsWith("# branch.ab ")) {
      const m = /\+(\d+) -(\d+)/.exec(e);
      out.ahead = Number(m?.[1] ?? 0);
      out.behind = Number(m?.[2] ?? 0);
    } else if (e.startsWith("? ")) {
      out.files.push({ path: e.slice(2), kind: "untracked", staged: false });
    } else if (e.startsWith("1 ") || e.startsWith("u ")) {
      // Path is everything after the fixed fields, so a path with spaces
      // survives: 8 fields for "1", 10 for "u".
      const fields = e.startsWith("1 ") ? 8 : 10;
      const parts = e.split(" ");
      const xy = parts[1]!;
      out.files.push({
        path: parts.slice(fields).join(" "),
        kind: e.startsWith("u ") ? "conflicted" : kindOf(xy),
        staged: xy[0] !== ".",
      });
    } else if (e.startsWith("2 ")) {
      const parts = e.split(" ");
      const xy = parts[1]!;
      // With -z the original path is the next NUL-separated entry.
      const from = entries[++i];
      out.files.push({
        path: parts.slice(9).join(" "),
        ...(from && { from }),
        kind: "renamed",
        staged: xy[0] !== ".",
      });
    }
  }
  return out;
}

const US = "\x1f";
const RS = "\x1e";
export const LOG_FORMAT = ["%H", "%h", "%an", "%aI", "%s", "%D"].join("%x1f");

export function parseLog(raw: string): Commit[] {
  return raw
    .split(RS)
    .map((r) => r.replace(/^\s+/, ""))
    .filter(Boolean)
    .map((r) => {
      const [sha, short, author, date, subject, refs] = r.split(US);
      return {
        sha: sha ?? "",
        short: short ?? "",
        author: author ?? "",
        date: date ?? "",
        subject: subject ?? "",
        refs: (refs ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      };
    });
}

export const BRANCH_FORMAT = [
  "%(refname)",
  "%(refname:short)",
  "%(upstream:short)",
  "%(objectname:short)",
  "%(committerdate:iso-strict)",
  "%(HEAD)",
].join("%1f");

export function parseBranches(raw: string): Branch[] {
  return raw
    .split("\n")
    .map((l) => l.replace(/\r$/, ""))
    .filter(Boolean)
    .map((l) => l.split(US))
    .filter(([ref]) => ref && !ref.endsWith("/HEAD"))
    .map(([ref, name, upstream, sha, date, head]) => ({
      name: name ?? "",
      remote: (ref ?? "").startsWith("refs/remotes/"),
      upstream: upstream || null,
      sha: sha ?? "",
      date: date ?? "",
      current: head === "*",
    }));
}

/** `https://github.com/owner/repo` for an SSH or HTTPS GitHub remote. */
export function githubWeb(url: string | null): string | null {
  if (!url) return null;
  const m =
    /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(
      url.trim(),
    );
  return m ? `https://github.com/${m[1]}/${m[2]}` : null;
}

/** The first line a commit summary should be; drops quotes and prefixes. */
export function cleanSummary(text: string): string {
  return text
    .split("\n")[0]!
    .replace(/^["'`\s]+|["'`\s]+$/g, "")
    .replace(/^(?:commit message|summary)\s*:\s*/i, "")
    .slice(0, 72)
    .trim();
}

/** A small model sometimes returns the instructions instead of following them. */
export function echoesRules(summary: string): boolean {
  return /imperative|72 characters|commit message|\.\.\./i.test(summary);
}

// ── Running git ─────────────────────────────────────────────────────────────

const LOCAL_TIMEOUT = 30_000;
const NETWORK_TIMEOUT = 180_000;
/** A diff larger than this is cut; the viewer is for reading, not archiving. */
const DIFF_LIMIT = 400_000;

export class GitError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function git(
  cwd: string,
  args: string[],
  options: { stdin?: string; timeoutMs?: number; allow?: number[] } = {},
): Promise<string> {
  const result = await run("git", ["--literal-pathspecs", ...args], {
    cwd,
    timeoutMs: options.timeoutMs ?? LOCAL_TIMEOUT,
    ...(options.stdin !== undefined && { stdin: options.stdin }),
    // Never block on a terminal prompt nobody can see. A credential manager
    // with its own window (Git Credential Manager on Windows) still works.
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  });
  if (result.killed) throw new GitError(504, `git ${args[0]} timed out.`);
  if (result.code !== 0 && !(options.allow ?? []).includes(result.code ?? -1))
    throw new GitError(
      409,
      (result.stderr || result.stdout).trim().slice(0, 1200) ||
        `git ${args[0]} failed.`,
    );
  return result.stdout;
}

async function readStatus(cwd: string): Promise<GitStatus> {
  const inside = await run("git", ["rev-parse", "--git-dir"], {
    cwd,
    timeoutMs: LOCAL_TIMEOUT,
  }).catch(() => null);
  if (!inside || inside.code !== 0)
    throw new GitError(404, "This project folder is not a git repository.");
  const gitDir = nodePath.resolve(cwd, inside.stdout.trim());
  const [raw, remote, fetched] = await Promise.all([
    git(cwd, [
      "status",
      "--porcelain=v2",
      "--branch",
      "-z",
      "--untracked-files=all",
    ]),
    git(cwd, ["remote", "get-url", "origin"], { allow: [2, 128] }).then(
      (s) => s.trim() || null,
    ),
    stat(nodePath.join(gitDir, "FETCH_HEAD")).then(
      (s) => s.mtime.toISOString(),
      () => null,
    ),
  ]);
  return {
    ...parseStatus(raw),
    remote,
    web: githubWeb(remote),
    fetchedAt: fetched,
  };
}

/** The request's paths, kept only if `git status` reported them. */
function changedPaths(status: GitStatus, wanted: unknown): string[] {
  if (!Array.isArray(wanted) || !wanted.length)
    throw new GitError(400, "Choose at least one changed file.");
  const known = new Set(
    status.files.flatMap((f) => (f.from ? [f.path, f.from] : [f.path])),
  );
  const paths = wanted.filter(
    (p): p is string => typeof p === "string" && known.has(p),
  );
  if (paths.length !== wanted.length)
    throw new GitError(
      409,
      "Some selected files are no longer changed. Refresh and try again.",
    );
  // A rename is committed as both sides, or the old path stays behind.
  for (const f of status.files)
    if (f.from && paths.includes(f.path) && !paths.includes(f.from))
      paths.push(f.from);
  return paths;
}

async function validBranch(cwd: string, name: unknown): Promise<string> {
  if (typeof name !== "string" || !name.trim() || name.startsWith("-"))
    throw new GitError(400, "Enter a branch name.");
  const out = await run("git", ["check-ref-format", "--branch", name], {
    cwd,
    timeoutMs: LOCAL_TIMEOUT,
  });
  if (out.code !== 0)
    throw new GitError(400, `"${name}" is not a valid branch name.`);
  return out.stdout.trim();
}

async function untrackedPreview(cwd: string, path: string, limit: number) {
  const full = nodePath.join(cwd, path);
  const buf = await readFile(full).catch(() => null);
  if (!buf) return "";
  if (buf.subarray(0, 8000).includes(0)) return `+ (binary file ${path})\n`;
  const text = buf.toString("utf8", 0, Math.min(buf.length, limit));
  return (
    `diff --git a/${path} b/${path}\nnew file\n--- /dev/null\n+++ b/${path}\n` +
    text
      .split("\n")
      .map((l) => "+" + l)
      .join("\n") +
    (buf.length > limit ? "\n+… (truncated)" : "") +
    "\n"
  );
}

/** The diff of the given changed files against HEAD, untracked included. */
async function changesDiff(
  cwd: string,
  status: GitStatus,
  paths: string[],
  limit: number,
): Promise<string> {
  const untracked = new Set(
    status.files.filter((f) => f.kind === "untracked").map((f) => f.path),
  );
  const tracked = paths.filter((p) => !untracked.has(p));
  let diff = "";
  if (tracked.length) {
    // An unborn branch has no HEAD; the index is the only base there is.
    const base = status.head ? ["HEAD"] : ["--cached"];
    diff = await git(cwd, [
      "diff",
      "--no-color",
      "--no-ext-diff",
      ...base,
      "--",
      ...tracked.slice(0, 400),
    ]);
  }
  for (const p of paths.filter((p) => untracked.has(p))) {
    if (diff.length >= limit) break;
    diff += await untrackedPreview(cwd, p, Math.min(60_000, limit));
  }
  return diff.length > limit ? diff.slice(0, limit) + "\n… (diff cut)\n" : diff;
}

// ── Local commit messages ───────────────────────────────────────────────────

const messageSchema = {
  type: "object",
  properties: {
    summary: { type: "string" },
    description: { type: "string" },
  },
  required: ["summary", "description"],
};

/**
 * The local model that writes commit messages. A coder model if one is
 * pulled, otherwise the largest that is still small enough to answer in
 * seconds — a commit message is read once, and a 30 GB model loading for it
 * is the wrong trade.
 */
export function pickCommitModel(
  models: readonly string[],
  bytes: Record<string, number> = {},
): string | null {
  const size = (m: string) => bytes[m] ?? Infinity;
  const fits = models.filter((m) => size(m) <= 10e9);
  const coder = fits
    .filter((m) => /coder|code/i.test(m))
    .sort((a, b) => size(b) - size(a))[0];
  if (coder) return coder;
  return (
    [...fits].sort((a, b) => size(b) - size(a))[0] ??
    [...models].sort((a, b) => size(a) - size(b))[0] ??
    null
  );
}

async function writeMessage(
  model: string,
  layers: number | undefined,
  stat: string,
  diff: string,
): Promise<{ summary: string; description: string }> {
  // Rules in the system message, the change in the user message: a 2 GB
  // model given both in one block returned the rules as its summary. No
  // example summary either — the same model copied it verbatim.
  const system = [
    "You write git commit messages.",
    'Reply with JSON only: {"summary": "...", "description": "..."}.',
    "summary: one sentence naming what this diff changes, starting with a verb such as Add, Fix, Update, Remove or Rename, at most 72 characters, no trailing period.",
    'description: up to four lines, each starting with "- ", saying what changed; use "" for a trivial change.',
    "Describe only what the diff shows. Never invent motivation, tickets or test results.",
  ].join("\n");
  const content = fitLocal(
    "Changed files:\n" + stat + "\n\nDiff:\n" + diff,
    LOCAL_BRIEF_CHARS - system.length,
    stat.length + 20,
  );
  const res = await fetch(resolveHost(process.env.OLLAMA_HOST) + "/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(120_000),
    body: JSON.stringify({
      model,
      stream: false,
      think: false,
      format: messageSchema,
      keep_alive: "10m",
      options: {
        temperature: 0.1,
        num_predict: 400,
        num_ctx: LOCAL_CTX,
        ...(layers !== undefined && { num_gpu: layers }),
      },
      messages: [
        { role: "system", content: system },
        { role: "user", content },
      ],
    }),
  });
  if (!res.ok) throw new GitError(502, `Ollama returned ${res.status}.`);
  const text =
    ((await res.json()) as { message?: { content?: string } }).message
      ?.content ?? "";
  try {
    const parsed = JSON.parse(text.slice(text.indexOf("{"))) as {
      summary?: unknown;
      description?: unknown;
    };
    const summary = cleanSummary(String(parsed.summary ?? ""));
    if (!summary || echoesRules(summary)) throw new Error("unusable");
    return {
      summary,
      description: String(parsed.description ?? "")
        .trim()
        .slice(0, 2000),
    };
  } catch {
    throw new GitError(
      502,
      `${model} did not return a usable message. Try again or write one.`,
    );
  }
}

// ── Routes ──────────────────────────────────────────────────────────────────

const writing = new Set<string>();

// Apply, branch switches and commits target the same checkout even when
// two project registrations or symlinked paths refer to it.
export async function withGitWrite<T>(
  cwd: string,
  task: () => Promise<T>,
): Promise<T> {
  const key = await realpath(cwd);
  if (writing.has(key))
    throw new GitError(409, "Another git action is still running.");
  writing.add(key);
  try {
    return await task();
  } finally {
    writing.delete(key);
  }
}

export function registerGitRoutes(
  app: FastifyInstance,
  runtimeFor: (
    req: FastifyRequest,
    reply: FastifyReply,
  ) => Promise<ProjectRuntime | null>,
  probe: HarnessProber,
  deviceLayers: (s: Station) => Promise<number | undefined>,
) {
  function route(
    method: "GET" | "POST",
    url: string,
    handler: (
      cwd: string,
      req: FastifyRequest,
      rt: ProjectRuntime,
    ) => Promise<unknown>,
  ) {
    app.route({
      method,
      url: "/projects/:id/git" + url,
      handler: async (req, reply) => {
        const rt = await runtimeFor(req, reply);
        if (!rt) return reply;
        const cwd = rt.project.root;
        try {
          const invoke = () => handler(cwd, req, rt);
          return await (method === "POST"
            ? withGitWrite(cwd, invoke)
            : invoke());
        } catch (e) {
          if (e instanceof GitError)
            return reply.code(e.status).send({ error: e.message });
          throw e;
        }
      },
    });
  }

  route("GET", "/status", (cwd) => readStatus(cwd));

  route("GET", "/log", async (cwd, req) => {
    const q = req.query as { skip?: string; limit?: string };
    const skip = Math.max(0, Number.parseInt(q.skip ?? "0", 10) || 0);
    const limit = Math.min(
      200,
      Math.max(1, Number.parseInt(q.limit ?? "60", 10) || 60),
    );
    const status = await readStatus(cwd);
    if (!status.head) return [];
    return parseLog(
      await git(cwd, [
        "log",
        `--max-count=${limit}`,
        `--skip=${skip}`,
        `--format=${LOG_FORMAT}%x1e`,
        "HEAD",
      ]),
    );
  });

  route("GET", "/branches", async (cwd) =>
    parseBranches(
      await git(cwd, [
        "for-each-ref",
        "--sort=-committerdate",
        `--format=${BRANCH_FORMAT}`,
        "refs/heads",
        "refs/remotes",
      ]),
    ),
  );

  route("GET", "/diff", async (cwd, req) => {
    const { path } = req.query as { path?: string };
    const status = await readStatus(cwd);
    const paths = changedPaths(status, [path]);
    return { diff: await changesDiff(cwd, status, paths, DIFF_LIMIT) };
  });

  route("GET", "/commits/:sha", async (cwd, req) => {
    const { sha } = req.params as { sha: string };
    if (!/^[0-9a-f]{4,64}$/i.test(sha))
      throw new GitError(400, "Invalid commit.");
    const [meta, diff] = await Promise.all([
      git(cwd, ["show", "-s", "--format=%H%x1f%an%x1f%aI%x1f%B", sha]),
      git(cwd, [
        "show",
        "--format=",
        "--no-color",
        "--no-ext-diff",
        "--stat",
        "--patch",
        sha,
      ]),
    ]);
    const [full, author, date, body] = meta.split(US);
    return {
      sha: full,
      author,
      date,
      message: (body ?? "").trim(),
      diff:
        diff.length > DIFF_LIMIT
          ? diff.slice(0, DIFF_LIMIT) + "\n… (diff cut)\n"
          : diff,
    };
  });

  route("GET", "/pulls", async (cwd) => {
    const gh = await which("gh");
    if (!gh)
      return {
        available: false,
        reason:
          "Install the GitHub CLI (gh) and run `gh auth login` to see pull requests.",
        pulls: [],
      };
    const out = await run(
      gh,
      [
        "pr",
        "list",
        "--state",
        "all",
        "--limit",
        "40",
        "--json",
        "number,title,state,isDraft,headRefName,baseRefName,author,updatedAt,url",
      ],
      {
        cwd,
        timeoutMs: 60_000,
        env: { ...process.env, GH_PROMPT_DISABLED: "1" },
      },
    );
    if (out.code !== 0)
      return {
        available: false,
        reason:
          out.stderr.trim().split("\n")[0]?.slice(0, 300) ||
          "GitHub CLI could not list pull requests.",
        pulls: [],
      };
    return { available: true, pulls: JSON.parse(out.stdout || "[]") };
  });

  route("POST", "/fetch", async (cwd) => {
    await git(cwd, ["fetch", "--all", "--prune"], {
      timeoutMs: NETWORK_TIMEOUT,
    });
    return readStatus(cwd);
  });

  route("POST", "/pull", async (cwd) => {
    // Fast-forward only: a merge commit nobody asked for is not an undoable
    // surprise, and a diverged branch is a decision for the user.
    await git(cwd, ["pull", "--ff-only"], { timeoutMs: NETWORK_TIMEOUT });
    return readStatus(cwd);
  });

  route("POST", "/push", async (cwd) => {
    const status = await readStatus(cwd);
    if (!status.branch)
      throw new GitError(409, "Switch to a branch before pushing.");
    if (status.upstream)
      await git(cwd, ["push"], { timeoutMs: NETWORK_TIMEOUT });
    else {
      if (!status.remote)
        throw new GitError(409, "This repository has no origin remote.");
      await git(cwd, ["push", "--set-upstream", "origin", "HEAD"], {
        timeoutMs: NETWORK_TIMEOUT,
      });
    }
    return readStatus(cwd);
  });

  route("POST", "/switch", async (cwd, req) => {
    const { branch, create } = (req.body ?? {}) as {
      branch?: unknown;
      create?: unknown;
    };
    if (create === true) {
      const name = await validBranch(cwd, branch);
      await git(cwd, ["switch", "-c", name]);
      return readStatus(cwd);
    }
    const branches = parseBranches(
      await git(cwd, [
        "for-each-ref",
        `--format=${BRANCH_FORMAT}`,
        "refs/heads",
        "refs/remotes",
      ]),
    );
    const target = branches.find((b) => b.name === branch);
    if (!target) throw new GitError(404, "That branch no longer exists.");
    if (!target.remote) await git(cwd, ["switch", target.name]);
    else {
      // A remote branch is checked out as a tracking local one, the way
      // GitHub Desktop does; if the local one exists, switch to it.
      const local = target.name.slice(target.name.indexOf("/") + 1);
      if (branches.some((b) => !b.remote && b.name === local))
        await git(cwd, ["switch", local]);
      else await git(cwd, ["switch", "--track", target.name]);
    }
    return readStatus(cwd);
  });

  route("POST", "/commit", async (cwd, req) => {
    const { summary, description, paths } = (req.body ?? {}) as Record<
      string,
      unknown
    >;
    if (typeof summary !== "string" || !summary.trim())
      throw new GitError(400, "A commit summary is required.");
    const status = await readStatus(cwd);
    if (status.files.some((f) => f.kind === "conflicted"))
      throw new GitError(409, "Resolve merge conflicts before committing.");
    const chosen = changedPaths(status, paths);
    const message =
      summary.trim() +
      (typeof description === "string" && description.trim()
        ? "\n\n" + description.trim()
        : "") +
      "\n";
    const dir = await mkdtemp(nodePath.join(tmpdir(), "cuesheet-commit-"));
    try {
      const file = nodePath.join(dir, "MESSAGE");
      await writeFile(file, message, "utf8");
      // Paths go through stdin, never argv: a large selection overflows the
      // Windows command line, and stdin has no quoting to get wrong.
      const list = chosen.join("\0") + "\0";
      await git(
        cwd,
        ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"],
        {
          stdin: list,
        },
      );
      // Committing the paths, not the index, so anything staged elsewhere
      // stays staged and out of this commit.
      await git(
        cwd,
        ["commit", "-F", file, "--pathspec-from-file=-", "--pathspec-file-nul"],
        { stdin: list },
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    return readStatus(cwd);
  });

  route("POST", "/message", async (cwd, req) => {
    const { paths } = (req.body ?? {}) as { paths?: unknown };
    const status = await readStatus(cwd);
    const chosen = changedPaths(status, paths);
    const ollama = await probe("ollama");
    const model = pickCommitModel(ollama.models ?? [], ollama.modelBytes ?? {});
    if (!ollama.installed || !model)
      throw new GitError(
        409,
        "Install an Ollama model in Project settings to generate commit messages locally.",
      );
    const stat = status.files
      .filter((f) => chosen.includes(f.path))
      .map((f) => `${f.kind} ${f.path}`)
      .join("\n")
      .slice(0, 4000);
    const diff = await changesDiff(cwd, status, chosen, LOCAL_BRIEF_CHARS);
    const layers = await deviceLayers({
      id: "ollama/" + model,
      harness: "ollama",
      role: "worker",
      model,
    });
    // One retry: small models are nondeterministic enough that a second
    // answer is often usable when the first echoed its instructions.
    const message = await writeMessage(model, layers, stat, diff).catch(
      (e: unknown) => {
        if (e instanceof GitError && e.status === 502)
          return writeMessage(model, layers, stat, diff);
        throw e;
      },
    );
    return { ...message, model };
  });
}
