import { readFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi } from "vitest";
import {
  run as spawnRun,
  createHarnessRegistry,
  createMockHarness,
  type Harness,
  type RunContext,
} from "@cuesheet/harness";
import type { Run } from "@cuesheet/core";
import { startDaemon } from "./server.js";
import { harnessRuntime } from "./runtime.js";
import { chatModels, planChat } from "./chat.js";

describe("project chat", () => {
  it.each(["files", "sqlite"] as const)(
    "hands off both findings, persists the conversation, and rejects stale parents (%s)",
    async (storeBackend) => {
      const home = await mkdtemp(join(tmpdir(), "cuesheet-chat-"));
      const root = join(home, "repo");
      await mkdir(root);
      await writeFile(
        join(root, "cuesheet.toml"),
        "[desk]\nname='Harness test'\n",
      );
      await writeFile(join(root, "CUESHEET.md"), "Project color is plum.");
      const calls: RunContext[] = [];
      function provider(id: string): Harness {
        return {
          ...createMockHarness(),
          id,
          vendor: id,
          probe: async () => ({
            installed: true,
            authed: true,
            ...(id === "ollama" && { models: ["local"] }),
          }),
          run: async (ctx) => {
            calls.push(ctx);
            ctx.emit({ t: "text", chunk: "report from " + ctx.stationId });
            return { status: "done", cost: { tokensIn: 3, tokensOut: 1 } };
          },
        };
      }
      const config = harnessRuntime({
        registry: createHarnessRegistry(["ollama", "codex"].map(provider)),
      });
      const boot = () =>
        startDaemon({
          ...config,
          env: { homedir: home, platform: process.platform },
          cwd: root,
          port: 0,
          writeLockFile: false,
          storeBackend,
        });
      let d = await boot();
      const base = "/projects/" + d.defaultProject!.project.id;
      const post = (payload: Record<string, unknown>) =>
        d.app.inject({ method: "POST", url: base + "/chat-turns", payload });
      try {
        const prefs = (await d.app.inject("/user/settings")).json();
        const saved = await d.app.inject({
          method: "PUT",
          url: "/user/settings",
          payload: {
            revision: prefs.revision,
            profile: {
              ...prefs.profile,
              personalMemory: "Prefer metric units.",
            },
          },
        });
        expect(saved.statusCode).toBe(200);
        const first = await post({
          prompt: "Refactor the project",
          gpuLayers: 4,
        });
        expect(first.statusCode).toBe(202);
        const r = first.json<Run>();
        await d.defaultProject!.queue.idle();
        expect(calls).toHaveLength(3);
        expect(
          calls.every((c) => c.brief.includes("Prefer metric units.")),
        ).toBe(true);
        expect(
          calls.every((c) => c.brief.includes("Project color is plum.")),
        ).toBe(true);
        expect(calls.at(-1)?.brief).toContain("report from planner/");
        expect(calls.at(-1)?.brief).toContain("report from scout/");
        expect(calls[0]?.gpuLayers).toBe(4);
        await d.close();
        d = await boot();
        const history = (
          await d.app.inject({
            method: "GET",
            url: base + "/chats/" + r.chat!.id + "/turns",
          })
        ).json<{ turns: Run[] }>();
        expect(history.turns[0]?.result?.answer).toBe("report from codex");
        expect(history.turns[0]?.cost.tokensIn).toBe(9);
        const replies = await Promise.all([
          post({ prompt: "What happened?", parent: r.id }),
          post({ prompt: "What next?", parent: r.id }),
        ]);
        expect(replies.map((x) => x.statusCode).sort()).toEqual([202, 409]);
        await d.defaultProject!.queue.idle();
        expect(calls.at(-1)?.brief).toContain("Assistant: report from codex");
        expect((await post({ prompt: "hi", gpuLayers: -1 })).statusCode).toBe(
          400,
        );
        const notes = (
          await d.app.inject({ method: "GET", url: base + "/chat-memory" })
        ).json<{ revision: string }>();
        const put = () =>
          d.app.inject({
            method: "PUT",
            url: base + "/chat-memory",
            payload: { revision: notes.revision, text: "New notes." },
          });
        expect((await put()).statusCode).toBe(200);
        expect((await put()).statusCode).toBe(409);
      } finally {
        await d.close();
      }
    },
  );
  it("falls back to the built-in router when no routing model answers", async () => {
    const home = await mkdtemp(join(tmpdir(), "cuesheet-chat-fallback-"));
    const root = join(home, "repo");
    await mkdir(root);
    await writeFile(join(root, "cuesheet.toml"), "[desk]\nname='Fallback'\n");
    const provider = (id: string): Harness => ({
      ...createMockHarness(),
      id,
      vendor: id,
      probe: async () => ({ installed: true, authed: true }),
      run: async (ctx) => {
        ctx.emit({ t: "text", chunk: "done by " + ctx.stationId });
        return { status: "done", cost: { tokensIn: 1, tokensOut: 1 } };
      },
    });
    const d = await startDaemon({
      ...harnessRuntime({
        registry: createHarnessRegistry(["codex", "claude-code"].map(provider)),
      }),
      // Every coordinator answers with something that is not a route.
      askModel: async () => "I would rather not.",
      env: { homedir: home, platform: process.platform },
      cwd: root,
      port: 0,
      writeLockFile: false,
    });
    const base = "/projects/" + d.defaultProject!.project.id;
    try {
      const turn = await d.app.inject({
        method: "POST",
        url: base + "/chat-turns",
        payload: { prompt: "Fix the failing test" },
      });
      expect(turn.statusCode).toBe(202);
      const run = turn.json<Run>();
      expect(run.chat?.reason).toContain("built-in router");
      expect(run.chat?.agents.at(-1)?.station.harness).toBe("codex");
      await d.defaultProject!.queue.idle();
      // A full-access turn keeps its guarantee and fails loudly instead.
      const full = await d.app.inject({
        method: "POST",
        url: base + "/chat-turns",
        payload: { prompt: "Fix the failing test", access: "full" },
      });
      expect(full.statusCode).toBe(503);
    } finally {
      await d.close();
    }
  });
  it("starts the fallback lead with a newly capped planner and an unresponsive scout", async () => {
    const home = await mkdtemp(join(tmpdir(), "cuesheet-auto-start-"));
    const root = join(home, "project");
    await mkdir(root);
    await writeFile(
      join(root, "cuesheet.toml"),
      "[limits]\nrouting_timeout_ms=40\nscout_timeout_ms=50\n",
    );
    const calls: RunContext[] = [];
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    let lateDone!: () => void;
    const late = new Promise<void>((resolve) => {
      lateDone = resolve;
    });
    const provider = (id: string): Harness => ({
      ...createMockHarness(),
      id,
      vendor: id,
      probe: async () => ({
        installed: true,
        authed: true,
        ...(id === "ollama" && { models: ["tiny"] }),
      }),
      usage: async () => [],
      run: async (ctx) => {
        calls.push(ctx);
        if (ctx.stationId.startsWith("scout/")) {
          ctx.emit({ t: "cost", tokensIn: 2, tokensOut: 1 });
          await waiting;
          ctx.emit({ t: "text", chunk: "late scout findings" });
          lateDone();
        } else ctx.emit({ t: "text", chunk: "lead report" });
        return { status: "done" };
      },
    });
    const runtime = harnessRuntime({
      registry: createHarnessRegistry(
        ["ollama", "codex", "claude-code"].map(provider),
      ),
    });
    const routed: AbortSignal[] = [];
    const d = await startDaemon({
      ...runtime,
      executorFactory: (opts) =>
        runtime.executorFactory({ ...opts, capped: async () => ["ollama"] }),
      askModel: async (_s, _p, _j, signal) => {
        routed.push(signal!);
        return new Promise<string>(() => {});
      },
      env: { homedir: home, platform: process.platform },
      cwd: root,
      port: 0,
      writeLockFile: false,
    });
    try {
      const rt = d.defaultProject!;
      const res = await d.app.inject({
        method: "POST",
        url: "/projects/" + rt.project.id + "/chat-turns",
        payload: { prompt: "Refactor the project", gpuLayers: 1 },
      });
      expect(res.statusCode).toBe(202);
      const turn = res.json<Run>();
      await rt.queue.idle();
      const saved = await rt.store.get(turn.id);
      expect(routed).toHaveLength(1);
      expect(routed[0]?.aborted).toBe(true);
      expect(calls.map((c) => c.stationId)).toEqual([
        expect.stringMatching(/^scout\//),
        "codex",
      ]);
      expect(calls[0]?.signal.aborted).toBe(true);
      expect(saved?.run).toMatchObject({
        status: "done",
        result: {
          answer: "lead report",
          skippedHelpers: [
            {
              stationId: expect.stringMatching(/^planner\//),
              reason: expect.stringMatching(/cap/),
            },
            {
              stationId: expect.stringMatching(/^scout\//),
              reason: expect.stringMatching(/deadline/),
            },
          ],
        },
      });
      expect(saved?.run.result?.stations?.[0]?.cost.tokensIn).toBe(2);
      expect(turn.chat?.routingMs).toBeGreaterThanOrEqual(0);
      expect(saved?.run.result?.leadStartMs).toBeGreaterThanOrEqual(
        turn.chat!.routingMs!,
      );
      release();
      await late;
      expect((await rt.store.get(turn.id))?.events).toEqual(saved?.events);
    } finally {
      release();
      await d.close();
      await rm(home, { recursive: true, force: true });
    }
  });
  it.each(["files", "sqlite"] as const)(
    "isolates, reviews and applies the writer's patch exactly once (%s)",
    async (storeBackend) => {
      const home = await mkdtemp(join(tmpdir(), "cuesheet-chat-review-"));
      const root = join(home, "repo");
      await mkdir(root);
      expect((await spawnRun("git", ["init"], { cwd: root })).code).toBe(0);
      await writeFile(join(root, "prior.txt"), "already staged");
      await spawnRun("git", ["add", "prior.txt"], { cwd: root });
      await writeFile(join(root, ".gitignore"), "edit.txt\n");
      const indexBefore = (
        await spawnRun("git", ["ls-files", "--stage"], { cwd: root })
      ).stdout;
      await writeFile(join(root, "prior.txt"), "already dirty");
      const releaseFile = join(home, "release-check");
      await writeFile(
        join(root, "test.cjs"),
        'if(require("node:fs").readFileSync("edit.txt","utf8")!=="candidate") process.exit(1);' +
          `const fs=require("node:fs"), gate=${JSON.stringify(releaseFile)};
        if(!fs.existsSync(gate)){
          const watcher=fs.watch(require("node:path").dirname(gate),()=>{if(fs.existsSync(gate)) watcher.close()});
          if(fs.existsSync(gate)) watcher.close();
        }
        console.log("check ready");`,
      );
      await writeFile(
        join(root, "cuesheet.toml"),
        "[hook.verify]\ncommand=" +
          JSON.stringify([process.execPath, "test.cjs"]) +
          "\n[hook.reject]\ncommand=" +
          JSON.stringify([process.execPath, "-e", "process.exit(3)"]) +
          "\n",
      );
      const calls: RunContext[] = [];
      let decision = "pass";
      let repairText = false;
      let acceptRepair = false;
      let releaseReviewer!: () => void;
      const reviewerGate = new Promise<void>((resolve) => {
        releaseReviewer = resolve;
      });
      const provider = (id: string): Harness => ({
        ...createMockHarness(),
        id,
        vendor: id,
        probe: async () => ({ installed: true, authed: true }),
        usage: async () => [],
        run: async (ctx) => {
          calls.push(ctx);
          if (ctx.station.role === "engineer") {
            await writeFile(
              join(ctx.workspace.path, ".gitignore"),
              "# edit.txt is part of the candidate\n",
            );
            await writeFile(join(ctx.workspace.path, "edit.txt"), "candidate");
            if (repairText && ctx.brief.includes("single repair attempt"))
              await writeFile(
                join(ctx.workspace.path, "edge.txt"),
                "edge case fixed",
              );
          } else {
            await reviewerGate;
            ctx.emit({
              t: "text",
              chunk:
                "Handle the edge case\nVERDICT: " +
                (acceptRepair && ctx.brief.includes("+edge case fixed")
                  ? "pass"
                  : decision),
            });
          }
          return { status: "done" };
        },
      });
      const d = await startDaemon({
        storeBackend,
        ...harnessRuntime({
          registry: createHarnessRegistry(
            ["codex", "claude-code"].map(provider),
          ),
        }),
        env: { homedir: home, platform: process.platform },
        cwd: root,
        port: 0,
        writeLockFile: false,
      });
      const base = "/projects/" + d.defaultProject!.project.id;
      const post = (extra: Record<string, unknown>) =>
        d.app.inject({
          method: "POST",
          url: base + "/chat-turns",
          payload: {
            prompt: "Fix edit.txt",
            review: true,
            model: "codex",
            ...extra,
          },
        });
      try {
        for (const invalid of [
          { access: "full" },
          { team: false },
          { reviewCheck: "unknown" },
        ])
          expect((await post(invalid)).statusCode).toBe(400);
        const submitted = await post({ reviewCheck: "verify" });
        expect(submitted.statusCode).toBe(202);
        const { id, chat } = submitted.json<Run>();
        expect(chat?.review?.reviewer).toMatchObject({
          harness: "claude-code",
          role: "reviewer",
        });
        const progress = () =>
          d
            .defaultProject!.bus.buffered(id)
            .filter((e) => e.t === "patch-review");
        await vi.waitFor(
          () => {
            expect(calls).toHaveLength(2);
            expect(
              d
                .defaultProject!.bus.buffered(id)
                .some((e) => e.t === "text" && e.chunk.includes("check ready")),
            ).toBe(true);
          },
          { timeout: 3500 },
        );
        // Hold both consumers until they have actually started, then release
        // them in opposite orders to exercise both intermediate wire states.
        const reviewFirst = storeBackend === "files";
        if (reviewFirst) releaseReviewer();
        else await writeFile(releaseFile, "go");
        await vi.waitFor(() =>
          expect(progress().at(-1)?.review).toMatchObject(
            reviewFirst
              ? { reviewerDecision: "pass" }
              : { check: { outcome: "ok" } },
          ),
        );
        const partial = progress().at(-1)!.review;
        expect(
          reviewFirst ? partial.check : partial.reviewerDecision,
        ).toBeUndefined();
        expect(
          (
            await d.app.inject({
              method: "POST",
              url: base + "/runs/" + id + "/apply",
              payload: { sha256: partial.candidate!.sha256 },
            })
          ).statusCode,
        ).toBe(409);
        releaseReviewer();
        await writeFile(releaseFile, "go");
        await d.defaultProject!.queue.idle();
        const endpoint = base + "/runs/" + id;
        const run = (await d.app.inject(endpoint)).json().run as Run;
        expect(run.result?.error).toBeUndefined();
        expect(run.result).toMatchObject({
          status: "done",
          review: {
            decision: "pass",
            check: { hook: "verify", outcome: "ok" },
          },
        });
        expect(calls).toHaveLength(2);
        expect(calls[0]?.workspace.path).not.toBe(root);
        await expect(readFile(join(root, "edit.txt"))).rejects.toMatchObject({
          code: "ENOENT",
        });
        const apply = (sha256 = run.result!.review!.candidate!.sha256) =>
          d.app.inject({
            method: "POST",
            url: endpoint + "/apply",
            payload: { sha256 },
          });
        expect((await apply("0".repeat(64))).statusCode).toBe(409);
        expect(
          (
            await d.app.inject({
              method: "POST",
              url: endpoint + "/rewind",
              payload: {},
            })
          ).statusCode,
        ).toBe(409);
        expect(calls[1]).toMatchObject({
          readOnlyTools: true,
          patchOnly: true,
        });
        expect(calls[1]?.workspace.path).not.toBe(root);
        const { patch } = (
          await d.app.inject(endpoint + "/review?patch=1")
        ).json<{ patch: string }>();
        expect(patch).toContain("b/edit.txt");
        expect(patch).not.toContain("prior.txt");
        expect(calls[1]?.brief).toContain(patch);
        expect((await d.app.inject(endpoint + "/review")).json()).toEqual({
          freshness: "current",
        });
        await writeFile(join(root, "edit.txt"), "later edit");
        await writeFile(join(root, "prior.txt"), "new user edit");
        expect((await d.app.inject(endpoint + "/review")).json()).toEqual({
          freshness: "stale",
        });
        expect(
          (await d.app.inject(endpoint + "/review?patch=1")).json(),
        ).toEqual({ patch });
        expect((await apply()).statusCode).toBe(409);
        expect(await readFile(join(root, "edit.txt"), "utf8")).toBe(
          "later edit",
        );
        await rm(join(root, "edit.txt"));
        await writeFile(join(root, "prior.txt"), "already dirty");
        const originalRef = (
          await spawnRun("git", ["symbolic-ref", "HEAD"], { cwd: root })
        ).stdout.trim();
        await spawnRun(
          "git",
          ["symbolic-ref", "HEAD", "refs/heads/other-branch"],
          { cwd: root },
        );
        expect((await apply()).statusCode).toBe(409);
        await spawnRun("git", ["symbolic-ref", "HEAD", originalRef], {
          cwd: root,
        });
        const results = await Promise.all([apply(), apply()]);
        expect(results.map((r) => r.json())).toEqual([
          { application: "applied" },
          { application: "applied" },
        ]);
        expect(await readFile(join(root, "edit.txt"), "utf8")).toBe(
          "candidate",
        );
        expect(await readFile(join(root, "prior.txt"), "utf8")).toBe(
          "already dirty",
        );
        expect(
          (await spawnRun("git", ["ls-files", "--stage"], { cwd: root }))
            .stdout,
        ).toBe(indexBefore);
        await d.defaultProject!.store.update(id, { application: "applying" });
        expect((await apply()).statusCode).toBe(200);
        expect((await d.app.inject(endpoint + "/review")).json()).toMatchObject(
          {
            freshness: "current",
            application: "applied",
          },
        );
        await writeFile(join(root, "edit.txt"), "after apply");
        expect((await apply()).statusCode).toBe(200);
        expect(await readFile(join(root, "edit.txt"), "utf8")).toBe(
          "after apply",
        );
        decision = reviewFirst ? "fail" : "pass";
        const rejected = (
          await post({ reviewCheck: reviewFirst ? "verify" : "reject" })
        ).json<Run>();
        await d.defaultProject!.queue.idle();
        const rejectedPath = base + "/runs/" + rejected.id;
        const held = (await d.app.inject(rejectedPath)).json().run as Run;
        expect(held.status).toBe("held");
        expect(
          reviewFirst
            ? held.result?.review?.initialAttempt
            : held.result?.review,
        ).toMatchObject({
          reviewerDecision: decision,
          check: { outcome: reviewFirst ? "ok" : "failed" },
        });
        expect(held.error).toMatch(reviewFirst ? /unchanged/ : /reject/);
        expect(
          (
            await d.app.inject({
              method: "POST",
              url: rejectedPath + "/apply",
              payload: { sha256: held.result!.review!.candidate!.sha256 },
            })
          ).statusCode,
        ).toBe(409);
        expect(await readFile(join(root, "edit.txt"), "utf8")).toBe(
          "after apply",
        );
        const start = calls.length;
        decision = "fail";
        repairText = true;
        acceptRepair = reviewFirst;
        const next = (await post({ reviewCheck: "verify" })).json<Run>();
        await d.defaultProject!.queue.idle();
        const path = base + "/runs/" + next.id;
        const repaired = (await d.app.inject(path)).json().run as Run;
        expect(calls.slice(start)).toHaveLength(4);
        expect(calls[start + 2]?.workspace.path).toBe(
          calls[start]?.workspace.path,
        );
        expect(calls[start + 2]?.brief).toContain("Handle the edge case");
        const evidence = repaired.result!.review!;
        expect(evidence.initialAttempt).toMatchObject({
          reviewerDecision: "fail",
          check: { outcome: "ok" },
        });
        expect(evidence).toMatchObject({
          reviewerDecision: reviewFirst ? "pass" : "fail",
          check: { outcome: "ok" },
        });
        expect(repaired.status).toBe(reviewFirst ? "done" : "held");
        const old = evidence.initialAttempt!.candidate!.sha256;
        const current = evidence.candidate!.sha256;
        expect(current).not.toBe(old);
        expect(await readFile(join(root, "edit.txt"), "utf8")).toBe(
          "after apply",
        );
        const applyRevision = (sha256: string) =>
          d.app.inject({
            method: "POST",
            url: path + "/apply",
            payload: { sha256 },
          });
        expect((await applyRevision(old)).statusCode).toBe(409);
        expect((await applyRevision(current)).statusCode).toBe(
          reviewFirst ? 200 : 409,
        );
      } finally {
        releaseReviewer();
        await writeFile(releaseFile, "go");
        await d.close();
        await rm(home, { recursive: true, force: true });
      }
    },
  );
  it("honors Solo and explicit leads before contacting a model router", async () => {
    const home = await mkdtemp(join(tmpdir(), "cuesheet-chat-selection-"));
    const root = join(home, "repo");
    await mkdir(root);
    await writeFile(
      join(root, "cuesheet.toml"),
      [
        "[[station]]",
        'id="writer"',
        'harness="codex"',
        'role="engineer"',
        'model="fixture-model"',
      ].join("\n"),
    );
    const called: RunContext[] = [];
    const provider = (id: string): Harness => ({
      ...createMockHarness(),
      id,
      vendor: id,
      probe: async () => ({
        installed: true,
        authed: true,
        ...(id === "ollama" && { models: ["local"] }),
      }),
      usage: async () =>
        id === "claude-code"
          ? [{ state: "measured", used: 1, window: "session" }]
          : [],
      run: async (ctx) => {
        called.push(ctx);
        return { status: "done" };
      },
    });
    const askModel = vi.fn(async () =>
      JSON.stringify({ kind: "answer", lead: 0, helpers: [] }),
    );
    const d = await startDaemon({
      ...harnessRuntime({
        registry: createHarnessRegistry(
          ["codex", "ollama", "claude-code"].map(provider),
        ),
      }),
      askModel,
      env: { homedir: home, platform: process.platform },
      cwd: root,
      port: 0,
      writeLockFile: false,
    });
    const post = (payload: Record<string, unknown>) =>
      d.app.inject({
        method: "POST",
        url: "/projects/" + d.defaultProject!.project.id + "/chat-turns",
        payload,
      });
    try {
      const turn = await post({
        prompt: "Restyle the toolbar",
        model: "writer",
        team: false,
      });
      expect(turn.statusCode).toBe(202);
      expect(turn.json<Run>().chat?.agents).toMatchObject([
        {
          assignment: "lead",
          station: { id: "writer", model: "fixture-model", role: "engineer" },
        },
      ]);
      expect(turn.json<Run>().chat?.coordinator).toBeUndefined();
      await d.defaultProject!.queue.idle();
      expect(called.map((c) => c.stationId)).toEqual(["writer"]);

      const solo = await post({ prompt: "Refactor the project", team: false });
      expect(solo.statusCode).toBe(202);
      await d.defaultProject!.queue.idle();
      expect(called.map((c) => c.stationId)).toEqual(["writer", "writer"]);

      const pinned = await post({
        prompt: "Review server.ts",
        model: "writer",
      });
      expect(pinned.statusCode).toBe(202);
      expect(pinned.json<Run>().chat?.agents.at(-1)).toMatchObject({
        assignment: "lead",
        station: { id: "writer", role: "reviewer" },
      });
      await d.defaultProject!.queue.idle();
      expect(called.at(-1)).toMatchObject({
        stationId: "writer",
        readOnlyTools: true,
      });

      const callsBeforeRefusals = called.length;
      for (const [model, prompt, extra, reason] of [
        ["missing", "Say hello", {}, /unavailable/],
        ["claude-code", "Say hello", {}, /usage cap/],
        ["ollama/local", "What does server.ts do?", {}, /workspace reader/],
        ["ollama/local", "Write a file", {}, /workspace writer/],
        ["ollama/local", "Say hello", { access: "full" }, /workspace writer/],
      ] as const) {
        const res = await post({ prompt, model, ...extra });
        expect(res.statusCode).toBe(409);
        expect(res.json().error).toContain(model);
        expect(res.json().error).toMatch(reason);
      }
      expect(called).toHaveLength(callsBeforeRefusals);
      expect((await post({ prompt: "Hello!" })).statusCode).toBe(202);
      await d.defaultProject!.queue.idle();
      expect(askModel).not.toHaveBeenCalled();
      expect((await post({ prompt: "Say hello", model: " " })).statusCode).toBe(
        400,
      );
      expect((await post({ prompt: "Say hello" })).statusCode).toBe(202);
      await d.defaultProject!.queue.idle();
      expect(askModel).toHaveBeenCalled();
    } finally {
      await d.close();
    }
  });
  it("routes around capped providers and refuses a local worker for edits", () => {
    const stations = [
      { id: "a", harness: "codex", role: "engineer" as const },
      { id: "b", harness: "ollama", role: "worker" as const },
    ];
    expect(() =>
      planChat("Fix a bug", stations, { team: true, capped: ["codex"] }),
    ).toThrow(/workspace agent/);
    expect(
      planChat("Summarize this paragraph", stations, {
        team: true,
        capped: [],
      }).agents.map((a) => a.station.id),
    ).toEqual(["b"]);
  });
  it("keeps local models on the roster beside connected providers", () => {
    // A configured cloud seat replaces that provider's default seat; it must
    // not replace Ollama's. Local models are added whenever the server is up,
    // smallest first, and a pinned model that is not pulled drops out alone.
    const configured = [
      { id: "codex", harness: "codex", role: "engineer" as const },
      { id: "claude", harness: "claude-code", role: "engineer" as const },
      {
        id: "gone",
        harness: "ollama",
        model: "not-pulled:7b",
        role: "worker" as const,
      },
    ];
    const seats = chatModels(
      configured,
      [
        { harness: "codex", installed: true, authed: true },
        { harness: "claude-code", installed: true, authed: true },
        {
          harness: "ollama",
          installed: true,
          authed: true,
          models: ["qwen2.5-coder:14b", "qwen3:1.7b"],
          modelBytes: { "qwen2.5-coder:14b": 9e9, "qwen3:1.7b": 1.4e9 },
        },
      ],
      "/repo",
    );
    expect(seats.map((s) => [s.id, s.harness, s.role])).toEqual([
      ["codex", "codex", "engineer"],
      ["claude", "claude-code", "engineer"],
      ["ollama/qwen3:1.7b", "ollama", "worker"],
      ["ollama/qwen2.5-coder:14b", "ollama", "worker"],
    ]);
    // And the built-in router puts one to work as the planner, while a
    // provider that can edit leads.
    const plan = planChat("Fix the failing test", seats, {
      team: true,
      capped: [],
    });
    const roles = plan.agents.map((a) => [a.assignment, a.station.harness]);
    expect(roles).toEqual([
      ["planner", "ollama"],
      ["lead", "codex"],
    ]);
  });
  it("sends UI work to Claude Opus in the built-in router too", () => {
    const stations = [
      { id: "codex", harness: "codex", role: "engineer" as const },
      { id: "claude", harness: "claude-code", role: "engineer" as const },
    ];
    const lead = (prompt: string, model?: string) =>
      planChat(prompt, stations, {
        team: false,
        capped: [],
        ...(model ? { model } : {}),
      });
    const ui = lead("Fix the CSS so the modal fits on mobile");
    expect(ui.agents.at(-1)?.station).toMatchObject({
      harness: "claude-code",
      model: "opus",
    });
    expect(ui.reason).toContain("Claude Opus");
    // Ordinary edits keep the built-in preference.
    expect(lead("Fix the failing test").agents.at(-1)?.station.harness).toBe(
      "codex",
    );
    // "Restyle" was no change verb, so this used to be a conversation.
    expect(lead("Restyle the toolbar").agents.at(-1)?.station).toMatchObject({
      harness: "claude-code",
      model: "opus",
    });
    // A seat the user picked for this turn wins, without a misleading note.
    const picked = lead("Restyle the toolbar", "codex");
    expect(picked.agents.at(-1)?.station.harness).toBe("codex");
    expect(picked.reason).toBe("Selected model · Solo");
  });
});
