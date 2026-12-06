import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { daemonLockFile, type HostEnv } from "@cuesheet/core";
import { startDaemon, type DaemonHandle } from "@cuesheet/daemon";
import { runCli, type CliOptions } from "./index.js";

let home: string;
let projectRoot: string;
let env: HostEnv;
let daemon: DaemonHandle | null;
let output: string[];
let errors: string[];

beforeEach(async () => {
  home = await realpath(await mkdtemp(path.join(tmpdir(), "cuesheet-cli-")));
  projectRoot = path.join(home, "project");
  await mkdir(path.join(projectRoot, "nested"), { recursive: true });
  await writeFile(
    path.join(projectRoot, "cuesheet.toml"),
    [
      "[[station]]",
      'id = "builder"',
      'harness = "mock"',
      'role = "engineer"',
      'workspace = "."',
      'paths = ["**"]',
      'deny = [".git/**"]',
      "",
      "[cuesheet.ship]",
      'cues = [{ station = "builder", action = "implement" }]',
      "",
    ].join("\n"),
  );
  env = { platform: process.platform, homedir: home };
  daemon = null;
  output = [];
  errors = [];
});

afterEach(async () => {
  await daemon?.close();
  await rm(home, { recursive: true, force: true });
});

function cliOptions(cwd = projectRoot): CliOptions {
  return {
    cwd,
    env,
    output: (line) => output.push(line),
    error: (line) => errors.push(line),
  };
}

async function boot(
  extra: Parameters<typeof startDaemon>[0] = {},
): Promise<DaemonHandle> {
  daemon = await startDaemon({
    port: 0,
    cwd: home,
    env,
    writeLockFile: false,
    ...extra,
  });
  await mkdir(path.dirname(daemonLockFile(env)), { recursive: true });
  await writeFile(
    daemonLockFile(env),
    JSON.stringify({
      pid: process.pid,
      port: daemon.port,
      version: "test",
      startedAt: new Date().toISOString(),
    }),
  );
  return daemon;
}

