/**
 * Domain vocabulary.
 *
 * The README's "Core concepts" table is the spec — the words there are the
 * words here, deliberately. Anything renamed in code is a word the docs and
 * the UI then have to translate, forever.
 *
 * Two kinds of type live in this package and they are split on purpose:
 *
 * - **Runtime / wire types** (this file) are hand-written. They are what the
 *   daemon emits and what the Desk and the phone consume.
 * - **Config-shaped types** (`config.ts`) are inferred from their zod schemas.
 *   `exactOptionalPropertyTypes` is on, and a hand-written `{ model?: string }`
 *   is not assignable from zod's `{ model?: string | undefined }`. Rather than
 *   maintain two shapes that must agree, the schema is authoritative and the
 *   type falls out of it.
 *
 * The `Harness` *interface* is not here — it lands in `packages/harness`
 * (Step 13). Core only owns the identifier and the vocabulary around it;
 * putting the interface here would make core depend on spawning and I/O.
 */

import type { Hook, Station } from "./config.js";

/** What a Station is *for*. Roles change permissions, not just prompts. */
export const ROLES = ["engineer", "reviewer", "worker", "caller"] as const;
export type Role = (typeof ROLES)[number];

// ── Source control (`/projects/:id/git/*`) ─────────────────────────────────

export type GitFileKind =
  "modified" | "added" | "deleted" | "renamed" | "untracked" | "conflicted";
export interface GitChangedFile {
  path: string;
  /** The old path of a rename. */
  from?: string;
  kind: GitFileKind;
  staged: boolean;
}
export interface GitStatus {
  repo: true;
  /** `null` when HEAD is detached. */
  branch: string | null;
  /** `null` on an unborn branch. */
  head: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  files: GitChangedFile[];
  remote: string | null;
  /** `https://github.com/owner/repo` when origin is on GitHub. */
  web: string | null;
  fetchedAt: string | null;
}
export interface GitCommit {
  sha: string;
  short: string;
  author: string;
  date: string;
  subject: string;
  refs: string[];
}
export interface GitBranch {
  name: string;
  remote: boolean;
  upstream: string | null;
  sha: string;
  date: string;
  current: boolean;
}
export interface GitCommitDetail {
  sha: string;
  author: string;
  date: string;
  message: string;
  diff: string;
}
export interface GitPull {
  number: number;
  title: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  headRefName: string;
  baseRefName: string;
  author: { login: string } | null;
  updatedAt: string;
  url: string;
}
export interface GitPulls {
  available: boolean;
  reason?: string;
  pulls: GitPull[];
}

/** Reasoning effort levels, in the order they cost. */
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

/**
 * The integration for one runtime. Open, not an enum: a harness is meant to be
 * replaceable and third-party harnesses can live outside this repo.
 */
export type HarnessId = string;

/** Built-in and planned harnesses, for probe ordering and UI hints only. */
export const BUILTIN_HARNESS_IDS = [
  "claude-code",
  "codex",
  "ollama",
] as const satisfies readonly HarnessId[];

/**
 * Who trained the model behind a harness. Free-form for the same reason
 * `HarnessId` is — but it carries weight: `distinct_vendors = 2` on a Gate is
 * an equality check over this field, and it is the entire point of Gates.
 */
export type Vendor = string;

// ── Runs ────────────────────────────────────────────────────────────────────

/**
 * `held` is a Gate outcome, `standby` is a question for you, `stopped` is you
 * pressing stop, and `interrupted` is the process dying under a run. They are
 * distinct because a Run left `running` forever is the failure mode Step 23
 * exists to prevent — a crash must land somewhere terminal and readable.
 */
export type RunStatus =
  | "queued"
  | "running"
  | "standby"
  | "held"
  | "done"
  | "failed"
  | "stopped"
  | "interrupted";

/** Terminal statuses. A Run in one of these will never change again. */
export const TERMINAL_RUN_STATUSES = [
  "done",
  "failed",
  "stopped",
  "interrupted",
  // A Hold is the end of a run, not a pause in one. The Gate asked, a human
  // answered, and nothing is waiting: "go" carries the run on to `done`, "no"
  // stops it here. A non-terminal `held` would be a state with no actor —
  // tiles lit for work that stopped, and a boot reconcile correctly marking it
  // `interrupted`, which is the proof it was never meant to outlive the
  // process. Releasing a Hold is a *new* run, not a resumption of this one.
  "held",
] as const satisfies readonly RunStatus[];

