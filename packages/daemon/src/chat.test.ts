import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import {
  createHarnessRegistry,
  createMockHarness,
  type Harness,
  type RunContext,
} from "@cuesheet/harness";
import type { Run } from "@cuesheet/core";
import { startDaemon } from "./server.js";
import { harnessRuntime } from "./runtime.js";
import { planChat } from "./chat.js";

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
        const first = await post({
          prompt: "Refactor the project",
          gpuLayers: 4,
        });
        expect(first.statusCode).toBe(202);
        const r = first.json<Run>();
        await d.defaultProject!.queue.idle();
        expect(calls).toHaveLength(3);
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
        registry: createHarnessRegistry(["codex"].map(provider)),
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
});
