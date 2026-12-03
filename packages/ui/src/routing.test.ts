import { describe, expect, it } from "vitest";
import type { ChatTurn } from "@cuesheet/core";
import {
  defaultModelsOf,
  elapsed,
  routeLines,
  seatLabel,
  seatModel,
  windowRows,
} from "./routing.js";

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

  it("names the CLI's default model instead of repeating the provider", () => {
    const seat = {
      id: "codex",
      harness: "codex",
      role: "engineer",
    } as const;
    expect(seatModel(seat, { codex: "gpt-5-codex" })).toBe("gpt-5-codex");
    expect(seatModel(seat)).toBe("default model");
    // A seat's own model always wins over the probed default.
    expect(seatModel({ ...seat, model: "o3" }, { codex: "gpt-5-codex" })).toBe(
      "o3",
    );
    expect(seatLabel({ ...seat, effort: "high" }, { codex: "gpt-5" })).toBe(
      "gpt-5 · high",
    );
    // A label that stands alone still names the provider when nothing is known.
    expect(seatLabel(seat)).toBe("Codex");
  });

  it("reads defaults from the stations probe", () => {
    const known = defaultModelsOf([
      { harness: "claude-code", defaultModel: "claude-opus-5-5" },
      { harness: "codex" },
    ]);
    expect(known).toEqual({ "claude-code": "claude-opus-5-5" });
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
