/**
 * The CLI is an HTTP client of cuesheetd. It selects a registered project
 * from the working directory, but the daemon owns every operation.
 */
import { readFile, realpath } from "node:fs/promises";
import nodePath from "node:path";
import {
  claudeUsageFile,
  type ContextLoadAudit,
  daemonLockFile,
  describeClaudeUsage,
  hostEnv,
  readClaudeUsage,
  recordClaudeStatusline,
  type ContextAudit,
  type HostEnv,
  type ListedProject,
  type Run,
} from "@cuesheet/core";

export interface CliOptions {
  cwd?: string;
  env?: HostEnv;
  variables?: NodeJS.ProcessEnv;
  output?: (line: string) => void;
  error?: (line: string) => void;
  fetcher?: typeof fetch;
  /** `statusline` reads Claude Code's JSON from here; tests supply it. */
  stdin?: () => Promise<string>;
}

class CliError extends Error {}

const HELP = `Usage: cuesheet <command> [options]

Commands:
  updates                          Check for a published Cuesheet release
  projects                         List registered projects
  project add [path]               Register a project (default: current directory)
  context [--project ID] [--runs N] Estimate context; --runs N adds cuesheet details
  models [--project ID]            List ready models for chat
  stations [--project ID]          List configured Stations and named workflows
  run [--project ID] [--solo | --review [--review-check NAME]] [--model ID] <prompt...>
                                   Start a chat; use models to list lead IDs
  runs [--project ID]              List recent runs
  patch <run-id> [--project ID]    Print the archived review patch
  apply <run-id> [--project ID]    Apply the approved candidate to the working copy
  show <run-id> [--project ID]     Show a run record
  stop <run-id> [--project ID]     Stop a queued or active run
  rewind <run-id> [--check] [--project ID]
                                   Undo a finished run's own changes; --check
                                   only reports whether it would apply
  answer <standby-id> <go|no>      Answer a waiting Gate
  statusline                       Claude Code status-line command: records
                                   plan usage for the Desk (needs no daemon)

Run from a registered project's directory, or pass --project ID.
Start the daemon with npx cuesheetd before using this client.`;