export function isTerminalStatus(status: RunStatus): boolean {
  return (TERMINAL_RUN_STATUSES as readonly RunStatus[]).includes(status);
}

/**
 * What one run, or one Station within it, spent.
 *
 * `tokensIn` is the **total billed input**, cache included, and that has been
 * true since the `claude-code` mapper was written — counting only fresh input
 * reported 17 tokens for a run that consumed 50,270. What changed in Step 39
 * is that the total is no longer the *only* thing said.
 *
 * **`cacheRead` and `cacheWrite` are a breakdown, not addends.** They are
 * already inside `tokensIn`; adding them to it would double-count. They exist
 * because cached input is billed at a fraction of fresh input, so two runs
 * with identical `tokensIn` can differ severalfold in price — and a ledger
 * that cannot say which one you just paid for can report what a run cost but
 * never why.
 *
 * Both are optional, and absent means *the runtime did not report a
 * breakdown*, which is a different statement from zero. `codex` reports only
 * a cache read; a local model reports neither.
 */
export interface Cost {
  /** Total billed input, cache included. */
  tokensIn: number;
  tokensOut: number;
  /** Of `tokensIn`, how much was served from cache. Absent if unreported. */
  cacheRead?: number;
  /** Of `tokensIn`, how much was written *into* cache. Absent if unreported. */
  cacheWrite?: number;
  usd?: number;
}

/**
 * What one Station spent inside a run.
 *
 * On the run record rather than derived from the event stream, and the reason
 * is the same one that keeps `list()` answering off `readdir`: deriving it
 * would mean opening every run's `events.jsonl` to draw one chart, and
 * `reconcileInterruptedRuns` already carries a comment about being O(all runs
 * ever). The executor knows the station, the harness, the vendor and the
 * meter's total at the moment the step ends; writing four fields then is free.
 *
 * **Absent on every run recorded before Step 39.** The ledger treats those as
 * attributable to a run and a day but not to a Station — which is honest, and
 * is not the same as attributing them to the first Station in the list.
 */
export interface StationCost {
  stationId: string;
  harness: HarnessId;
  vendor: Vendor;
  cost: Cost;
  durationMs?: number;
  /**
   * The Station this one stood in for, when `when_capped` routed around a cap.
   *
   * On the record rather than only in the log, because a fallback changes who
   * did the work — and a ledger that shows `qwen` where the cuesheet says
   * `codex`, with no explanation, is a ledger somebody will file a bug about.
   */
  substitutedFor?: string;
}

export interface DiffStat {
  filesChanged: number;
  insertions: number;
  deletions: number;
}

/**
 * What one Gate decided, and why.
 *
 * Kept on the run summary rather than sent as its own event: a Gate that
 * *passes* raises no standby and changes no status, so without this it would
 * leave no trace at all — and "why did this pass?" is a question a safety
 * feature has to be able to answer months later. Adding a field to a record
 * every client already reads is additive; adding a variant to `RunEvent` is a
 * case every client must then handle.
 */
export interface GateReport {
  gate: string;
  outcome: "pass" | "hold" | "skipped";
  reasons: string[];
  /** A human was asked, and said carry on anyway. */
  overridden?: boolean;
  /**
   * Changed files a reviewer feeding this gate was not shown — over the brief
   * budget, or matched by `never_review`. Absent when every reviewer saw the
   * whole diff, and on every run recorded before Step 58. A verdict over an
   * elided diff checked less than it appears to, and this is where it says so.
   */
  elided?: string[];
}

/**
 * What one hook cue did — Step 61. Kept on the run summary for the reason
 * `GateReport` is: a hook that succeeded changes no status, and without this
 * "did the formatter run?" would have no answer a month later.
 */
export interface HookReport {
  hook: string;
  /** The Station whose step it followed, when one did. */
  after?: string;
  outcome: "ok" | "failed" | "timed-out" | "not-started";
  /** `null` when the process never exited on its own. */
  exitCode: number | null;
  durationMs: number;
  /** Failed, but `on_failure = "continue"` let the run go on. */
  continued?: boolean;
}

