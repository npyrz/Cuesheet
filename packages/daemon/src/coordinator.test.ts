import { describe, expect, it } from "vitest";
import type { Station } from "@cuesheet/core";
import {
  chooseTeam,
  createRouteLatency,
  orderByLatency,
  readsWorkspace,
  ROUTE_LATENCY_TTL_MS,
  routeKey,
} from "./coordinator.js";
import { isUiWork } from "./chat.js";
import { gpuLayersFor, validTag } from "./local-models.js";
const seats: Station[] = [
  {
    id: "local",
    harness: "ollama",
    model: "qwen3:1.7b",
    role: "worker",
    workspace: "studio",
  },
  { id: "cloud", harness: "codex", role: "engineer", workspace: "studio" },
];
const gpu = async () => 4;
describe("automatic task routing", () => {
  it("uses the model's assignments while keeping writes on a capable lead", async () => {
    const plan = await chooseTeam(
      "Implement the task and create verification.txt",
      "",
      seats,
      async () =>
        JSON.stringify({
          kind: "inspect",
          lead: 0,
          helpers: [{ id: 0, task: "Plan the unit tests" }],
          reason: "Needs a filesystem",
        }),
      gpu,
    );
    expect(plan.coordinator?.harness).toBe("ollama");
    expect(plan.kind).toBe("edit");
    expect(plan.agents.at(-1)?.station.role).toBe("engineer");
    expect(
      plan.agents.map((a) => [a.assignment, a.station.harness, a.task]),
    ).toEqual([
      ["planner", "ollama", "Plan the unit tests"],
      ["lead", "codex", undefined],
    ]);
  });
  it("uses one agent when the router needs no helpers", async () => {
    const plan = await chooseTeam(
      "Explain recursion",
      "",
      seats,
      async () => '{"kind":"answer","lead":0,"helpers":[]}',
      gpu,
    );
    expect(plan.agents).toHaveLength(1);
  });
  it("tries a second available coordinator after malformed output", async () => {
    const plan = await chooseTeam(
      "Inspect the tests",
      "",
      seats,
      async (s) =>
        s.harness === "ollama" ? "invalid" : '{"kind":"inspect","lead":1}',
      gpu,
    );
    expect(plan.coordinator?.id).toBe("cloud");
  });
  it("applies the router's model and effort, capping helpers and honouring pinned config", async () => {
    const roster: Station[] = [
      {
        id: "claude-code",
        harness: "claude-code",
        role: "engineer",
        workspace: "studio",
      },
      {
        id: "pinned",
        harness: "claude-code",
        model: "sonnet",
        effort: "low",
        role: "reviewer",
        workspace: "studio",
      },
      ...seats,
    ];
    let brief = "";
    const plan = await chooseTeam(
      "Refactor the queue",
      "",
      roster,
      async (_s, b) => {
        brief = b;
        return JSON.stringify({
          kind: "edit",
          lead: 0,
          lead_model: "opus",
          lead_effort: "high",
          helpers: [
            { id: 1, task: "Map the queue", model: "opus", effort: "max" },
            { id: 0, task: "List the tests", model: "gpt-9", effort: "max" },
          ],
          reason: "Multi-file change",
        });
      },
      gpu,
    );
    expect(brief).toContain('"models":["haiku","sonnet","opus"]');
    const [pinned, scout, lead] = plan.agents.map((a) => a.station);
    expect([pinned?.model, pinned?.effort]).toEqual(["sonnet", "low"]);
    expect([scout?.model, scout?.effort]).toEqual([undefined, "medium"]);
    expect([lead?.model, lead?.effort]).toEqual(["opus", "high"]);
  });
  it("answers locally, and says so, when only local models exist and the router asks to inspect", async () => {
    const plan = await chooseTeam(
      "Give an example changelog entry",
      "",
      seats.slice(0, 1),
      async () => '{"kind":"inspect","lead":0,"helpers":[],"reason":"r"}',
      gpu,
    );
    expect(plan.kind).toBe("answer");
    expect(plan.agents.at(-1)?.station.harness).toBe("ollama");
    expect(plan.reason).toContain("without reading files");
    const guessed = await chooseTeam(
      "Give an example entry with a code block",
      "",
      seats.slice(0, 1),
      async () => '{"kind":"edit","lead":0,"helpers":[]}',
      gpu,
    );
    expect(guessed.kind).toBe("answer");
  });
  it("does not hand a refused pick's model and effort to its substitute", async () => {
    const plan = await chooseTeam(
      "Fix the failing test in queue.ts",
      "",
      seats,
      async () =>
        '{"kind":"edit","lead":0,"lead_effort":"max","helpers":[],"reason":"r"}',
      gpu,
    );
    expect(plan.agents.at(-1)?.station.harness).toBe("codex");
    expect(plan.agents.at(-1)?.station.effort).toBeUndefined();
  });
  it("never leaves an attached image with a lead that cannot see it", async () => {
    const plan = await chooseTeam(
      "What is in this screenshot?\n\n[Attached: shot.png (image/png)]",
      "",
      seats,
      async () => '{"kind":"answer","lead":0,"helpers":[],"reason":"r"}',
      gpu,
    );
    expect(plan.agents.at(-1)?.station.harness).toBe("codex");
  });
  it("gives a full-access turn a lead that can act, whatever the router says", async () => {
    const plan = await chooseTeam(
      "Uninstall the old app and start the new one",
      "",
      seats,
      async () => '{"kind":"answer","lead":0,"helpers":[],"reason":"r"}',
      gpu,
      true,
    );
    expect(plan.kind).toBe("edit");
    expect(plan.agents.at(-1)?.station).toMatchObject({
      harness: "codex",
      role: "engineer",
    });
  });
  it("sends a question about a file to a seat that can read it", async () => {
    // Measured: the router called this an "answer" and a local model then
    // described server.mjs from its name alone.
    const plan = await chooseTeam(
      "In one sentence, what does server.mjs do?",
      "",
      seats,
      async () => '{"kind":"answer","lead":0,"helpers":[],"reason":"r"}',
      gpu,
    );
    expect(plan.kind).toBe("inspect");
    expect(plan.agents.at(-1)?.station).toMatchObject({
      harness: "codex",
      role: "reviewer",
    });
    const general = await chooseTeam(
      "Explain recursion",
      "",
      seats,
      async () => '{"kind":"answer","lead":0,"helpers":[],"reason":"r"}',
      gpu,
    );
    expect(general.agents.at(-1)?.station.harness).toBe("ollama");
  });
  it("tries a coordinator that has proven slow after the others", async () => {
    const latency = createRouteLatency();
    const asked: string[] = [];
    const ask = async (s: Station) => {
      asked.push(s.harness);
      return '{"kind":"answer","lead":0,"helpers":[],"reason":"r"}';
    };
    await chooseTeam("Explain recursion", "", seats, ask, gpu, false, {
      latency,
    });
    expect(asked).toEqual(["ollama"]);
    latency.record("ollama/qwen3:1.7b", 25_000);
    const plan = await chooseTeam(
      "Explain recursion",
      "",
      seats,
      ask,
      gpu,
      false,
      { latency },
    );
    expect(asked).toEqual(["ollama", "codex"]);
    expect(plan.coordinator?.harness).toBe("codex");
  });
  it("gives up on a coordinator that hangs and records it as slow", async () => {
    const latency = createRouteLatency();
    const plan = await chooseTeam(
      "Explain recursion",
      "",
      seats,
      (s, _brief, _json, signal) =>
        s.harness === "ollama"
          ? new Promise<string>((_resolve, reject) =>
              signal?.addEventListener("abort", () =>
                reject(new Error("timed out")),
              ),
            )
          : Promise.resolve('{"kind":"answer","lead":0,"helpers":[]}'),
      gpu,
      false,
      { latency, timeoutMs: 50 },
    );
    expect(plan.coordinator?.harness).toBe("codex");
    expect(latency.get("ollama/qwen3:1.7b")).toBeGreaterThanOrEqual(40);
  });
  it("orders by measured speed without demoting the unmeasured", () => {
    const latency = createRouteLatency();
    const a = { ...seats[0]!, model: "a" };
    const b = { ...seats[0]!, model: "b" };
    const c = seats[1]!;
    latency.record(routeKey(a), 20_000);
    latency.record(routeKey(b), 12_000);
    expect(orderByLatency([a, b, c], latency)).toEqual([c, b, a]);
    latency.record(routeKey(a), 1_000);
    latency.record(routeKey(a), 1_000);
    expect(orderByLatency([a, b, c], latency)[0]).toBe(a);
  });
  it("recognises prompts about the workspace", () => {
    for (const yes of [
      "Explain how this project is structured",
      "read the files in this repo and list them",
      "what does src/app.tsx export?",
      "Review the code in packages/daemon",
    ])
      expect(readsWorkspace(yes)).toBe(true);
    for (const no of [
      "Explain recursion",
      "write a haiku about autumn",
      "what is 2+2",
      "What is Node.js?",
      "Should I use Next.js or Vue.js for this?",
      "Explain this code: const x = items.map((i) => i * 2)",
      "Explain this snippet:\n```py\nimport config.py\n```",
      "Compare client/server and peer-to-peer, and/or explain TCP/IP",
      "Read about https://example.com/docs/page and summarise it",
    ])
      expect(readsWorkspace(no)).toBe(false);
  });
  it("gives the lead it substitutes a mid tier, not the default", async () => {
    const plan = await chooseTeam(
      "In one sentence, what does server.mjs do?",
      "",
      [
        seats[0]!,
        {
          id: "claude",
          harness: "claude-code",
          role: "engineer",
          workspace: "studio",
        },
      ],
      async () => '{"kind":"answer","lead":0,"helpers":[],"reason":"r"}',
      gpu,
      false,
      { latency: createRouteLatency() },
    );
    expect(plan.agents.at(-1)?.station).toMatchObject({
      harness: "claude-code",
      model: "sonnet",
      effort: "low",
    });
  });
  it("forgets a measurement after a while, so a demoted router is re-sampled", () => {
    let clock = 0;
    const latency = createRouteLatency(() => clock);
    latency.record("ollama/x", 30_000);
    expect(latency.get("ollama/x")).toBe(30_000);
    clock = ROUTE_LATENCY_TTL_MS + 1;
    expect(latency.get("ollama/x")).toBeUndefined();
  });
  it("refuses workspace tasks without a workspace agent", async () => {
    await expect(
      chooseTeam(
        "Fix the failing test in queue.ts",
        "",
        seats.slice(0, 1),
        async () => '{"kind":"edit","lead":0}',
        gpu,
      ),
    ).rejects.toThrow("workspace provider");
  });
});
describe("UI work goes to Claude Opus", () => {
  const claude: Station = {
    id: "claude",
    harness: "claude-code",
    role: "engineer",
    workspace: "studio",
  };
  const roster = [...seats, claude];
  const route = (prompt: string, stations: Station[], answer: object) =>
    chooseTeam(
      prompt,
      "",
      stations,
      async () => JSON.stringify(answer),
      gpu,
      false,
      { latency: createRouteLatency() },
    );
  it("overrides a router that picked Codex or Sonnet for UI work", async () => {
    const plan = await route("Restyle the settings modal", roster, {
      kind: "edit",
      lead: 1,
      lead_effort: "high",
      helpers: [],
      reason: "Small edit",
    });
    expect(plan.agents.at(-1)?.station).toMatchObject({
      harness: "claude-code",
      model: "opus",
      role: "engineer",
    });
    expect(plan.reason).toContain("Claude Opus");
    const sonnet = await route("Make the sidebar responsive", roster, {
      kind: "edit",
      lead: 2,
      lead_model: "sonnet",
      lead_effort: "high",
      helpers: [],
    });
    expect(sonnet.agents.at(-1)?.station).toMatchObject({
      model: "opus",
      effort: "high",
    });
  });
  it("treats a request to build UI as an edit even when the router says answer", async () => {
    const plan = await route(
      "can you create a cool ui for the shared memory",
      roster,
      { kind: "answer", lead: 0, helpers: [] },
    );
    expect(plan.kind).toBe("edit");
    expect(plan.agents.at(-1)?.station).toMatchObject({
      harness: "claude-code",
      model: "opus",
      role: "engineer",
    });
  });
  it("leaves non-UI work and plain answers where the router put them", async () => {
    const plan = await route("Fix the failing test in queue.ts", roster, {
      kind: "edit",
      lead: 1,
      helpers: [],
    });
    expect(plan.agents.at(-1)?.station.harness).toBe("codex");
    const answer = await route(
      "What colour should a primary button be?",
      roster,
      { kind: "answer", lead: 0, helpers: [] },
    );
    expect(answer.agents.at(-1)?.station.harness).toBe("ollama");
  });
  it("keeps a model pinned in config, and says so", async () => {
    const plan = await route(
      "Add a dark mode toggle to the toolbar",
      [...seats, { ...claude, model: "sonnet" }],
      { kind: "edit", lead: 1, helpers: [] },
    );
    expect(plan.agents.at(-1)?.station).toMatchObject({
      harness: "claude-code",
      model: "sonnet",
    });
    expect(plan.reason).toContain("pinned to sonnet");
  });
  it("routes normally, and says why, with no Claude Code seat", async () => {
    const plan = await route("Build the login page", seats, {
      kind: "edit",
      lead: 1,
      helpers: [],
    });
    expect(plan.agents.at(-1)?.station.harness).toBe("codex");
    expect(plan.reason).toContain("no Claude Code seat");
  });
  it("recognises UI work without catching ordinary engineering", () => {
    for (const yes of [
      "can you create a cool ui for the shared memory",
      "Fix the CSS in chat.css",
      "Restyle the settings dialog",
      "edit SharedMemory.tsx",
      "make a React component for the inbox",
      "the frontend looks broken on mobile",
      "Add dark mode",
      "redo the landing page",
    ])
      expect(isUiWork(yes), yes).toBe(true);
    for (const no of [
      "build the daemon",
      "guide me through the queue",
      "fix the type error in the Harness interface",
      "design the database schema",
      "the daemon should react to config changes",
      "explain the directory layout",
      "return a page of results from the API",
      "Fix the failing test in queue.ts",
    ])
      expect(isUiWork(no), no).toBe(false);
  });
});
describe("device offload", () => {
  it("uses model depth and free memory, honors explicit modes, and falls back on incomplete telemetry", () => {
    expect(gpuLayersFor({ mode: "balanced" }, 5500, 4096, 32)).toBe(22);
    expect(gpuLayersFor({ mode: "performance" }, 5500, 4096, 32)).toBe(32);
    expect(gpuLayersFor({ mode: "custom", layers: 7 }, null, 0, 0)).toBe(7);
    expect(gpuLayersFor({ mode: "cpu" }, null, 0, 0)).toBe(0);
    expect(gpuLayersFor({ mode: "balanced" }, null, 4096, 32)).toBeUndefined();
    expect(validTag("qwen2.5-coder:7b")).toBe(true);
    expect(validTag("../../model")).toBe(false);
  });
});
