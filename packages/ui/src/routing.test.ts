import { describe, expect, it } from "vitest";
import type { ChatTurn } from "@cuesheet/core";
import { elapsed, routeLines, windowRows } from "./routing.js";

const turn: ChatTurn = {
  id: "c",
  title: "t",
  kind: "edit",
  reason: "Multi-file change",
  coordinator: {
    id: "ollama/granite4:micro",
    harness: "ollama",
    model: "granite4:micro",
    role: "worker",
  },
  agents: [
    {
      assignment: "planner",
      task: "Plan the tests",
      station: {
        id: "p",
        harness: "ollama",
        model: "qwen3:1.7b",
        role: "worker",
      },
    },
    {
      assignment: "lead",
      station: {
        id: "l",
        harness: "claude-code",
        model: "sonnet",
        effort: "medium",
        role: "engineer",
      },
    },
  ],
};

describe("routing card", () => {
  it("types out exactly the recorded plan", () => {
    expect(routeLines(turn).map((l) => [l.key, l.value])).toEqual([
      ["router", "granite4:micro (Ollama)"],
      ["task", "edit"],
      ["planner", "qwen3:1.7b · local — Plan the tests"],
      ["lead", "sonnet · medium · Claude Code"],
      ["why", "Multi-file change"],
    ]);
  });

  it("formats elapsed time compactly", () => {
    expect(elapsed(4_200)).toBe("4s");
    expect(elapsed(185_000)).toBe("3m 05s");
    expect(elapsed(3_720_000)).toBe("1h 02m");
  });
});

describe("agent windows", () => {
  const w = [
    { id: "p", lead: false },
    { id: "l", lead: true },
  ];
  it("gives the lead more room and collapses minimized windows", () => {
    expect(windowRows(w, {})).toBe("minmax(100px, 1fr) minmax(120px, 2fr)");
    expect(windowRows(w, { p: "min" })).toBe("auto minmax(120px, 2fr)");
  });
  it("lets one window take the panel, and drops closed ones", () => {
    expect(windowRows(w, { p: "max" })).toBe("minmax(0, 1fr) auto");
    expect(windowRows(w, { l: "closed" })).toBe("minmax(100px, 1fr)");
  });
});
