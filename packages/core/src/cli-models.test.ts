import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  claudeConfiguredModel,
  codexConfiguredModel,
  readClaudeDefaultModel,
  readCodexDefaultModel,
} from "./cli-models.js";
import { hostEnv } from "./paths.js";

describe("claude default model", () => {
  it("prefers ANTHROPIC_MODEL over the settings file", () => {
    expect(
      claudeConfiguredModel({ model: "sonnet" }, { ANTHROPIC_MODEL: "opus" }),
    ).toBe("opus");
    expect(claudeConfiguredModel({ model: "sonnet" })).toBe("sonnet");
  });

  it("says nothing rather than guessing", () => {
    expect(claudeConfiguredModel(null)).toBeUndefined();
    expect(claudeConfiguredModel({ model: "  " })).toBeUndefined();
    expect(claudeConfiguredModel({ model: 4 })).toBeUndefined();
  });

  it("reads the user settings file, and survives a missing one", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "cuesheet-models-"));
    const host = { ...hostEnv(), homedir: home };
    expect(await readClaudeDefaultModel({}, host)).toBeUndefined();
    await mkdir(path.join(home, ".claude"));
    await writeFile(
      path.join(home, ".claude", "settings.json"),
      '﻿{"model":"opus"}',
    );
    expect(await readClaudeDefaultModel({}, host)).toBe("opus");
  });
});

describe("codex default model", () => {
  it("reads the top-level model", () => {
    expect(codexConfiguredModel('model = "gpt-5-codex"\n')).toBe("gpt-5-codex");
  });

  it("lets the active profile's model win", () => {
    const toml = [
      'model = "gpt-5"',
      'profile = "fast"',
      "[profiles.fast]",
      'model = "gpt-5-mini"',
    ].join("\n");
    expect(codexConfiguredModel(toml)).toBe("gpt-5-mini");
  });

  it("ignores a model that only lives in an inactive table", () => {
    expect(
      codexConfiguredModel('[profiles.other]\nmodel = "o3"\n'),
    ).toBeUndefined();
  });

  it("treats broken TOML as unconfigured, never a throw", () => {
    expect(codexConfiguredModel("model = = ")).toBeUndefined();
  });

  it("honours CODEX_HOME", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "cuesheet-codex-"));
    await writeFile(path.join(home, "config.toml"), 'model = "gpt-5"\n');
    expect(await readCodexDefaultModel({ CODEX_HOME: home })).toBe("gpt-5");
    expect(
      await readCodexDefaultModel({}, { ...hostEnv(), homedir: home }),
    ).toBeUndefined();
  });
});
