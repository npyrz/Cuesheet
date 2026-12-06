import { copyFile, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { PatchReview, Run } from "@cuesheet/core";
import { run, snapshotWorkspace } from "@cuesheet/harness";

type Destination = NonNullable<PatchReview["destination"]>;

async function git(
  cwd: string,
  args: string[],
  signal?: AbortSignal,
  stdin?: string,
  index?: string,
) {
  const result = await run("git", args, {
    cwd,
    timeoutMs: 60000,
    ...(index && { env: { ...process.env, GIT_INDEX_FILE: index } }),
    ...(signal && { signal }),
    ...(stdin !== undefined && { stdin }),
  });
  if (result.code !== 0)
    throw Error(
      result.stderr.trim() || "Git could not prepare the candidate workspace.",
    );
  return result.stdout.replace(/\n$/, "");
}

async function destination(cwd: string): Promise<Destination> {
  // An unborn branch has a name but no commit. A detached checkout has a
  // commit but no branch. Any other Git error leaves the target unverified.
  const read = async (args: string[]) => {
    const res = await run("git", args, { cwd, timeoutMs: 10000 });
    if (res.code === 1) return null;
    if (res.code !== 0)
      throw Error("Cannot identify the destination checkout.");
    return res.stdout.trim();
  };
  const ref = await read(["symbolic-ref", "-q", "HEAD"]);
  const head = await read(["rev-parse", "--verify", "--quiet", "HEAD"]);
  if (!ref && !head) throw Error("Cannot identify the destination checkout.");
  return { ref, head };
}

// A copied symlink retains its literal target. A checkout containing a link
// back to the original project would give the writer or check a second path to it.
export async function checkCandidateLinks(cwd: string, signal: AbortSignal) {
  const root = await realpath(cwd);
  const entries = await git(cwd, ["ls-files", "--stage", "-z"], signal);
  for (const entry of entries.split("\0")) {
    if (!entry.startsWith("120000 ")) continue;
    const name = entry.slice(entry.indexOf("\t") + 1);
    const target = await realpath(join(root, name)).catch(() => null);
    const path = target && relative(root, target);
    if (
      path === null ||
      path === ".." ||
      path.startsWith(".." + sep) ||
      isAbsolute(path)
    )
      throw Error(
        "The candidate contains an unresolved or external symlink: " + name,
      );
  }
}

export async function withCandidateWorkspace<T>(
  cwd: string,
  signal: AbortSignal,
  execute: (copy: string, target: Destination) => Promise<T>,
): Promise<T> {
  const target = await destination(cwd);
  const before = await snapshotWorkspace({ cwd, signal });
  if (!before || (await git(cwd, ["rev-parse", "--show-prefix"], signal)))
    throw Error("Review required needs a Git repository root.");
  const copy = await mkdtemp(join(tmpdir(), "cuesheet-writer-"));
  try {
    // Transfer only the captured tree and its blobs. A linked worktree or a
    // local clone would give the writer refs or a remote pointing at the user.
    const format = await git(
      cwd,
      ["rev-parse", "--show-object-format"],
      signal,
    );
    await git(copy, ["init", "--quiet", "--object-format=" + format], signal);
    await git(
      cwd,
      ["pack-objects", "--revs", join(copy, ".git", "objects", "pack", "pack")],
      signal,
      before + "\n",
    );
    const commit = await git(
      copy,
      [
        "-c",
        "user.name=Cuesheet",
        "-c",
        "user.email=candidate@localhost",
        "-c",
        "commit.gpgsign=false",
        "commit-tree",
        before,
        "-m",
        "Candidate base",
      ],
      signal,
    );
    await git(copy, ["update-ref", "HEAD", commit], signal);
    await git(copy, ["read-tree", "--reset", "-u", before], signal);
    if ((await snapshotWorkspace({ cwd: copy, signal })) !== before)
      throw Error("The isolated checkout differs from the captured workspace.");
    await checkCandidateLinks(copy, signal);
    return await execute(copy, target);
  } finally {
    await rm(copy, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function candidateFreshness(
  turn: Run,
): Promise<"current" | "stale" | "unknown"> {
  const review = turn.result?.review;
  if (!review?.candidate) return "unknown";
  try {
    if (review.destination) {
      const target = await destination(turn.workspace);
      if (
        target.ref !== review.destination.ref ||
        target.head !== review.destination.head
      )
        return "stale";
    }
    const tree = await snapshotWorkspace({ cwd: turn.workspace });
    if (!tree) return "unknown";
    const expected =
      review.destination && turn.application !== "applied"
        ? review.candidate.before
        : review.candidate.tree;
    return tree === expected ? "current" : "stale";
  } catch {
    return "unknown";
  }
}

export async function applyCandidate(
  turn: Run,
  patch: string,
  mark: (state: "applying" | "applied") => Promise<unknown>,
) {
  if (turn.application === "applied") return;

  // A crash after git apply but before the receipt is recoverable. Seeing the
  // candidate on disk alone is insufficient without a prior Apply request.
  if (
    turn.application === "applying" &&
    (await candidateFreshness({ ...turn, application: "applied" })) ===
      "current"
  ) {
    await mark("applied");
    return;
  }
  if ((await candidateFreshness(turn)) !== "current")
    throw Error(
      "The destination changed. Run a new reviewed turn before applying.",
    );
  const cwd = turn.workspace;
  const candidate = turn.result!.review!.candidate!;
  const scratch = await mkdtemp(join(tmpdir(), "cuesheet-apply-"));
  try {
    // --index checks entire affected files against the captured base, even
    // when an editor changes a line outside the patch's context. Git updates
    // only our temporary index, preserving the operator's staged changes.
    const index = join(scratch, "index");
    const indexed = (args: string[], stdin?: string) =>
      git(cwd, args, undefined, stdin, index);
    await indexed(["read-tree", candidate.before]);
    const argv = ["--binary", "--whitespace=nowarn", "-"];
    await indexed(["apply", "--cached", ...argv], patch);
    if ((await indexed(["write-tree"])) !== candidate.tree)
      throw Error(
        "The archived patch does not reproduce the approved candidate here.",
      );
    // In the writer every baseline file was tracked. In the destination some
    // may still be untracked. A changed .gitignore or a local info/exclude
    // can therefore change the tree Apply would leave. Test the whole result
    // with the operator's index and ignore rules in a disposable checkout.
    const preview = join(scratch, "preview");
    await mkdir(preview);
    await indexed(["checkout-index", "--all", "--prefix=" + preview + "/"]);
    const gitDir = await git(cwd, ["rev-parse", "--absolute-git-dir"]);
    const liveIndex = resolve(
      cwd,
      await git(cwd, ["rev-parse", "--git-path", "index"]),
    );
    const previewIndex = join(scratch, "preview-index");
    try {
      await copyFile(liveIndex, previewIndex);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    const previewGit = (args: string[]) =>
      git(
        preview,
        ["--git-dir=" + gitDir, "--work-tree=" + preview, ...args],
        undefined,
        undefined,
        previewIndex,
      );
    await previewGit(["add", "-A"]);
    if ((await previewGit(["write-tree"])) !== candidate.tree)
      throw Error(
        "The destination's Git settings cannot reproduce the approved candidate.",
      );
    await indexed(["read-tree", candidate.before]);
    await indexed(["update-index", "--refresh"]);
    await mark("applying");
    await indexed(["apply", "--index", ...argv], patch);
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
  if (
    (await candidateFreshness({ ...turn, application: "applied" })) !==
    "current"
  )
    throw Error(
      "The workspace changed during Apply. Inspect the working copy.",
    );
  await mark("applied");
}