/** Returns a shell exit code; importing the client has no process side effect. */
export async function runCli(
  args: readonly string[],
  options: CliOptions = {},
): Promise<number> {
  const write = options.output ?? console.log;
  const fail = options.error ?? console.error;
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? hostEnv();
  const variables = options.variables ?? process.env;
  const fetcher = options.fetcher ?? fetch;

  try {
    const [command, ...rest] = args;
    if (command === undefined || command === "help" || command === "--help") {
      write(HELP);
      return 0;
    }
    if (command === "statusline") {
      // Claude Code runs this on every status-line refresh, so it never needs
      // the daemon and never fails: a status line that errors is shown to the
      // user in their terminal, and the next refresh retries anyway.
      if (rest.length > 0) throw new CliError("Usage: cuesheet statusline");
      const file = claudeUsageFile(env);
      let payload: unknown = null;
      try {
        payload = JSON.parse(await (options.stdin ?? readStdin)());
      } catch {
        // Not JSON: nothing to record, but still print the last reading.
      }
      try {
        await recordClaudeStatusline(payload, file);
      } catch {
        // Unwritable home directory or a rename race with another session.
      }
      write(describeClaudeUsage(await readClaudeUsage(file, Date.now(), true)));
      return 0;
    }
    const parsed = parse(rest);
    if (
      command !== "project" &&
      ![
        "updates",
        "projects",
        "answer",
        "models",
        "stations",
        "run",
        "runs",
        "show",
        "stop",
        "rewind",
        "apply",
        "patch",
        "context",
      ].includes(command)
    ) {
      throw new CliError(`Unknown command "${command}". Run cuesheet help.`);
    }
    if (parsed.check === true && command !== "rewind") {
      throw new CliError("--check only applies to rewind.");
    }
    if (parsed.runs !== undefined && command !== "context")
      throw new CliError("--runs only applies to context.");
    if ((parsed.solo || parsed.model !== undefined) && command !== "run")
      throw new CliError("--solo and --model only apply to run.");
    if ((parsed.review || parsed.reviewCheck) && command !== "run")
      throw new CliError("--review and --review-check only apply to run.");
    if (parsed.review && parsed.solo)
      throw new CliError("Choose --review or --solo.");
    if (parsed.reviewCheck && !parsed.review)
      throw new CliError("--review-check requires --review.");
    const api = await connect(env, variables, fetcher);

    if (command === "updates") {
      noPositionals(parsed);
      if (parsed.project !== undefined || parsed.cuesheet !== undefined)
        throw new CliError("Usage: cuesheet updates");
      await request(api, "/updates/check", fetcher, { method: "POST" });
      const deadline = Date.now() + 60_000;
      let status: { phase: string; message?: string };
      do {
        status = await request(api, "/updates", fetcher);
        if (status.phase !== "checking") break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      } while (Date.now() < deadline);
      write(status.message ?? status.phase);
      return status.phase === "error" || status.phase === "unavailable" ? 1 : 0;
    }
    if (command === "project" && parsed.positionals[0] === "add") {
      if (
        parsed.project !== undefined ||
        parsed.cuesheet !== undefined ||
        parsed.positionals.length > 2
      ) {
        throw new CliError("Usage: cuesheet project add [path]");
      }
      const root = nodePath.resolve(cwd, parsed.positionals[1] ?? ".");
      const { project } = await request<{ project: ListedProject }>(
        api,
        "/projects",
        fetcher,
        { method: "POST", body: JSON.stringify({ root }) },
      );
      write(`${project.id}\t${project.root}`);
      return 0;
    }
    if (command === "projects") {
      noPositionals(parsed);
      if (parsed.project !== undefined) {
        throw new CliError("`projects` lists every project; omit --project.");
      }
      const { projects } = await request<{ projects: ListedProject[] }>(
        api,
        "/projects",
        fetcher,
      );
      for (const project of projects) {
        write(
          `${project.id}\t${project.name}\t${project.status}\t${project.root}`,
        );
      }
      if (projects.length === 0)
        write("No projects. Run `cuesheet project add .`.");
      return 0;
    }
    if (command === "answer") {
      if (parsed.project !== undefined || parsed.cuesheet !== undefined) {
        throw new CliError("`answer` takes only a standby id and go or no.");
      }
      if (
        parsed.positionals.length !== 2 ||
        (parsed.positionals[1] !== "go" && parsed.positionals[1] !== "no")
      ) {
        throw new CliError("Usage: cuesheet answer <standby-id> <go|no>");
      }
      await request(
        api,
        `/standbys/${encodeURIComponent(parsed.positionals[0] ?? "")}`,
        fetcher,
        {
          method: "POST",
          body: JSON.stringify({ answer: parsed.positionals[1] }),
        },
      );
      write(`Answered ${parsed.positionals[0]}: ${parsed.positionals[1]}.`);
      return 0;
    }
    if (command === "project") {
      throw new CliError("Usage: cuesheet project add [path]");
    }
    const project = await selectProject(api, parsed.project, cwd, fetcher);
    const scope = `/projects/${encodeURIComponent(project.id)}`;

    if (command === "context" && parsed.runs !== undefined) {
      noPositionals(parsed);
      const audit = await request<ContextLoadAudit>(
        api,
        `${scope}/context-audit?runs=${encodeURIComponent(parsed.runs ?? "1")}`,
        fetcher,
      );
      const number = (value: number) => value.toLocaleString("en-US");
      write(`Context audit — estimated tokens, ${audit.runs} run(s).`);
      for (const file of audit.files) {
        write(
          `${file.path}\t${file.state}\t${file.estimatedTokens === null ? "unknown" : number(file.estimatedTokens)} tokens/load\tprojection: ${file.projectionEstimatedTokens === null ? "unknown" : number(file.projectionEstimatedTokens)}\tStations: ${file.stationIds.join(", ")}`,
        );
      }
      for (const station of audit.stations)
        write(
          `Station ${station.id}\t${number(station.estimatedTokens)} tokens/invocation${station.complete ? "" : " (partial/unknown)"}${station.reason === undefined ? "" : ` — ${station.reason}`}`,
        );
      write(
        `Every Station once: ${number(audit.estimatedTokensAcrossStations)} estimated tokens${audit.complete ? "" : " (partial/unknown)"}.`,
      );
      for (const plan of audit.plans)
        write(
          `${plan.cuesheet === null ? "Default run" : `Cuesheet ${plan.cuesheet}`}\t${number(plan.estimatedTokensPerRun)} tokens/run\t${number(plan.estimatedTokens)} over ${audit.runs} run(s)${plan.complete ? "" : " (partial/unknown)"}`,
        );
      for (const note of audit.notes) write(note);
      return 0;
    }
    if (command === "models") {
      noPositionals(parsed);
      const models = await request<
        { id: string; harness: string; role: string; model?: string }[]
      >(api, scope + "/chat-models", fetcher);
      for (const model of models)
        write(
          [model.id, model.harness, model.role, model.model]
            .filter(Boolean)
            .join("\t"),
        );
      if (!models.length)
        write("No ready models. Check provider setup in project settings.");
      return 0;
    }
    if (command === "stations") {
      noPositionals(parsed);
      const view = await request<{
        stations: { station: { id: string; harness: string; role: string } }[];
        cuesheets: {
          id: string;
          stationIds: string[];
          gates: string[];
          hooks?: string[];
        }[];
      }>(api, `${scope}/stations`, fetcher);
      for (const { station } of view.stations) {
        write(`${station.id}\t${station.role}\t${station.harness}`);
      }
      for (const sheet of view.cuesheets) {
        write(
          `cuesheet ${sheet.id}\t${sheet.stationIds.join(" → ")}` +
            (sheet.gates.length > 0
              ? `\tgate: ${sheet.gates.join(", ")}`
              : "") +
            ((sheet.hooks ?? []).length > 0
              ? `\thook: ${(sheet.hooks ?? []).join(", ")}`
              : ""),
        );
      }
      return 0;
    }
    if (command === "context") {
      noPositionals(parsed);
      if (parsed.cuesheet !== undefined)
        throw new CliError("Usage: cuesheet context [--project ID]");
      const audit = await request<ContextAudit>(
        api,
        `${scope}/context`,
        fetcher,
      );
      for (const line of describeContext(audit)) write(line);
      return 0;
    }
    if (command === "run") {
      const prompt = parsed.positionals.join(" ").trim();
      if (prompt === "") {
        throw new CliError("Usage: cuesheet run <prompt...>");
      }
      if (parsed.cuesheet !== undefined)
        throw new CliError(
          "Use --model to select a chat lead. Named cuesheets use the runs API.",
        );
      const run = await request<Run>(api, scope + "/chat-turns", fetcher, {
        method: "POST",
        body: JSON.stringify({
          prompt,
          ...(parsed.solo && { team: false }),
          ...(parsed.review && { review: true }),
          ...(parsed.reviewCheck && { reviewCheck: parsed.reviewCheck }),
          ...(parsed.model && { model: parsed.model }),
        }),
      });
      write("Queued " + run.id + " in " + project.name + ".");
      write(
        "Inspect it with: cuesheet show " + run.id + " --project " + project.id,
      );
      return 0;
    }
    if (command === "runs") {
      noPositionals(parsed);
      const { runs } = await request<{ runs: Run[] }>(
        api,
        `${scope}/runs`,
        fetcher,
      );
      for (const run of runs) {
        write(`${run.id}\t${run.status}\t${run.prompt.replaceAll("\n", " ")}`);
      }
      if (runs.length === 0) write("No runs yet.");
      return 0;
    }
    if (parsed.positionals.length !== 1 || parsed.cuesheet !== undefined) {
      throw new CliError(
        command === "rewind"
          ? "Usage: cuesheet rewind <run-id> [--check]"
          : `Usage: cuesheet ${command} <run-id>`,
      );
    }
    const runId = encodeURIComponent(parsed.positionals[0] ?? "");
    if (command === "patch") {
      const { patch } = await request<{ patch: string }>(
        api,
        `${scope}/runs/${runId}/review?patch=1`,
        fetcher,
      );
      write(patch);
      return 0;
    }
    if (command === "apply") {
      const path = `${scope}/runs/${runId}`;
      const { run } = await request<{ run: Run }>(api, path, fetcher);
      const sha256 = run.result?.review?.candidate?.sha256;
      if (!sha256) throw new CliError("No reviewed candidate recorded.");
      await request(api, path + "/apply", fetcher, {
        method: "POST",
        body: JSON.stringify({ sha256 }),
      });
      write("Applied candidate " + sha256 + " to the working copy.");
      return 0;
    }
    if (command === "rewind") {
      // A refusal — conflict, already rewound, a run still going — arrives as
      // the daemon's own sentence through `request`, paths included, and
      // exits 1. Nothing here re-words it.
      const result = await request<{ paths: string[]; dryRun: boolean }>(
        api,
        `${scope}/runs/${runId}/rewind`,
        fetcher,
        {
          method: "POST",
          body: JSON.stringify({ dryRun: parsed.check === true }),
        },
      );
      const count = result.paths.length;
      if (count === 0) {
        write(
          `${parsed.positionals[0]} changed nothing; there is nothing to rewind.`,
        );
        return 0;
      }
      write(
        result.dryRun
          ? `${parsed.positionals[0]} would rewind cleanly (${count} file${count === 1 ? "" : "s"}):`
          : `Rewound ${parsed.positionals[0]} (${count} file${count === 1 ? "" : "s"}):`,
      );
      for (const path of result.paths) write(`  ${path}`);
      return 0;
    }
    if (command === "stop") {
      const { outcome } = await request<{ outcome: string }>(
        api,
        `${scope}/runs/${runId}/stop`,
        fetcher,
        { method: "POST" },
      );
      write(`${parsed.positionals[0]}: ${outcome}`);
      return 0;
    }
    const detail = await request<{ run: Run; events: unknown[] }>(
      api,
      `${scope}/runs/${runId}`,
      fetcher,
    );
    if (detail.run.result?.review?.candidate) {
      const verification = await request<{ freshness: string }>(
        api,
        `${scope}/runs/${runId}/review`,
        fetcher,
      ).catch(() => ({ freshness: "unknown" }));
      write(
        JSON.stringify(
          { ...detail, reviewWorkspace: verification.freshness },
          null,
          2,
        ),
      );
    } else write(JSON.stringify(detail, null, 2));
    return detail.run.status === "held" || detail.run.status === "failed"
      ? 1
      : 0;
  } catch (cause) {
    fail(cause instanceof Error ? cause.message : String(cause));
    return 1;
  }
}

