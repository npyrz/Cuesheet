import { describe, expect, it } from "vitest";
import {
  emptyHistory,
  localUrls,
  parseAddress,
  refusedOrigin,
  step,
  visit,
} from "./browser.js";
import {
  apply,
  blankScreen,
  remember,
  shortCwd,
  stripAnsi,
  type TerminalEvent,
} from "./terminal.js";
import {
  clampSide,
  clampTerminal,
  DEFAULT_PANES,
  shortcutLabel,
  paneShortcut,
  parsePanes,
  toggleSide,
} from "./panes.js";

describe("browser address bar", () => {
  it("treats a bare local host as plain http", () => {
    expect(parseAddress("localhost:5173")).toEqual({
      ok: true,
      url: "http://localhost:5173/",
    });
    expect(parseAddress("127.0.0.1:8080/app?x=1")).toEqual({
      ok: true,
      url: "http://127.0.0.1:8080/app?x=1",
    });
    expect(parseAddress("0.0.0.0:3000")).toEqual({
      ok: true,
      url: "http://localhost:3000/",
    });
  });

  it("assumes https for a public domain and keeps explicit schemes", () => {
    expect(parseAddress("example.com/docs")).toEqual({
      ok: true,
      url: "https://example.com/docs",
    });
    expect(parseAddress("http://example.com")).toEqual({
      ok: true,
      url: "http://example.com/",
    });
  });

  it("refuses schemes that are not web pages, and plain words", () => {
    for (const bad of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,hi",
      "ftp://x.test",
      "hello world",
      "dashboard",
      "",
    ])
      expect(parseAddress(bad).ok).toBe(false);
  });

  it("refuses to frame the Desk's own origins", () => {
    expect(
      refusedOrigin(
        "http://127.0.0.1:7373/api/x",
        "file://",
        "http://127.0.0.1:7373",
      ),
    ).not.toBe(null);
    expect(
      refusedOrigin("http://localhost:5173/", "http://localhost:5173", ""),
    ).not.toBe(null);
    expect(
      refusedOrigin(
        "http://localhost:3000/",
        "http://localhost:5173",
        "http://127.0.0.1:7373",
      ),
    ).toBe(null);
  });

  it("finds local servers in terminal output, newest first", () => {
    expect(
      localUrls([
        "  ➜  Local:   http://localhost:5173/",
        "listening on http://0.0.0.0:3000.",
        "docs at https://vitejs.dev",
        "again http://localhost:5173/",
      ]),
    ).toEqual(["http://localhost:5173/", "http://localhost:3000/"]);
  });

  it("keeps its own back/forward stack", () => {
    let h = visit(emptyHistory, "http://a/");
    h = visit(h, "http://b/");
    h = visit(h, "http://b/");
    expect(h.entries).toEqual(["http://a/", "http://b/"]);
    h = step(h, -1);
    expect(h.entries[h.index]).toBe("http://a/");
    expect(step(h, -1)).toBe(h);
    h = visit(h, "http://c/");
    expect(h.entries).toEqual(["http://a/", "http://c/"]);
  });
});

describe("terminal screen", () => {
  const events: TerminalEvent[] = [
    { seq: 1, type: "start", command: "npm test", cwd: "/w/app" },
    { seq: 2, type: "output", stream: "stdout", text: "\u001b[32mok\u001b[0m" },
    { seq: 3, type: "output", stream: "stderr", text: "warn" },
    { seq: 4, type: "exit", code: 1, cwd: "/w/app", stopped: false, ms: 1500 },
  ];

  it("folds events into lines and tracks what is running", () => {
    const mid = events.slice(0, 2).reduce(apply, blankScreen);
    expect(mid.running).toBe("npm test");
    const done = events.reduce(apply, blankScreen);
    expect(done.running).toBe(null);
    expect(done.lines.map((l) => [l.kind, l.text])).toEqual([
      ["cmd", "npm test"],
      ["out", "ok"],
      ["err", "warn"],
      ["exit", "exit 1 · 1.5s"],
    ]);
  });

  it("ignores a replayed backlog", () => {
    const once = events.reduce(apply, blankScreen);
    expect(events.reduce(apply, once)).toBe(once);
  });

  it("does not print a line for a clean exit", () => {
    const s = apply(blankScreen, {
      seq: 1,
      type: "exit",
      code: 0,
      cwd: "/w",
      stopped: false,
      ms: 5,
    });
    expect(s.lines).toEqual([]);
    expect(s.cwd).toBe("/w");
  });

  it("strips colour and keeps the last frame of a progress bar", () => {
    expect(stripAnsi("\u001b[1mbold\u001b[22m")).toBe("bold");
    expect(stripAnsi("10%\r50%\r100%")).toBe("100%");
    expect(stripAnsi("\u001b]0;title\u0007text")).toBe("text");
  });

  it("shortens a cwd and remembers commands without repeats", () => {
    expect(shortCwd("C:\\Users\\me\\proj")).toBe("proj");
    expect(shortCwd("/home/me/proj/")).toBe("proj");
    expect(remember(remember(["a"], "b"), "b")).toEqual(["a", "b"]);
    expect(remember(["a"], "  ")).toEqual(["a"]);
  });
});

describe("pane layout", () => {
  it("falls back to defaults for anything it cannot read", () => {
    expect(parsePanes(null)).toEqual(DEFAULT_PANES);
    expect(parsePanes("{nope")).toEqual(DEFAULT_PANES);
    expect(parsePanes('"str"')).toEqual(DEFAULT_PANES);
    expect(parsePanes('{"side":"sideways","terminal":1}')).toEqual(
      DEFAULT_PANES,
    );
    expect(
      parsePanes('{"side":null,"terminal":true,"terminalHeight":300}'),
    ).toMatchObject({ side: null, terminal: true, terminalHeight: 300 });
  });

  it("toggles the side panel between its two tenants and off", () => {
    const p = { ...DEFAULT_PANES, side: "agents" as const };
    expect(toggleSide(p, "agents").side).toBe(null);
    expect(toggleSide(p, "browser").side).toBe("browser");
  });

  it("clamps drag sizes to the window", () => {
    expect(clampTerminal(10, 800)).toBe(140);
    expect(clampTerminal(9999, 800)).toBe(560);
    expect(clampSide(10, 1200)).toBe(340);
    expect(clampSide(9999, 1200)).toBe(720);
  });

  it("labels shortcuts for the platform", () => {
    expect(shortcutLabel("darwin", "b", true)).toBe("⇧⌘B");
    expect(shortcutLabel("MacIntel", "j")).toBe("⌘J");
    expect(shortcutLabel("win32", "b", true)).toBe("Ctrl+Shift+B");
    expect(shortcutLabel(undefined, "j")).toBe("Ctrl+J");
  });

  it("maps the shortcuts and nothing else", () => {
    const k = (key: string, mods: Partial<Record<string, boolean>> = {}) =>
      paneShortcut({
        key,
        ctrlKey: mods["ctrl"] ?? true,
        metaKey: false,
        shiftKey: mods["shift"] ?? false,
        altKey: false,
      });
    expect(k("j")).toBe("terminal");
    expect(k("B", { shift: true })).toBe("browser");
    expect(k("A", { shift: true })).toBe("agents");
    expect(k("b")).toBe(null);
    expect(k("j", { ctrl: false })).toBe(null);
  });
});
