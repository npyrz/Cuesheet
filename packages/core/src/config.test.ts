import { mkdtemp, mkdir, realpath, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CONFIG_VERSION,
  ConfigError,
  ConfigTooNewError,
  DEFERRED_TABLES,
  configSearchPaths,
  isGateRef,
  isHookRef,
  loadConfig,
  loadConfigFrom,
  parseConfig,
  resolveStationWorkspaces,
} from "./config.js";
import type { HostEnv } from "./paths.js";

/** Read a fenced TOML example from its real documentation source. */
function documentedConfigBlock(file: string, heading: string): string {
  const markdown = readFileSync(
    path.resolve(fileURLToPath(import.meta.url), "../../../..", file),
    "utf8",
  );
  const marker = `\n## ${heading}`;
  const section = markdown.slice(markdown.indexOf(marker));
  const match = /```toml\n([\s\S]*?)```/.exec(section);
  if (!match?.[1])
    throw new Error(`no toml block under ## ${heading} in ${file}`);
  return match[1];
}

describe("the reference config example", () => {
  // The full schema example moved out of the landing-page README so the README
  // can stay readable. Reading the reference directly keeps the original
  // contract: the documented example and the parser cannot drift apart.
  const loaded = parseConfig(
    documentedConfigBlock("docs/REFERENCE.md", "Configuration"),
    "docs/REFERENCE.md",
  );

  it("parses to a typed object", () => {
    expect(loaded.config.desk.name).toBe("api-team");
    expect(loaded.config.station.map((s) => s.id)).toEqual([
      "opus",
      "codex-review",
      "backup-engineer",
      "local-worker",
    ]);

    const opus = loaded.config.station[0];
    expect(opus).toMatchObject({
      harness: "claude-code",
      role: "engineer",
      model: "opus",
      workspace: "~/code/api",
      paths: ["src/**", "tests/**"],
      deny: ["**/*.env", "infra/**", ".git/**"],
    });
  });

  it("keeps Station, hook and gate cues in one ordered list", () => {
    const ship = loaded.config.cuesheet["ship"];
    // Step 61 put a hook between the engineer and the reviewer, so a formatter
    // runs before the review reads the code.
    expect(ship?.cues).toHaveLength(5);
    expect(ship?.cues.map(isGateRef)).toEqual([
      false,
      false,
      false,
      true,
      false,
    ]);
    expect(ship?.cues.map(isHookRef)).toEqual([
      false,
      true,
      false,
      false,
      false,
    ]);
    expect(ship?.cues[1]).toEqual({ hook: "format" });
    expect(ship?.cues[2]).toMatchObject({
      station: "codex-review",
      action: "review",
      mode: "adversarial",
    });
    expect(ship?.cues[3]).toEqual({ gate: "default" });
  });

  it("warns about every table it does not implement, and keeps them verbatim", () => {
    const warned = new Set(
      loaded.warnings.map((w) => w.table).filter((t): t is string => !!t),
    );
    for (const table of Object.keys(DEFERRED_TABLES)) {
      expect(warned, table).toContain(table);
      expect(loaded.deferred, table).toHaveProperty(table);
    }
  });

  it("does not discard deferred config it warned about", () => {
    // A UI-driven rewrite that dropped these would eat the user's Gates.
    expect(loaded.deferred["remote"]).toMatchObject({ tailnet: true });
    expect(loaded.deferred["oncall"]).toBeDefined();
  });

  it("parses `[limits]`, which stopped being deferred in Step 38", () => {
    // It was in `deferred` until the pre-run check needed to read it. A table
    // moving from parsed-and-ignored to parsed-and-live is exactly the
    // migration `deferred` exists to make safe.
    expect(loaded.deferred["limits"]).toBeUndefined();
    expect(loaded.config.limits).toMatchObject({
      warn_at: 0.85,
      block_at: 0.97,
      when_capped: { opus: "backup-engineer" },
    });
  });

  it("defaults Commons captures to the approval inbox", () => {
    expect(loaded.deferred["commons"]).toBeUndefined();
    expect(loaded.config.commons.approval).toBe("inbox");
    expect(
      loaded.warnings.some(
        ({ table, message }) =>
          table === "commons" &&
          message.includes("preserved but not implemented"),
      ),
    ).toBe(true);
  });

  it("parses the gate the ship cuesheet references", () => {
    // This used to assert the opposite — that the gate cue was flagged as not
    // yet executable. Gates run now, so the README's example is live, and the
    // only thing worth warning about is a cue naming a gate that is missing.
    expect(loaded.config.gate["default"]).toMatchObject({
      require: "1-of-1",
      distinct_vendors: 2,
      blocking: ["security", "correctness"],
      skip_if_diff_under: 20,
    });
    const messages = loaded.warnings.map((w) => w.message);
    expect(messages.some((m) => m.includes("unknown gate"))).toBe(false);
  });

  it("warns about a cue naming a gate that does not exist", () => {
    // Silence here would be the worst possible failure for a safety check:
    // the cue would read as satisfied because nothing ran.
    const { warnings } = parseConfig(`
[[station]]
id = "opus"
harness = "claude-code"
role = "engineer"
workspace = "/tmp/api"

[cuesheet.ship]
cues = [{ station = "opus", action = "implement" }, { gate = "nope" }]
`);
    expect(
      warnings.some((w) => w.message.includes('unknown gate "nope"')),
    ).toBe(true);
  });
});