/** All of stdin, or nothing when a person ran the command at a terminal. */
async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

interface Parsed {
  positionals: string[];
  project?: string;
  cuesheet?: string;
  /** `rewind --check`: ask, write nothing. */
  check?: boolean;
  runs?: string;
  solo?: boolean;
  review?: boolean;
  reviewCheck?: string;
  model?: string;
}

function parse(args: readonly string[]): Parsed {
  const parsed: Parsed = { positionals: [] };
  let literal = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (!literal && arg === "--") {
      literal = true;
    } else if (
      !literal &&
      (arg === "--project" ||
        arg === "--cuesheet" ||
        arg === "--runs" ||
        arg === "--review-check" ||
        arg === "--model")
    ) {
      const value = args[i + 1];
      if (value === undefined || value === "" || value.startsWith("--")) {
        throw new CliError(`${arg} needs a value.`);
      }
      if (arg === "--project") parsed.project = value;
      else if (arg === "--cuesheet") parsed.cuesheet = value;
      else if (arg === "--review-check") parsed.reviewCheck = value;
      else if (arg === "--model") parsed.model = value;
      else parsed.runs = value;
      i += 1;
    } else if (!literal && arg === "--review") {
      parsed.review = true;
    } else if (!literal && arg === "--solo") {
      parsed.solo = true;
    } else if (!literal && arg === "--check") {
      parsed.check = true;
    } else if (!literal && arg.startsWith("--")) {
      throw new CliError(`Unknown option ${arg}.`);
    } else {
      parsed.positionals.push(arg);
    }
  }
  return parsed;
}