/** What a `done` event carries: enough to render a run row without a re-read. */
export interface LocalHardware {
  platform: string;
  cpu: string;
  threads: number;
  totalBytes: number;
  freeBytes: number;
  local: boolean;
  gpus: {
    name: string;
    totalMiB: number;
    usedMiB: number | null;
    utilization: number | null;
  }[];
}

export type GpuPolicy =
  | { mode: "auto" | "balanced" | "performance" | "cpu" }
  | { mode: "custom"; layers: number };
export interface ModelTransfer {
  name: string;
  active: boolean;
  status: string;
  percent?: number;
  error?: string;
}
export interface ModelFit {
  name: string;
  fit: string;
  score: number;
  tps: number;
}
/**
 * A file the user attached to a chat turn.
 *
 * Carried on the turn rather than pasted into `prompt`: the prompt feeds the
 * brief-size check, the chat title and the rendered conversation, and none of
 * those should be reading a file path. `path` is absolute because the agents
 * run in a Station workspace that is not always the project root.
 */
export interface ChatAttachment {
  /** Names the upload directory; a UUID, so a client cannot spell a path. */
  id: string;
  name: string;
  size: number;
  /** Guessed from the extension. Informational; the agent reads the bytes. */
  type: string;
  path: string;
}

export interface ChatTurn {
  submittedAt?: string;
  routingMs?: number;
  id: string;
  title: string;
  parent?: RunId;
  attachments?: ChatAttachment[];
  agents: {
    station: Station;
    task?: string;
    assignment: "scout" | "planner" | "lead";
  }[];
  reason: string;
  coordinator?: Station;
  review?: {
    delivery?: "manual";
    reviewer?: Station;
    check?: { name: string; hook: Hook };
  };
  kind?: "answer" | "inspect" | "edit";
  /**
   * `full` when the user opted this one turn out of the workspace sandbox:
   * the lead runs Claude Code with `bypassPermissions` / Codex with
   * `danger-full-access`. Absent means sandboxed, the default. Recorded so
   * the turn says, forever, that it ran unguarded.
   */
  access?: "full";
  modelLayers?: Record<string, number>;
  gpuLayers?: number;
}

export interface PatchReviewAttempt {
  /** Independent verdict, including when a failed check holds the candidate. */
  reviewerDecision?: VerdictDecision;
  candidate?: { before: string; tree: string; sha256: string };
  decision: VerdictDecision;
  reason?: string;
  findings?: Finding[];
  check?: HookReport;
}

export interface PatchReview extends PatchReviewAttempt {
  initialAttempt?: PatchReviewAttempt;
  destination?: { ref: string | null; head: string | null };
}

export interface RunResultSummary {
  /** From submission through dispatch of the lead, including queue wait. */
  leadStartMs?: number;
  skippedHelpers?: { stationId: string; reason: string }[];
  review?: PatchReview;
  /** Bounded lead reply for conversation replay without loading terminal logs. */
  answer?: string;
  status: RunStatus;
  cost: Cost;
  durationMs: number;
  /** Per-Station spend, in cue order. Absent on runs recorded before Step 39. */
  stations?: StationCost[];
  /** Absent when the run touched nothing. */
  diff?: DiffStat;
  verdicts?: Verdict[];
  /** Every Gate the run passed through, in cue order. */
  gates?: GateReport[];
  /** Every hook the run ran, in cue order. Absent before Step 61. */
  hooks?: HookReport[];
  /**
   * Why the run ended this way, when the status alone does not say it.
   *
   * A `held` run is the case this exists for: it ends *successfully* as far
   * as the queue is concerned — the executor returned, nothing threw — so
   * without this the record would carry a status and no sentence, and the
   * README's promise is a Hold "with the finding attached".
   */
  error?: string;
}

/**
 * One execution of a cuesheet. Durable, replayable, costed.
 *
 * `kind` marks the seam for Incidents (README M7 · On-Call): an externally
 * triggered Run is the same record with stricter defaults, not a new type.
 */
