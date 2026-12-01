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
  it("refuses workspace tasks without a workspace agent", async () => {
    await expect(
      chooseTeam(
        "edit",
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
