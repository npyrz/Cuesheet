import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { diffSnapshots, run, snapshotWorkspace } from "@cuesheet/harness";
import type { Station } from "@cuesheet/core";
import { reviewPatch } from "./patch-review.js";

it("checks the frozen tree after a live edit and withholds a pass when evidence is incomplete", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "cuesheet-review-test-"));
  try {
    await run("git", ["init"], { cwd });
    const before = (await snapshotWorkspace({ cwd }))!;
    await writeFile(join(cwd, "value.txt"), "candidate");
    const tree = (await snapshotWorkspace({ cwd }))!;
    const patch = (await diffSnapshots({ cwd, before, after: tree }))!;
    await writeFile(join(cwd, "value.txt"), "later edit");
    const reviewer: Station = {
      id: "independent",
      workspace: cwd,
      harness: "codex",
      role: "reviewer",
      paths: ["**"],
    };
    const check = (script: string) => ({
      name: "verify",
      hook: {
        command: [process.execPath, "-e", script],
        timeout_seconds: 15,
        on_failure: "fail" as const,
      },
    });
    const review = vi.fn(async () => "VERDICT: pass");
    const options = {
      cwd,
      before,
      tree,
      patch,
      signal: new AbortController().signal,
      runId: "fixture",
      maxBytes: 100000,
      prompt: "Edit value.txt",
      review,
      onLine: () => {},
    };
    const validCheck = check(
      'if(require("node:fs").readFileSync("value.txt","utf8")!=="candidate") process.exit(1)',
    );
    expect(
      await reviewPatch({
        ...options,
        request: { reviewer, check: validCheck },
      }),
    ).toMatchObject({ decision: "pass", check: { outcome: "ok" } });
    review.mockClear();
    expect(await reviewPatch({ ...options, request: {} })).toMatchObject({
      decision: "abstain",
      reason: expect.stringContaining("No independent reviewer"),
    });
    for (const script of [
      "process.exit(1)",
      'require("node:fs").writeFileSync("value.txt","changed")',
    ]) {
      expect(
        await reviewPatch({
          ...options,
          request: { reviewer, check: check(script) },
        }),
      ).toMatchObject({
        decision: "abstain",
        reviewerDecision: "pass",
        check: { outcome: "failed" },
      });
    }
    expect(review).toHaveBeenCalledTimes(2);
    review.mockClear();
    expect(
      await reviewPatch({
        ...options,
        request: { reviewer: { ...reviewer, deny: ["value.txt"] } },
      }),
    ).toMatchObject({ decision: "abstain" });
    expect(
      await reviewPatch({
        ...options,
        patch: patch.replace("+candidate", "+something else"),
        request: { reviewer },
      }),
    ).toMatchObject({ decision: "abstain" });
    expect(review).not.toHaveBeenCalled();
    review
      .mockResolvedValueOnce("VERDICT: fail")
      .mockResolvedValueOnce("I couldn't review the patch");
    expect(
      (await reviewPatch({ ...options, request: { reviewer } })).decision,
    ).toBe("fail");
    expect(
      (await reviewPatch({ ...options, request: { reviewer } })).decision,
    ).toBe("abstain");

    const stop = new AbortController();
    let checkDir = "";
    let reviewerDir = "";
    const stopping = reviewPatch({
      ...options,
      signal: stop.signal,
      request: {
        reviewer,
        check: check("console.log(process.cwd()); setInterval(()=>{},1000)"),
      },
      onLine: (line) => {
        checkDir = line;
      },
      review: async (station) => {
        reviewerDir = station.workspace!;
        await new Promise<void>((resolve) =>
          stop.signal.addEventListener("abort", () => resolve(), {
            once: true,
          }),
        );
        return "VERDICT: pass";
      },
    });
    try {
      await vi.waitFor(
        () => {
          expect(checkDir).toBeTruthy();
          expect(reviewerDir).toBeTruthy();
        },
        { timeout: 3000 },
      );
    } finally {
      stop.abort();
      await stopping;
    }
    expect((await stopping).decision).toBe("abstain");
    await expect(access(checkDir)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(reviewerDir)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