export interface Run {
  application?: "applying" | "applied";
  id: RunId;
  kind: "prompt" | "incident";
  status: RunStatus;
  prompt: string;
  /** Which cuesheet was executed; absent for a bare single-station prompt. */
  cuesheetId?: string;
  chat?: ChatTurn;
  /** Stations participating, in cue order. */
  stationIds: string[];
  workspace: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  cost: Cost;
  result?: RunResultSummary;
  /** Set when `status` is `failed`. */
  error?: string;
}

/**
 * Run identifier. Timestamp-prefixed so a lexical sort is a chronological
 * sort — the run store lists newest-first off the directory names alone.
 */
export type RunId = string;

// ── Events ──────────────────────────────────────────────────────────────────

/**
 * The wire format for everything: the WebSocket stream, `events.jsonl`, and
 * later the phone. A discriminated union so a client `switch` is exhaustive
 * and adding a variant is a compile error at every consumer.
 *
 * Every variant carries `runId` and `at` (ISO 8601, UTC) — without those an
 * event cannot be filed against a run or ordered after a reconnect.
 */
export type RunEvent =
  | { t: "status"; at: string; runId: RunId; status: RunStatus }
  | { t: "text"; at: string; runId: RunId; stationId: string; chunk: string }
  | {
      t: "tool";
      at: string;
      runId: RunId;
      stationId: string;
      name: string;
      input: unknown;
    }
  | {
      t: "file";
      at: string;
      runId: RunId;
      stationId: string;
      path: string;
      op: "read" | "write";
    }
  | { t: "standby"; at: string; runId: RunId; standbyId: string; ask: string }
  | { t: "denial"; at: string; runId: RunId; reason: string; path?: string }
  | {
      t: "cost";
      at: string;
      runId: RunId;
      stationId: string;
      tokensIn: number;
      tokensOut: number;
      usd?: number;
    }
  /**
   * A reviewer's judgement on the work so far.
   *
   * Carries the whole `Verdict` rather than a decision word: the Desk has to
   * show *why* something was blocked, and a client that only has "fail" has
   * to go and fetch the findings to say anything useful.
   *
   * There is deliberately no matching `gate` event. A Gate's outcome is
   * already observable — the standby it raises when it fails, the run's
   * terminal status, and these verdicts — and every client has to handle this
   * union exhaustively, so a variant carrying derivable state is a tax on all
   * of them.
   */
  | {
      t: "verdict";
      at: string;
      runId: RunId;
      stationId: string;
      verdict: Verdict;
    }
  | { t: "patch-review"; at: string; runId: RunId; review: PatchReview }
  | { t: "done"; at: string; runId: RunId; result: RunResultSummary }
  | { t: "error"; at: string; runId: RunId; message: string };

export type RunEventType = RunEvent["t"];

/** All event discriminants, for validation and for UI filter chips. */
export const RUN_EVENT_TYPES = [
  "status",
  "text",
  "tool",
  "file",
  "standby",
  "denial",
  "cost",
  "verdict",
  "patch-review",
  "done",
  "error",
] as const satisfies readonly RunEventType[];

// ── Standbys ────────────────────────────────────────────────────────────────

/** The whole interaction: your phone buzzes, you tap GO. */
export type StandbyAnswer = "go" | "no";

/**
 * A Run paused, waiting on you — the moment an agent needs a permission you
 * have not pre-granted, or a Gate held the diff and wants a decision.
 */
export interface Standby {
  id: string;
  runId: RunId;
  projectId?: string;
  stationId?: string;
  /** What is being asked, in one line, readable one-handed. */
  ask: string;
  /** Why the run stopped: a leash denial, or a Gate's hold. */
  kind: "permission" | "hold";
  at: string;
  answer?: StandbyAnswer;
  answeredAt?: string;
}

// ── Verdicts ────────────────────────────────────────────────────────────────

export type VerdictDecision = "pass" | "fail" | "abstain";

/**
 * Finding categories a Gate can treat as blocking. Open, because the README's
 * `blocking` list is user-configurable TOML (`security`, `correctness`,
 * `data-loss`, `unreproduced`, and whatever a team adds).
 */
export type FindingCategory = string;

export interface Finding {
  category: FindingCategory;
  severity: "info" | "warn" | "block";
  summary: string;
  path?: string;
  line?: number;
}