describe("the README's compact config example", () => {
  it("configures the documented workspace permissions for chat routing", () => {
    const loaded = parseConfig(
      documentedConfigBlock("README.md", "Configuration"),
      "README.md",
    );
    expect(loaded.config.station).toMatchObject([
      { id: "builder", role: "engineer", paths: ["src/**", "tests/**"] },
    ]);
    expect(
      loaded.warnings.filter(({ table }) =>
        ["station", "cuesheet", "gate"].includes(table ?? ""),
      ),
    ).toEqual([]);
  });
});

describe("cue options", () => {
  it("preserves unknown cue keys rather than silently dropping them", () => {
    // `require_failing_test` is in the README's On-Call cuesheet. Zod strips
    // unknown keys by default, which would discard it without a word.
    const { config } = parseConfig(`
[cuesheet.hotfix]
cues = [{ station = "opus", action = "patch", require_failing_test = true }]
`);
    expect(config.cuesheet["hotfix"]?.cues[0]).toMatchObject({
      station: "opus",
      action: "patch",
      require_failing_test: true,
    });
  });
});

describe("validation", () => {
  it("requires an explicit valid Commons approval policy", () => {
    expect(parseConfig("").config.commons.approval).toBe("inbox");
    expect(
      parseConfig('[commons]\napproval = "auto"').config.commons.approval,
    ).toBe("auto");
    expect(() => parseConfig('[commons]\napproval = "always"')).toThrow(
      /commons\.approval/,
    );
  });

  it("rejects an unknown role, naming the field", () => {
    const bad = `
[[station]]
id = "x"
harness = "claude-code"
role = "architect"
`;
    expect(() => parseConfig(bad, "cuesheet.toml")).toThrow(ConfigError);
    expect(() => parseConfig(bad, "cuesheet.toml")).toThrow(/station\.0\.role/);
  });

  it("rejects malformed TOML with the source path attached", () => {
    try {
      parseConfig("[[station]\nid = 1", "/tmp/cuesheet.toml");
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).sourcePath).toBe("/tmp/cuesheet.toml");
    }
  });

  it("warns, rather than fails, on a station with no workspace", () => {
    const { config, warnings } = parseConfig(`
[[station]]
id = "codex"
harness = "codex"
role = "reviewer"
`);
    expect(config.station).toHaveLength(1);
    expect(warnings.some((w) => w.message.includes("no workspace"))).toBe(true);
  });

  it("warns when a cuesheet names a station that does not exist", () => {
    const { warnings } = parseConfig(`
[cuesheet.ship]
cues = [{ station = "ghost", action = "implement" }]
`);
    expect(
      warnings.some((w) => w.message.includes('unknown station "ghost"')),
    ).toBe(true);
  });

  it("warns on a table that is not a Cuesheet table at all", () => {
    const { warnings } = parseConfig(`[nonsense]\nx = 1`);
    const warning = warnings.find((w) => w.table === "nonsense");
    expect(warning?.message).toMatch(/not a Cuesheet config table/);
  });
});