function noPositionals(parsed: Parsed): void {
  if (parsed.positionals.length > 0 || parsed.cuesheet !== undefined) {
    throw new CliError("This command takes no positional or cuesheet option.");
  }
}

async function connect(
  env: HostEnv,
  variables: NodeJS.ProcessEnv,
  fetcher: typeof fetch,
): Promise<string> {
  let base = variables["CUESHEET_URL"];
  if (base === undefined) {
    let lock: unknown;
    try {
      lock = JSON.parse(await readFile(daemonLockFile(env), "utf8"));
    } catch {
      throw new CliError(
        "Cuesheet is not running. Start it with `npx cuesheetd`.",
      );
    }
    if (
      lock === null ||
      typeof lock !== "object" ||
      typeof (lock as { port?: unknown }).port !== "number" ||
      !Number.isInteger((lock as { port: number }).port) ||
      (lock as { port: number }).port < 1 ||
      (lock as { port: number }).port > 65535
    ) {
      throw new CliError("The daemon lockfile is invalid. Restart cuesheetd.");
    }
    base = `http://127.0.0.1:${(lock as { port: number }).port}`;
  }
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    throw new CliError("CUESHEET_URL must be an HTTP URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new CliError("CUESHEET_URL must be an HTTP URL.");
  }
  const origin = url.origin;
  try {
    const response = await fetcher(`${origin}/health`, {
      signal: AbortSignal.timeout(1_000),
    });
    const health: unknown = await response.json();
    if (
      !response.ok ||
      health === null ||
      typeof health !== "object" ||
      (health as { ok?: unknown }).ok !== true
    ) {
      throw new Error("not a running Cuesheet daemon");
    }
  } catch {
    throw new CliError(`No Cuesheet daemon answered at ${origin}.`);
  }
  return origin;
}

