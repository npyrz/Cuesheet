/**
 * Step 64: a relative `workspace` means the project root, wherever the config
 * lives and wherever the daemon was started.
 *
 * The 2026-10-06 audit reproduced the defect this guards: project B's
 * `workspace = "."` stayed relative, and the leashed facade resolved it
 * against the daemon's own directory. The README's sample config therefore
 * pointed agents at whatever checkout launched `cuesheetd`. The repo-map
 * suite once wrote into the Cuesheet checkout running it for the same reason.
 *
 * The daemon's directory here is a disposable folder, not the checkout, so a
 * regression lands somewhere this test can see and delete instead of in the
 * developer's working tree.
 */
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createProjectRegistry,
  projectConfigFile,
  type HostEnv,
  type Project,
} from "@cuesheet/core";
import { MOCK_OUTPUT_FILE } from "@cuesheet/harness";
import { startDaemon, type DaemonHandle } from "./server.js";
import { harnessRuntime } from "./runtime.js";

vi.setConfig({ testTimeout: 30_000 });

let home: string;
let env: HostEnv;
let daemonCwd: string;
let originalCwd: string;
let daemon: DaemonHandle | null;
let registry: ReturnType<typeof createProjectRegistry>;

beforeEach(async () => {
  home = await realpath(await mkdtemp(path.join(tmpdir(), "cuesheet-wsroot-")));
  env = { platform: process.platform, homedir: home };
  daemonCwd = path.join(home, "daemon-cwd");
  await mkdir(daemonCwd);
  registry = createProjectRegistry({ env });
  daemon = null;
  originalCwd = process.cwd();
  // The defect resolved against `process.cwd()`, not the `cwd` option, so
  // the process itself has to stand somewhere disposable.
  process.chdir(daemonCwd);
});

afterEach(async () => {
  process.chdir(originalCwd);
  await daemon?.close();
  await rm(home, { recursive: true, force: true });
});

const STATION = [
  "[[station]]",
  'id = "maker"',
  'harness = "mock"',
  'role = "engineer"',
  'workspace = "."',
  'paths = ["**"]',
  "",
].join("\n");

async function start(): Promise<string> {
  const { createMockHarness, createHarnessRegistry } =
    await import("@cuesheet/harness");
  daemon = await startDaemon({
    port: 0,
    env,
    cwd: daemonCwd,
    writeLockFile: false,
    projectRegistry: registry,
    ...harnessRuntime({
      registry: createHarnessRegistry([createMockHarness({ standby: false })]),
    }),
  });
  return daemon.url;
}

async function runAndWait(base: string): Promise<{ workspace: string }> {
  const response = await fetch(`${base}/runs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: "touch something" }),
  });
  expect(response.status).toBe(202);
  const { runId } = (await response.json()) as { runId: string };
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const detail = await fetch(`${base}/runs/${runId}`);
    const stored = (await detail.json()) as {
      run: { finishedAt?: string; status: string; workspace: string };
    };
    if (stored.run.finishedAt) {
      expect(stored.run.status).toBe("done");
      return stored.run;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Run ${runId} never finished`);
}

async function exists(file: string): Promise<boolean> {
  return access(file).then(
    () => true,
    () => false,
  );
}

it('runs each project\'s `workspace = "."` in its own root, from either config location', async () => {
  const repoLocalRoot = path.join(home, "repo-local");
  const storedRoot = path.join(home, "registry-stored");
  await Promise.all([mkdir(repoLocalRoot), mkdir(storedRoot)]);
  const repoLocal: Project = await registry.open(repoLocalRoot);
  const stored: Project = await registry.open(storedRoot);

  // One committed beside the code, one private under `~/.cuesheet/projects`
  // — the two locations the loader searches, which must mean the same thing.
  await writeFile(path.join(repoLocalRoot, "cuesheet.toml"), STATION, "utf8");
  const privateConfig = projectConfigFile(stored.id, env);
  await mkdir(path.dirname(privateConfig), { recursive: true });
  await writeFile(privateConfig, STATION, "utf8");

  const base = await start();
  const first = await runAndWait(`${base}/projects/${repoLocal.id}`);
  const second = await runAndWait(`${base}/projects/${stored.id}`);

  expect(first.workspace).toBe(repoLocalRoot);
  expect(second.workspace).toBe(storedRoot);
  expect(await exists(path.join(repoLocalRoot, MOCK_OUTPUT_FILE))).toBe(true);
  expect(await exists(path.join(storedRoot, MOCK_OUTPUT_FILE))).toBe(true);
  // Nowhere else: not the daemon's directory, and not beside the private
  // config, which is Cuesheet's state rather than anybody's code.
  expect(await exists(path.join(daemonCwd, MOCK_OUTPUT_FILE))).toBe(false);
  expect(
    await exists(path.join(path.dirname(privateConfig), MOCK_OUTPUT_FILE)),
  ).toBe(false);
  // And each project's own file came from its own run.
  expect(
    await readFile(path.join(repoLocalRoot, MOCK_OUTPUT_FILE), "utf8"),
  ).not.toBe("");
});

it("validates a new Station's relative workspace against the project root", async () => {
  const root = path.join(home, "project");
  await mkdir(path.join(root, "packages", "api"), { recursive: true });
  const project = await registry.open(root);
  const base = `${await start()}/projects/${project.id}`;

  // Exists under the project and not under the daemon's directory, so the
  // old check against `process.cwd()` refused it.
  const added = await fetch(`${base}/stations`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: "api",
      harness: "mock",
      role: "engineer",
      workspace: "packages/api",
    }),
  });
  expect(added.status).toBeLessThan(300);

  // The file keeps what the operator typed; only the loaded value resolves.
  const written = await readFile(projectConfigFile(project.id, env), "utf8");
  expect(written).toContain('workspace = "packages/api"');
  const listed = (await (await fetch(`${base}/stations`)).json()) as {
    stations: { station: { id: string; workspace?: string } }[];
  };
  expect(
    listed.stations.find((view) => view.station.id === "api")?.station
      .workspace,
  ).toBe(path.join(root, "packages", "api"));

  // And the inverse: exists under the daemon's directory, not the project.
  await mkdir(path.join(daemonCwd, "only-here"));
  const refused = await fetch(`${base}/stations`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: "stray",
      harness: "mock",
      role: "engineer",
      workspace: "only-here",
    }),
  });
  expect(refused.status).toBe(400);
  expect(((await refused.json()) as { error: string }).error).toContain(
    path.join(root, "only-here"),
  );
});