describe("resolution order", () => {
  const win: HostEnv = { platform: "win32", homedir: "C:\\Users\\noah" };

  it("prefers the project file, then the user file", () => {
    expect(configSearchPaths("C:\\code\\api", win)).toEqual([
      "C:\\code\\api\\cuesheet.toml",
      "C:\\Users\\noah\\.cuesheet\\cuesheet.toml",
    ]);
  });

  it("falls back to built-in defaults with a warning when nothing exists", async () => {
    const empty = await mkdtemp(path.join(tmpdir(), "cuesheet-cfg-"));
    const home = await mkdtemp(path.join(tmpdir(), "cuesheet-home-"));
    const loaded = await loadConfig(empty, {
      platform: process.platform,
      homedir: home,
    });

    expect(loaded.sourcePath).toBeNull();
    expect(loaded.config.station).toEqual([]);
    expect(loaded.warnings[0]?.message).toMatch(/using defaults/);
  });

  it("loads the project file over the user file", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "cuesheet-cfg-"));
    const home = await mkdtemp(path.join(tmpdir(), "cuesheet-home-"));
    await mkdir(path.join(home, ".cuesheet"), { recursive: true });
    await writeFile(
      path.join(home, ".cuesheet", "cuesheet.toml"),
      `[desk]\nname = "user"\n`,
    );
    await writeFile(
      path.join(cwd, "cuesheet.toml"),
      `[desk]\nname = "project"\n`,
    );

    const loaded = await loadConfig(cwd, {
      platform: process.platform,
      homedir: home,
    });
    expect(loaded.config.desk.name).toBe("project");
    expect(loaded.sourcePath).toBe(path.join(cwd, "cuesheet.toml"));
  });

  it("falls through to the user file when there is no project file", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "cuesheet-cfg-"));
    const home = await mkdtemp(path.join(tmpdir(), "cuesheet-home-"));
    await mkdir(path.join(home, ".cuesheet"), { recursive: true });
    await writeFile(
      path.join(home, ".cuesheet", "cuesheet.toml"),
      `[desk]\nname = "user"\n`,
    );

    const loaded = await loadConfig(cwd, {
      platform: process.platform,
      homedir: home,
    });
    expect(loaded.config.desk.name).toBe("user");
  });
});

describe("Station workspace resolution (Step 64)", () => {
  const stations = `
[[station]]
id = "here"
harness = "mock"
role = "engineer"
workspace = "."

[[station]]
id = "nested"
harness = "mock"
role = "engineer"
workspace = "packages/api"

[[station]]
id = "tilde"
harness = "mock"
role = "engineer"
workspace = "~/code/other"

[[station]]
id = "absolute"
harness = "mock"
role = "engineer"
workspace = "/srv/elsewhere/./x"

[[station]]
id = "unbound"
harness = "mock"
role = "engineer"
`;

  function workspaces(loaded: ReturnType<typeof parseConfig>) {
    return Object.fromEntries(
      loaded.config.station.map((s) => [s.id, s.workspace]),
    );
  }

  it("resolves relative paths against the base and leaves others verbatim", () => {
    const posix: HostEnv = { platform: "linux", homedir: "/home/noah" };
    const loaded = resolveStationWorkspaces(
      parseConfig(stations),
      "/work/web",
      posix,
    );
    expect(workspaces(loaded)).toEqual({
      here: "/work/web",
      nested: "/work/web/packages/api",
      // Verbatim, not expanded or normalized: every consumer already expands
      // `~`, and the published profiles record the `/stations` answer as
      // written.
      tilde: "~/code/other",
      absolute: "/srv/elsewhere/./x",
      unbound: undefined,
    });
  });

  it("uses Windows semantics when the host is Windows", () => {
    const win: HostEnv = { platform: "win32", homedir: "C:\\Users\\noah" };
    const loaded = resolveStationWorkspaces(
      parseConfig(
        stations +
          `\n[[station]]\nid = "drive"\nharness = "mock"\nrole = "engineer"\nworkspace = "D:\\\\repo"\n` +
          `\n[[station]]\nid = "backslash-tilde"\nharness = "mock"\nrole = "engineer"\nworkspace = "~\\\\code"\n`,
      ),
      "C:\\work\\web",
      win,
    );
    expect(workspaces(loaded)).toMatchObject({
      here: "C:\\work\\web",
      nested: "C:\\work\\web\\packages\\api",
      tilde: "~/code/other",
      // Rooted on the current drive is absolute to `path.win32`, so it is
      // the operator's own choice, not something to re-root at the project.
      absolute: "/srv/elsewhere/./x",
      drive: "D:\\repo",
      "backslash-tilde": "~\\code",
    });
  });

  it("does not rewrite the parsed config or the file it came from", async () => {
    const parsed = parseConfig(stations);
    resolveStationWorkspaces(parsed, "/work/web", {
      platform: "linux",
      homedir: "/home/noah",
    });
    expect(parsed.config.station[0]?.workspace).toBe(".");
  });

  it("resolves a registry-stored config against the project root, not its own directory", async () => {
    const home = await realpath(
      await mkdtemp(path.join(tmpdir(), "cuesheet-home-")),
    );
    const root = path.join(home, "repo");
    const stored = path.join(home, ".cuesheet", "projects", "repo-abc123");
    await mkdir(root, { recursive: true });
    await mkdir(stored, { recursive: true });
    await writeFile(
      path.join(stored, "cuesheet.toml"),
      `[[station]]\nid = "a"\nharness = "mock"\nrole = "engineer"\nworkspace = "."\n`,
    );

    const loaded = await loadConfigFrom(
      [path.join(root, "cuesheet.toml"), path.join(stored, "cuesheet.toml")],
      root,
      { platform: process.platform, homedir: home },
    );

    expect(loaded.sourcePath).toBe(path.join(stored, "cuesheet.toml"));
    expect(loaded.config.station[0]?.workspace).toBe(root);
  });
});