/**
 * One reviewer's opinion on a Run's diff. `vendor` is denormalized onto the
 * verdict deliberately: `distinct_vendors` must be checkable from stored
 * verdicts alone, long after the config that produced them has changed.
 */
export interface Verdict {
  id: string;
  runId: RunId;
  stationId: string;
  harness: HarnessId;
  vendor: Vendor;
  decision: VerdictDecision;
  findings: Finding[];
  at: string;
}

// ── Plan usage ──────────────────────────────────────────────────────────────

/**
 * One usage window a runtime reports — the README's limits strip, in data.
 *
 * Moved here from `@cuesheet/harness`, where it carried a comment saying it
 * would move when the limits milestone put it on the wire. This is that.
 *
 * **It is a union, and that is the entire design.** Three findings from the
 * shipped harnesses say a single `used: number` cannot be honest:
 *
 * - `claude-code`'s run stream reports a *status*, not a fraction. `allowed`
 *   means "not yet blocked", which is not the same claim as "0% consumed" —
 *   and a bar drawn at 0% is a confident lie in the direction that gets
 *   someone cut off mid-task. (A percentage arrives only through the opt-in
 *   status-line relay; see `claude-usage.ts`.)
 * - `codex` answers only when its app server does. Its silence has to look
 *   different from a measurement.
 * - A local model cannot run out. A percentage there is a lie in the opposite
 *   direction, and a bar chart cannot draw it at all.
 *
 * So `used` exists only on the variant that measured something. The strip
 * cannot render a fabricated percentage because there is no field to read.
 *
 * `seenAt` is on the two variants that come from an observation, and it is
 * load-bearing rather than diagnostic. `claude-code`'s numbers exist only
 * *inside* a run, so the honest answer to "what is your five-hour window" is
 * always "here is what it said when it last spoke, and that was then". A
 * five-hour window observed forty minutes ago is not a current fact, and a
 * strip that draws it as one is exactly the authoritative-looking screen this
 * phase exists to avoid. `unmetered` carries no time because it is not an
 * observation — a local model has no cap whether or not anyone looked.
 */
export type UsageWindow =
  /** A real fraction of a real cap, `0`–`1`. */
  | {
      window: string;
      state: "measured";
      used: number;
      resetsAt?: string;
      seenAt?: string;
    }
  /** The runtime says only that it has not cut you off yet. */
  | { window: string; state: "not-blocked"; resetsAt?: string; seenAt?: string }
  /** There is no cap. A local model, and the row a percentage cannot describe. */
  | { window: string; state: "unmetered" }
  /** Nobody said. Distinct from every answer above, including from silence. */
  | { window: string; state: "unknown"; reason?: string };

export type UsageState = UsageWindow["state"];

/**
 * What one harness reports, as the wire carries it.
 *
 * `vendor` rather than only `harness` because the strip groups by plan, and a
 * plan belongs to a vendor: two Stations on `claude-code` share one five-hour
 * window, and showing it twice would read as twice the budget.
 *
 * Freshness lives on the windows, not here — see `seenAt` above. An envelope
 * timestamp would be the time of the *poll*, and reporting when we asked as
 * though it were when they answered is the specific error this phase's own
 * prose warns about.
 *
 * `windows` is never empty. A harness with nothing to say gets one `unknown`
 * row, because a missing row and a row reading "unknown" are the two answers
 * that must not collapse into each other.
 */
export interface HarnessUsage {
  harness: HarnessId;
  vendor: Vendor;
  windows: UsageWindow[];
}

// ── Station liveness ────────────────────────────────────────────────────────

/**
 * The result of asking a harness whether it is usable. Separate from the
 * configured Station: config is what you wrote, this is what is true right now.
 */
