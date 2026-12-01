import { describe, expect, it } from "vitest";
import type { Station } from "@cuesheet/core";
import { chooseTeam } from "./coordinator.js";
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