describe("a UTF-8 BOM", () => {
  const BOM = "\uFEFF";

  it("does not stop a config parsing", () => {
    // Found on Windows, by writing a config the way Windows writes files.
    // Notepad adds a BOM when it saves UTF-8, and so does PowerShell 5.1's
    // `Set-Content -Encoding utf8`. Without the strip, smol-toml reports
    // "only letter, numbers, dashes and underscores are allowed in keys" and
    // points at a `[[station]]` line that is perfectly valid — and the daemon
    // will not boot. Nothing in that message tells you to look for a BOM.
    const toml = `${BOM}[[station]]\nid = "opus"\nharness = "claude-code"\nrole = "engineer"\nworkspace = "/ws"\n`;
    const loaded = parseConfig(toml, "/cuesheet.toml");
    expect(loaded.config.station[0]?.id).toBe("opus");
  });

  it("is stripped only at the start, never mid-document", () => {
    // U+FEFF inside a string is a zero-width no-break space and belongs to
    // the user's data. Stripping every occurrence would quietly edit it.
    const toml = `${BOM}[desk]\nname = "a${BOM}b"\n`;
    const loaded = parseConfig(toml, "/cuesheet.toml");
    expect(loaded.config.desk?.name).toBe(`a${BOM}b`);
  });
});

describe("the config version", () => {
  const station = `[[station]]\nid = "opus"\nharness = "claude-code"\nrole = "engineer"\nworkspace = "/ws"\n`;

  it("treats an absent version as the format every released build wrote", () => {
    const loaded = parseConfig(station);
    expect(loaded.config.station).toHaveLength(1);
    expect(loaded.warnings).toEqual([]);
  });

  it("accepts the current version without calling it an unknown table", () => {
    const loaded = parseConfig(
      `version = ${String(CONFIG_VERSION)}\n${station}`,
    );
    expect(loaded.config.station).toHaveLength(1);
    expect(loaded.warnings).toEqual([]);
    expect(loaded.deferred).toEqual({});
  });

  it("refuses a config written by a newer build, and says that is what it is", () => {
    const text = `version = ${String(CONFIG_VERSION + 1)}\n${station}`;
    expect(() => parseConfig(text, "/p/cuesheet.toml")).toThrow(
      ConfigTooNewError,
    );
    expect(() => parseConfig(text, "/p/cuesheet.toml")).toThrow(
      /newer version of Cuesheet/,
    );
  });

  it("refuses for being newer before the schema can refuse for anything else", () => {
    // A newer format will contain things this build cannot validate. The
    // operator needs "upgrade", not a list of fields that look like typos.
    const text = `version = ${String(CONFIG_VERSION + 1)}\n[[station]]\nid = "x"\nrole = "from-the-future"\n`;
    expect(() => parseConfig(text)).toThrow(ConfigTooNewError);
  });

  it.each(["0", "1.5", '"1"', "-1"])(
    "rejects version = %s as malformed rather than too new",
    (value) => {
      let caught: unknown;
      try {
        parseConfig(`version = ${value}\n${station}`);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ConfigError);
      expect(caught).not.toBeInstanceOf(ConfigTooNewError);
    },
  );
});

describe("hook cues (Step 61)", () => {
  const station = `
[[station]]
id = "opus"
harness = "claude-code"
role = "engineer"
workspace = "/tmp/api"
`;

  it("parses a hook table with its defaults, and the cue that names it", () => {
    const { config, warnings } = parseConfig(`${station}
[hook.format]
command = ["npx", "prettier", "--write", "."]

[cuesheet.ship]
cues = [{ station = "opus", action = "implement" }, { hook = "format" }]
`);
    expect(config.hook["format"]).toEqual({
      command: ["npx", "prettier", "--write", "."],
      timeout_seconds: 300,
      on_failure: "fail",
    });
    expect(config.cuesheet["ship"]?.cues[1]).toEqual({ hook: "format" });
    expect(warnings).toEqual([]);
  });

  it("refuses a command written as a string, because nothing is run through a shell", () => {
    expect(() =>
      parseConfig(`${station}
[hook.format]
command = "npx prettier --write ."
`),
    ).toThrow(ConfigError);
  });

  it("warns about a cue naming a hook that does not exist", () => {
    const { warnings } = parseConfig(`${station}
[cuesheet.ship]
cues = [{ station = "opus", action = "implement" }, { hook = "nope" }]
`);
    expect(
      warnings.some((w) => w.message.includes('unknown hook "nope"')),
    ).toBe(true);
    // And does not mistake it for a Station cue.
    expect(warnings.some((w) => w.message.includes("unknown station"))).toBe(
      false,
    );
  });
});