export interface HarnessProbe {
  harness: HarnessId;
  installed: boolean;
  authed: boolean;
  /** Reported by `--version`, when the binary resolved. */
  version?: string;
  /** Absolute path the binary resolved to, for diagnostics. */
  binPath?: string;
  /**
   * Models this runtime has available *right now*, when it can say.
   *
   * Absent on every harness whose model comes from static config, which is all
   * of them but `ollama` — and absent is not `[]`. `[]` is the real answer to
   * "a server is running and nothing is pulled", and a Desk has to be able to
   * say that instead of offering an empty picker indistinguishable from one it
   * was never given a list for.
   *
   * A hint for a picker, never a check. It goes stale between one probe and
   * the next: an `ollama rm` while the Desk is open is enough.
   */
  models?: readonly string[];
  modelBytes?: Record<string, number>;
  /**
   * The model a Station with no `model` actually runs, when the runtime can
   * say: the CLI's own configured default, or the model the last default-seat
   * run resolved to. Absent means "the CLI's built-in default, unnamed" — the
   * Desk says "default model" rather than guessing a vendor's current pick.
   */
  defaultModel?: string;
  /** Why the probe failed, when it did. */
  error?: string;
}

export interface UserProfile {
  version: 1;
  displayName: string;
  personalMemory: string;
  devices: {
    id: string;
    name: string;
    role: "personal" | "compute" | "hybrid";
    ollamaUrl: string;
  }[];
  ollamaDeviceId: string | null;
}

/**
 * One file in a cross-device transfer batch. `path` is relative to the batch
 * folder and always uses `/`, so a manifest hashes the same on every OS.
 */
export interface TransferFile {
  path: string;
  size: number;
  sha256: string;
}

/** What a sender promises and a receiver verifies, file by file. */
export interface TransferManifest {
  version: 1;
  /** The source folder's own name; the destination folder is named after it. */
  name: string;
  files: TransferFile[];
}

/** Written by the receiver once every file in a batch is verified in place. */
export interface TransferReceipt {
  batchId: string;
  /** Absolute path of the destination folder, on the destination machine. */
  folder: string;
  files: number;
  bytes: number;
  /** Files this batch wrote. The rest were already there with the same hash. */
  placed: number;
  alreadyPresent: number;
  committedAt: string;
}

export interface TransferSkip {
  path: string;
  reason: "settling" | "locked" | "changed" | "temporary" | "link" | "name";
}

/** A destination's own record of one approved job on one batch. */
export interface TransferJobState {
  name: string;
  batchId: string;
  status: "running" | "succeeded" | "failed" | "interrupted";
  startedAt: string;
  finishedAt?: string;
  exitCode?: number | null;
  /** The end of the job's combined output, at most 64 KiB. */
  report?: string;
}

/**
 * The sender's view of a job it asked for. `waiting` is before the batch is
 * verified; `queued` is while the destination is off or outside its hours.
 */
export interface TransferJobProgress extends Partial<
  Omit<TransferJobState, "status" | "name" | "batchId">
> {
  name: string;
  status: "waiting" | "queued" | TransferJobState["status"];
  error?: string;
}

export interface TransferRecord {
  id: string;
  projectId: string;
  chatId: string | null;
  /** Absolute source folder on this machine. It is only ever read. */
  folder: string;
  destination: { id: string; name: string };
  batchId: string;
  manifest: TransferManifest;
  /** Files left behind because they were not finalized at scan time. */
  skipped: TransferSkip[];
  /**
   * `queued` waits for an unreachable or unavailable destination and is
   * retried on its own, as is `interrupted` (the sender's daemon stopped).
   */
  status: "queued" | "sending" | "verified" | "failed" | "interrupted";
  attempts: number;
  /** When a queued transfer or job is next tried. */
  nextAttemptAt?: string;
  job?: TransferJobProgress;
  progress: { files: number; bytes: number };
  error?: string;
  receipt?: TransferReceipt;
  createdAt: string;
  updatedAt: string;
}

/** `GET /transfer/settings`. Tokens never leave the daemon. */
export interface TransferSettingsView {
  file: string;
  sources: string[];
  inbox: string | null;
  settleSeconds: number;
  destinations: { id: string; name: string; url: string }[];
  pairings: { id: string; name: string; createdAt: string }[];
  /** Jobs this device runs on batches it receives. */
  jobs: TransferJobDefinition[];
}

export interface TransferJobDefinition {
  id: string;
  name: string;
  command: string;
  /** `{batch}` becomes the received folder's absolute path. */
  args: string[];
  timeoutSeconds: number;
  /** Pairing ids allowed to request it; empty means every paired sender. */
  pairings: string[];
  hours: { from: number; to: number } | null;
}