describe("the cuesheet CLI", () => {
  it("audits current context through the daemon and multiplies the estimate by runs", async () => {
    const configPath = path.join(projectRoot, "cuesheet.toml");
    await writeFile(
      configPath,
      (await readFile(configPath, "utf8")).replace(
        'workspace = "."',
        `workspace = ${JSON.stringify(projectRoot)}`,
      ),
    );
    await writeFile(path.join(projectRoot, "CLAUDE.md"), "a".repeat(400));
    await boot({
      harnessContextFiles: () => [{ path: "CLAUDE.md", scope: "project" }],
    });
    expect(await runCli(["project", "add"], cliOptions())).toBe(0);
    output = [];
    expect(await runCli(["context", "--runs", "3"], cliOptions())).toBe(0);
    expect(output.join("\n")).toContain("100 tokens/run\t300 over 3 run(s)");
    expect(output.join("\n")).toContain("estimated");
    expect(output.join("\n")).toContain("CLAUDE.md");
    expect(errors).toEqual([]);
    expect(await runCli(["context", "--runs", "0"], cliOptions())).toBe(1);
    expect(errors.at(-1)).toContain("runs must be an integer");
    expect(await runCli(["context", "--runs", "3&other=x"], cliOptions())).toBe(
      1,
    );
    expect(errors.at(-1)).toContain("runs must be an integer");
    expect(await runCli(["run", "--runs", "3", "hi"], cliOptions())).toBe(1);
    expect(errors.at(-1)).toBe("--runs only applies to context.");
  });

  it("checks updates without selecting a project", async () => {
    daemon = await startDaemon({
      port: 0,
      cwd: home,
      env,
      writeLockFile: false,
      updates: {
        status: () => ({
          phase: "available",
          mode: "source",
          currentVersion: "test",
          message: "Release available. Run npm run update.",
        }),
        check: async () => {},
        prepareInstall: () => {},
        restart: () => {},
      },
    });
    const variables = { CUESHEET_URL: daemon.url };
    expect(await runCli(["updates"], { ...cliOptions(home), variables })).toBe(
      0,
    );
    expect(output).toEqual(["Release available. Run npm run update."]);
  });

  it("prints what always-loaded context costs, and calls it an estimate", async () => {
    // A harness that declares MOCK.md, so the audit has a file to count. The
    // default `startDaemon` knows no harness, which would report the Station
    // as unknown — true, and not what this test is about.
    daemon = await startDaemon({
      port: 0,
      cwd: home,
      env,
      writeLockFile: false,
      harnessContext: () => ({
        vendor: "cuesheet",
        contextFiles: [{ path: "MOCK.md", scope: "project" }],
      }),
    });
    await writeFile(path.join(projectRoot, "MOCK.md"), "z".repeat(4_000));
    const variables = { CUESHEET_URL: daemon.url };
    expect(
      await runCli(["project", "add", projectRoot], {
        ...cliOptions(home),
        variables,
      }),
    ).toBe(0);
    output.length = 0;

    expect(
      await runCli(["context"], { ...cliOptions(projectRoot), variables }),
    ).toBe(0);
    expect(output[0]).toBe(
      "Context per run: about 1,000 tokens across 1 Station (estimated).",
    );
    // Nothing has run, so nothing is priced — said, not printed as $0.00.
    expect(output[1]).toBe(
      "Price per run: unknown — no price reported for builder.",
    );
    expect(output).toContain("MOCK.md\t1,000\t0\t1,000\tbuilder");
  });

  it("starts an ordinary prompt in a durable routed chat and omits the demo provider", async () => {
    const d = await boot({
      knownHarnesses: () => ["mock", "codex"],
      prober: async (harness) => ({ harness, installed: true, authed: true }),
    });
    expect(await runCli(["project", "add"], cliOptions())).toBe(0);
    const id = output[0]!.split("\t")[0];
    output.length = 0;
    expect(await runCli(["models"], cliOptions())).toBe(0);
    expect(output).toEqual(["codex\tcodex\tengineer"]);
    output.length = 0;
    expect(await runCli(["run", "Say hello"], cliOptions())).toBe(0);
    const runId = output[0]!.split(" ")[1];
    const res = await fetch(d.url + "/projects/" + id + "/chats");
    expect(await res.json()).toMatchObject([{ latest: runId }]);
  });

  it("passes a Solo model selection to the daemon and surfaces a refused pin", async () => {
    const d = await boot({
      knownHarnesses: () => ["codex", "claude-code"],
      prober: async (harness) => ({ harness, installed: true, authed: true }),
      askModel: async () => {
        throw Error("unexpected model router");
      },
    });
    expect(await runCli(["project", "add"], cliOptions())).toBe(0);
    const project = output[0]!.split("\t")[0];
    output.length = 0;
    expect(
      await runCli(
        ["run", "--model", "codex", "--solo", "Restyle a button"],
        cliOptions(),
      ),
    ).toBe(0);
    const id = output[0]!.split(" ")[1];
    const detail = await (
      await fetch(d.url + "/projects/" + project + "/runs/" + id)
    ).json();
    expect(detail).toMatchObject({
      run: {
        chat: { agents: [{ assignment: "lead", station: { id: "codex" } }] },
      },
    });
    expect(
      await runCli(["run", "--model", "gone", "hello"], cliOptions()),
    ).toBe(1);
    expect(errors.at(-1)).toMatch(/gone.*unavailable/);
  });
  it("requests an independent patch review through the CLI", async () => {
    const d = await boot({
      knownHarnesses: () => ["codex", "claude-code"],
      prober: async (harness) => ({ harness, installed: true, authed: true }),
    });
    expect(await runCli(["project", "add"], cliOptions())).toBe(0);
    const project = output[0]!.split("\t")[0];
    output.length = 0;
    expect(
      await runCli(
        ["run", "--review", "--model", "codex", "Fix the bug"],
        cliOptions(),
      ),
    ).toBe(0);
    const id = output[0]!.split(" ")[1];
    const detail = await (
      await fetch(d.url + "/projects/" + project + "/runs/" + id)
    ).json();
    expect(detail).toMatchObject({
      run: {
        chat: {
          review: { reviewer: { harness: "claude-code", role: "reviewer" } },
        },
      },
    });
    expect(
      await runCli(
        ["run", "--review-check", "verify", "Fix the bug"],
        cliOptions(),
      ),
    ).toBe(1);
    expect(errors.at(-1)).toMatch(/requires --review/);
  });
  it("registers a project and starts an auto-routed chat from a nested directory", async () => {
    const active = await boot({
      knownHarnesses: () => ["codex"],
      prober: async (harness) => ({ harness, installed: true, authed: true }),
    });
    expect(
      await runCli(["project", "add", projectRoot], cliOptions(home)),
    ).toBe(0);
    const id = output[0]?.split("\t")[0];
    expect(id).toBeTruthy();

    output.length = 0;
    expect(
      await runCli(["stations"], cliOptions(path.join(projectRoot, "nested"))),
    ).toBe(0);
    expect(output).toContain("builder\tengineer\tmock");
    expect(output.some((line) => line.includes("cuesheet ship"))).toBe(true);

    output.length = 0;
    expect(
      await runCli(
        ["run", "Please implement the change"],
        cliOptions(path.join(projectRoot, "nested")),
      ),
    ).toBe(0);
    const runId = output[0]?.match(/^Queued (\S+)/)?.[1];
    expect(runId).toBeTruthy();
    const detail = await fetch(`${active.url}/projects/${id}/runs/${runId}`);
    expect(detail.status).toBe(200);
    expect(
      (await detail.json()) as { run: { cuesheetId: string; prompt: string } },
    ).toMatchObject({
      run: {
        chat: { reason: "Workspace edits" },
        prompt: "Please implement the change",
      },
    });

    output.length = 0;
    expect(
      await runCli(
        ["show", runId ?? "", "--project", id ?? ""],
        cliOptions(home),
      ),
    ).toBe(0);
    expect(
      JSON.parse(output[0] ?? "{}") as { run: { id: string } },
    ).toMatchObject({
      run: { id: runId },
    });

    output.length = 0;
    expect(
      await runCli(["runs", "--project", id ?? ""], cliOptions(home)),
    ).toBe(0);
    expect(output.some((line) => line.startsWith(runId ?? "absent"))).toBe(
      true,
    );

    output.length = 0;
    expect(
      await runCli(
        ["stop", runId ?? "", "--project", id ?? ""],
        cliOptions(home),
      ),
    ).toBe(0);
    expect(output[0]).toContain(runId);
    expect(errors).toEqual([]);
  });

  it("reports a stale daemon and an unregistered directory clearly", async () => {
    expect(await runCli(["projects"], cliOptions())).toBe(1);
    expect(errors[0]).toMatch(/Start it with/);

    await boot();
    errors.length = 0;
    expect(await runCli(["runs"], cliOptions(projectRoot))).toBe(1);
    expect(errors[0]).toMatch(/No registered project contains/);
    expect(await readFile(daemonLockFile(env), "utf8")).toContain("port");
  });

  it("rejects unsupported flags before contacting the daemon", async () => {
    expect(
      await runCli(
        ["run", "--engineer", "builder", "Do work"],
        cliOptions(projectRoot),
      ),
    ).toBe(1);
    expect(errors[0]).toContain("Unknown option --engineer");
  });

  it("relays Claude Code's status-line usage without a daemon", async () => {
    // No daemon is running, and the status line must still answer.
    const resets = Math.floor(Date.now() / 1000) + 3600;
    const payload = JSON.stringify({
      session_id: "s",
      rate_limits: {
        five_hour: { used_percentage: 12, resets_at: resets },
        seven_day: { used_percentage: 40, resets_at: resets },
      },
    });
    expect(
      await runCli(["statusline"], {
        ...cliOptions(),
        stdin: async () => payload,
      }),
    ).toBe(0);
    expect(output.at(-1)).toBe("5h 12% · 7d 40%");
    const stored = await readFile(
      path.join(home, ".cuesheet", "usage", "claude-code.json"),
      "utf8",
    );
    expect(stored).not.toContain("session_id");

    // Garbage on stdin keeps the last reading and still exits cleanly.
    expect(
      await runCli(["statusline"], {
        ...cliOptions(),
        stdin: async () => "not json",
      }),
    ).toBe(0);
    expect(output.at(-1)).toBe("5h 12% · 7d 40%");
    expect(errors).toEqual([]);
  });

  it("rejects --check anywhere but rewind, before contacting the daemon", async () => {
    // No daemon is running: the refusal has to come from the parser.
    expect(await runCli(["runs", "--check"], cliOptions(projectRoot))).toBe(1);
    expect(errors[0]).toBe("--check only applies to rewind.");
  });

  it("passes a rewind refusal through in the daemon's words, and exits 1", async () => {
    // This daemon's default executor writes nothing and records no change,
    // which is the refusal every pre-Step-60 run also gets.
    const active = await boot();
    expect(
      await runCli(["project", "add", projectRoot], cliOptions(home)),
    ).toBe(0);
    const id = output[0]?.split("\t")[0] ?? "";
    const response = await fetch(`${active.url}/projects/${id}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "nothing" }),
    });
    const { runId } = (await response.json()) as { runId: string };
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const detail = (await (
        await fetch(`${active.url}/projects/${id}/runs/${runId}`)
      ).json()) as { run: { finishedAt?: string } };
      if (detail.run.finishedAt) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    expect(
      await runCli(["rewind", runId, "--check"], cliOptions(projectRoot)),
    ).toBe(1);
    expect(errors.at(-1)).toContain("did not record a change of its own");
  });
});