async function request<T>(
  base: string,
  path: string,
  fetcher: typeof fetch,
  init?: RequestInit,
): Promise<T> {
  let response: Response;
  try {
    response = await fetcher(`${base}${path}`, {
      headers: { "content-type": "application/json" },
      ...init,
    });
  } catch (cause) {
    throw new CliError(
      `Cuesheet request failed: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  const body: unknown = await response.json();
  if (!response.ok) {
    const message =
      body !== null &&
      typeof body === "object" &&
      typeof (body as { error?: unknown }).error === "string"
        ? (body as { error: string }).error
        : `${response.status} ${response.statusText}`;
    throw new CliError(message);
  }
  return body as T;
}

async function selectProject(
  api: string,
  requested: string | undefined,
  cwd: string,
  fetcher: typeof fetch,
): Promise<ListedProject> {
  const { projects } = await request<{ projects: ListedProject[] }>(
    api,
    "/projects",
    fetcher,
  );
  if (requested !== undefined) {
    const project = projects.find(({ id }) => id === requested);
    if (project === undefined) {
      throw new CliError(
        `No project named ${requested}. Run cuesheet projects.`,
      );
    }
    if (project.status !== "ok") {
      throw new CliError(
        `Project ${requested} is missing from ${project.root}.`,
      );
    }
    return project;
  }
  let current: string;
  try {
    current = await realpath(cwd);
  } catch {
    throw new CliError(`The current directory no longer exists: ${cwd}`);
  }
  const matches = projects
    .filter((project) => {
      if (project.status !== "ok") return false;
      const relative = nodePath.relative(project.root, current);
      return (
        relative === "" ||
        (relative !== ".." &&
          !relative.startsWith(`..${nodePath.sep}`) &&
          !nodePath.isAbsolute(relative))
      );
    })
    .sort((a, b) => b.root.length - a.root.length);
  const project = matches[0];
  if (project === undefined) {
    throw new CliError(
      "No registered project contains this directory. Run `cuesheet project add .` or pass --project ID.",
    );
  }
  return project;
}

/**
 * Step 62's audit as lines. Tab-separated rows, like every other listing
 * here, under two sentences that carry the answer — and "estimated" in them,
 * because the daemon counts bytes and divides, and the price is read back out
 * of this project's own ledger rather than a vendor's list.
 */
export function describeContext(audit: ContextAudit): string[] {
  const { perRun, history } = audit;
  const crew = audit.stations.length;
  const lines = [
    `Context per run: about ${tokens(perRun.estimatedTokens)} tokens across ` +
      `${String(crew)} Station${crew === 1 ? "" : "s"} (estimated).`,
  ];
  if (perRun.usd !== undefined) {
    lines.push(
      `Price per run: about ${dollars(perRun.usd)} at this project's observed ` +
        `price per input token (estimated)` +
        (perRun.unpriced.length === 0
          ? "."
          : `, not counting ${perRun.unpriced.join(", ")}.`),
    );
  } else if (perRun.estimatedTokens > 0) {
    lines.push(
      perRun.unpriced.length === 0
        ? "Price per run: unknown."
        : `Price per run: unknown — no price reported for ${perRun.unpriced.join(", ")}.`,
    );
  }
  if (history.runs > 0 && history.estimatedTokens > 0) {
    lines.push(
      `Over ${String(history.runs)} recorded run${history.runs === 1 ? "" : "s"}, at today's size: ` +
        `${tokens(history.estimatedTokens)} tokens` +
        (history.usd === undefined ? "." : `, about ${dollars(history.usd)}.`),
    );
  }
  for (const station of audit.stations) {
    if (!station.known)
      lines.push(
        `${station.stationId}: harness "${station.harness}" is not in this build; its context is not counted.`,
      );
  }
  const files = audit.files.filter(
    (file) => file.exists || file.loadedBy.length > 0,
  );
  if (files.length > 0) {
    lines.push("file\ttokens\tgenerated\tper run\tloaded by");
    for (const file of files) {
      const label =
        file.scope === "user" && file.kind === "file"
          ? `~/${file.path}`
          : file.path;
      lines.push(
        [
          label,
          file.exists
            ? tokens(file.estimatedTokens)
            : file.kind === "brief"
              ? "empty"
              : "missing",
          tokens(file.generatedTokens),
          tokens(file.perRunTokens),
          file.loadedBy.join(",") || "-",
        ].join("\t"),
      );
    }
  }
  return lines;
}

function tokens(count: number): string {
  return count.toLocaleString("en-US");
}

function dollars(value: number): string {
  // A context's share of a run is often under a cent; `$0.00` would read as
  // free, which is the misreading the whole command exists to correct.
  return value !== 0 && value < 0.1
    ? `$${value.toPrecision(2)}`
    : `$${value.toFixed(2)}`;
}
