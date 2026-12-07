/**
 * The adapter: a `Harness` seen as something the queue can run.
 *
 * This is the composition root, and it lives here rather than in
 * `packages/harness` for a dependency reason. The adapter needs the queue's
 * `RunExecutor`/`ExecutionContext` types, which live in this package; putting
 * it beside the harnesses would mean `@cuesheet/harness` importing
 * `@cuesheet/daemon`, and a cycle between exactly the two packages Step 5
 * split apart. The daemon already declares a dependency on the harness
 * package, so this direction is the acyclic one.
 *
 * The note at the top of `executor.ts` says nothing in this package imports a
 * harness. This file is the deliberate exception — a composition root has to
 * know both sides — and it is the *only* one: the queue, the store, and the
 * bus still see nothing but a closure.
 */
import {
  createMeter,
  diffSnapshots,
  snapshotWorkspace,
  createWorkspace,
  diffWorkspace,
  type Harness,
  type HarnessEvent,
  type HarnessRegistry,
  type RunResult,
} from "@cuesheet/harness";
import {
  chooseFallback,
  DEFAULT_MAX_BRIEF_BYTES,
  describeElision,
  describeGate,
  estimateTokens,
  evaluateGate,
  expandHome,
  firstMatch,
  fitPatch,
  formatBytes,
  gateSkip,
  hostEnv,
  isGateRef,
  isHookRef,
  neverReviewRule,
  parseVerdict,
  REVIEW_INSTRUCTIONS,
  splitPatch,
  utf8Bytes,
  writeDeniedByRole,
  type Cost,
  type DiffStat,
  type Gate,
  type GateParticipant,
  type GateReport,
  type HookReport,
  type Fact,
  type HostEnv,
  type LoadedConfig,
  type RunEvent,
  type RunResultSummary,
  type HarnessId,
  type PatchFile,
  type PatchReview,
  type RunStatus,
  type Station,
  type StationCost,
  type Verdict,
} from "@cuesheet/core";
import { readFile } from "node:fs/promises";
import type { ChatAttachment } from "@cuesheet/core";
import type { ExecutionContext, RunExecutor } from "./executor.js";
import { ZERO_COST } from "./executor.js";
import { renderProjection } from "./projections.js";
import { modelCaller } from "./coordinator.js";
import { userProfileStore } from "./user-profile.js";
import { extractNotes, projectContext, seedChatMemory } from "./chat-memory.js";
import { withCandidateWorkspace } from "./candidate-workspace.js";
import { untilAborted } from "./deadline.js";
import { patchDigest, reviewPatch } from "./patch-review.js";
import { runHook } from "./hooks.js";

export interface HarnessExecutorOptions {
  projectRoot?: string;
  registry: HarnessRegistry;
  /** Read at run time, not captured, so `reloadConfig()` affects the next run. */
  config: () => LoadedConfig;
  env?: HostEnv;
  /**
   * Which harnesses are at or past `block_at`, asked once per run.
   *
   * A function rather than a value for the same reason `config` is: a cap
   * reached during a long cuesheet should route the *next* step, not be
   * decided at enqueue time and then be wrong for twenty minutes.
   *
   * Absent means nothing is capped, which is what keeps every existing test —
   * and `startDaemon` used as a library — from needing a usage cache.
   */
  capped?: () => Promise<readonly HarnessId[]>;
  /** The runtime's project, used only to make MCP writes attributable. */
  projectId?: string;
  /** Facts visible to this project, for runtimes with no context-file support. */
  memoryFacts?: () => Promise<Fact[]>;
  /** Regenerate this project's context files before the first Station. */
  refreshContext?: () => Promise<void>;
}

export class NoStationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoStationError";
  }
}

/**
 * Build the executor the daemon actually runs.
 *
 * Stations execute **in cue order, one at a time**, which is Step 11's promise
 * applied one level down: a cuesheet's steps are sequential for the same
 * reason runs are, because two agents in one workspace is where the confusing
 * failures live.
 */
export function createHarnessExecutor(
  options: HarnessExecutorOptions,
): RunExecutor {
  const env = options.env ?? hostEnv();

  const execute = async (
    ctx: ExecutionContext,
    projectRoot: string | undefined,
  ): Promise<RunResultSummary> => {
    const started = Date.now();
    // Before anything reads the context files. Failure is swallowed on
    // purpose: the daemon records why, and a stale or missing map costs an
    // agent some exploration — never the run.
    if (ctx.run.chat?.review?.delivery !== "manual")
      await options.refreshContext?.().catch(() => undefined);
    const loaded = options.config();
    const chat = ctx.run.chat;
    const lead = chat?.agents.find((agent) => agent.assignment === "lead");
    const steps: PlannedStep[] = lead
      ? [{ kind: "station", station: lead.station }]
      : planSteps(loaded, ctx.run);
    const facts =
      chat && options.memoryFacts ? await options.memoryFacts() : [];
    const context =
      chat && projectRoot ? await projectContext(projectRoot) : null;
    const notes = context?.text ?? "";
    const personal = chat
      ? (await userProfileStore(env).read()).profile
      : undefined;
    const conversation = [
      personal?.personalMemory &&
        "# Personal chat memory\n" + personal.personalMemory,
      notes &&
        (context?.sources[0] === "CUESHEET.md"
          ? "# CUESHEET.md (project memory)\n" + notes
          : "# Project context (imported, no Cuesheet memory yet)\n" + notes),
      facts.length ? renderProjection(facts) : "",
      ctx.history && "# Earlier chat turns\n" + ctx.history,
    ]
      .filter(Boolean)
      .join("\n\n");
    let handoff = "";
    let leadStartMs: number | undefined;
    const skippedHelpers: NonNullable<RunResultSummary["skippedHelpers"]> = [];
    let answer = "";
    let writerBrief: string | undefined;
    // Asked once, before the first step. A cap that arrives mid-run routes the
    // next run rather than this one — re-polling between every cue would spawn
    // a CLI per step to answer a question whose answer moves on the scale of
    // hours.
    const capped = options.capped ? await options.capped() : [];
    const stations = steps
      .filter((step) => step.kind === "station")
      .map((step) => step.station);

    if (stations.length === 0) {
      throw new NoStationError(
        ctx.run.stationIds.length === 0
          ? "This run has no Station. Add one in the Desk, or a [[station]] block to cuesheet.toml."
          : `No configured Station matches ${ctx.run.stationIds.join(", ")}.`,
      );
    }

    // The "before" half of the run's own change — Step 60. After the context
    // refresh above, so the daemon's own rewrite of `CLAUDE.md` is not
    // attributed to the run, and skipped for a run that cannot write, for the
    // reason `runDiff` gives. A hook can write even when every Station is a
    // read-only seat — a formatter after a worker — so a run with one counts
    // as writing.
    const workspace = runWorkspace(ctx, stations, env);
    const writes = runCanWrite(steps);
    const before =
      workspace === undefined || !writes
        ? null
        : await snapshotWorkspace({ cwd: workspace });

    const cost: Cost = { ...ZERO_COST };
    let status: RunStatus = "done";
    let error: string | undefined;
    let lastResult: RunResult | undefined;

    // What the Gates will read. `participants` is every Station that actually
    // acted — author included — because `distinct_vendors` counts who did the
    // work and who checked it, not who filed a verdict.
    const verdicts: Verdict[] = [];
    const participants: GateParticipant[] = [];
    // What each Station spent, recorded as the step ends. The alternative is
    // deriving it from `events.jsonl` at query time, which would mean opening
    // every run ever to draw one chart — the cost `list()` answering off
    // `readdir` was designed to avoid.
    const stationCosts: StationCost[] = [];
    const gates: GateReport[] = [];
    const hooks: HookReport[] = [];
    // The Station the next hook follows, for its input and its report.
    let lastStation: string | undefined;
    // Files a reviewer was not shown since the last gate, so the gate's report
    // can say its verdicts were over less than the whole change. The open
    // question Phase 14 left — "whether elision can be honest" — answered by
    // putting it on the record rather than only in the brief.
    let elidedSinceGate = new Set<string>();
    const maxBriefBytes =
      loaded.config.limits.max_brief_bytes ?? DEFAULT_MAX_BRIEF_BYTES;

    // The loop is wrapped rather than left to reject, because the two shipped
    // harnesses disagree about how a stop arrives: `claude-code` returns
    // `{ status: "stopped" }` while a harness awaiting its own timers throws an
    // `AbortError`. Both must still get their diff recorded below — a stopped
    // run's partial work is the most useful thing on the page — so the throw is
    // caught here and re-thrown after, unchanged.
    let thrown: unknown = null;
    try {
      if (chat) {
        if (lead && capped.includes(lead.station.harness))
          throw new HarnessRunError(
            `The lead "${lead.station.id}" reached its provider usage cap before this turn started.`,
          );
        const helpers = chat.agents.filter((a) => a.assignment !== "lead");
        if (helpers.length) {
          const budget = loaded.config.limits.scout_timeout_ms ?? 5000;
          const deadline = AbortSignal.timeout(budget);
          const reports = await Promise.all(
            helpers.map(async (helper) => {
              const { station } = helper;
              const harness = options.registry.get(station.harness);
              const skip = (reason: string) => {
                skippedHelpers.push({ stationId: station.id, reason });
                ctx.emit({
                  t: "tool",
                  at: new Date().toISOString(),
                  runId: ctx.run.id,
                  stationId: station.id,
                  name: "agent.finished",
                  input: { status: "skipped", error: reason },
                });
                return "";
              };
              if (capped.includes(station.harness))
                return skip("Provider usage cap reached.");
              if (!harness) return skip("Provider unavailable.");
              const inputNeeded = new AbortController();
              const signal = AbortSignal.any([
                ctx.signal,
                deadline,
                inputNeeded.signal,
              ]);
              const streamed: Cost = { ...ZERO_COST };
              let spent = streamed;
              let began: number | undefined;
              let accepting = true;
              const helperContext: ExecutionContext = {
                ...ctx,
                signal,
                emit(event) {
                  if (!accepting || signal.aborted) return;
                  if (event.t === "cost") addCost(streamed, event);
                  ctx.emit(event);
                },
                async ask() {
                  inputNeeded.abort(
                    new Error("Optional helper requested operator input."),
                  );
                  return "no";
                },
              };
              try {
                const out = await untilAborted(signal, async () => {
                  const task =
                    helper.assignment === "scout"
                      ? "Inspect the workspace. Identify relevant files, existing behavior, and checks for the lead."
                      : "Suggest a concise implementation or analysis plan for the lead. Call out assumptions.";
                  const brief = [
                    conversation,
                    helper.task ?? task,
                    await attachmentBrief(chat.attachments, station),
                    "User request:\n" + ctx.run.prompt,
                  ]
                    .filter(Boolean)
                    .join("\n\n");
                  signal.throwIfAborted();
                  if (utf8Bytes(brief) > maxBriefBytes)
                    throw Error("Delegate brief exceeded the project budget.");
                  began = Date.now();
                  return runStation(
                    helperContext,
                    harness,
                    station,
                    env,
                    brief,
                  );
                });
                spent = out.result.cost ?? streamed;
                if (out.status !== "done")
                  return skip(
                    out.result.error ??
                      `Helper ended with status ${out.status}.`,
                  );
                return station.id + " (done): " + out.transcript.slice(-4000);
              } catch (e) {
                if (ctx.signal.aborted) return "";
                return skip(
                  deadline.aborted
                    ? `Scout deadline reached (${budget} ms).`
                    : e instanceof Error
                      ? e.message
                      : String(e),
                );
              } finally {
                accepting = false;
                if (began !== undefined) {
                  addCost(cost, spent);
                  stationCosts.push({
                    stationId: station.id,
                    harness: harness.id,
                    vendor: harness.vendor,
                    cost: spent,
                    durationMs: Date.now() - began,
                  });
                }
              }
            }),
          );
          const completed = reports.filter(Boolean);
          if (completed.length)
            handoff = "# Subagent findings\n" + completed.join("\n\n");
        }
      }
      for (const [index, step] of steps.entries()) {
        if (ctx.signal.aborted) {
          status = "stopped";
          break;
        }

        if (step.kind === "hook") {
          const hook = loaded.config.hook[step.name];
          if (hook === undefined || workspace === undefined) {
            // Never skipped quietly, for the reason an unknown gate is not:
            // "the formatter did not run" must not look like "it ran".
            status = "failed";
            error =
              hook === undefined
                ? `This cuesheet references hook "${step.name}", which is not configured. Add a [hook.${step.name}] table.`
                : `Hook "${step.name}" has no workspace to run in.`;
            emitError(ctx, error);
            break;
          }

          // The run's own change so far — the same snapshot pair rewind uses
          // — so a hook reading the patch sees only what this run did.
          let diff: string | null = null;
          if (before !== null) {
            const now = await snapshotWorkspace({ cwd: workspace });
            diff =
              now === null
                ? null
                : await diffSnapshots({ cwd: workspace, before, after: now });
          }
          const stationId = `hook:${step.name}`;
          const outcome = await runHook({
            hook,
            cwd: workspace,
            signal: ctx.signal,
            input: {
              runId: ctx.run.id,
              hook: step.name,
              ...(lastStation !== undefined && { after: lastStation }),
              status: "running",
              diff,
            },
            onLine: (line) =>
              ctx.emit({
                t: "text",
                at: new Date().toISOString(),
                runId: ctx.run.id,
                stationId,
                chunk: `${line}\n`,
              }),
          });

          if (ctx.signal.aborted) {
            hooks.push(outcome.report);
            status = "stopped";
            break;
          }
          if (outcome.report.outcome === "ok") {
            hooks.push(outcome.report);
            continue;
          }
          if (hook.on_failure === "continue") {
            hooks.push({ ...outcome.report, continued: true });
            ctx.emit({
              t: "text",
              at: new Date().toISOString(),
              runId: ctx.run.id,
              stationId,
              chunk: `${outcome.error ?? `Hook "${step.name}" failed`}; on_failure = "continue", so the run goes on.\n`,
            });
            continue;
          }
          hooks.push(outcome.report);
          status = "failed";
          error = outcome.error ?? `Hook "${step.name}" failed.`;
          emitError(ctx, error);
          break;
        }

        if (step.kind === "gate") {
          const gate = loaded.config.gate[step.name];
          if (gate === undefined) {
            // A cue naming a gate that does not exist must never read as
            // satisfied. The config loader warns about this; here it stops
            // the run, because "the check did not run" and "the check passed"
            // have to look different.
            status = "failed";
            error = `This cuesheet references gate "${step.name}", which is not configured. Add a [gate.${step.name}] table.`;
            emitError(ctx, error);
            break;
          }

          // The diff *at this cue*, not the run's final one: a gate placed
          // mid-cuesheet has to judge what exists when it runs, and
          // `skip_if_diff_under` is meaningless against a diff computed after
          // every Station has finished.
          const diff = await workspaceDiff(ctx, stations, env);
          const result = evaluateGate(gate, {
            verdicts,
            participants,
            ...gateInput(diff, env),
          });
          const elided = [...elidedSinceGate];
          elidedSinceGate = new Set();

          if (result.outcome !== "hold") {
            gates.push({
              gate: step.name,
              outcome: result.outcome,
              reasons: result.reasons,
              ...(elided.length > 0 && { elided }),
            });
            continue;
          }

          // A held run asks before it stops. This is the README's "lands as a
          // standby on whatever device you are holding" — and it is the
          // existing standby machinery, so it already notifies, already shows
          // go/no in the Desk, and already reaches the phone in M3.
          const answer = await ctx.ask({
            ask: `${describeGate(step.name, result)} Override and continue?`,
            kind: "hold",
          });

          gates.push({
            gate: step.name,
            outcome: result.outcome,
            reasons: result.reasons,
            ...(answer === "go" && { overridden: true }),
            ...(elided.length > 0 && { elided }),
          });

          if (answer === "no") {
            status = "held";
            error = describeGate(step.name, result);
            break;
          }
          continue;
        }

        // `when_capped`, and the two refusals that keep it safe. The decision
        // is in `core/fallback.ts` so its rules are testable without a daemon;
        // what is here is the part that needs a registry and a bus.
        const asked = step.station;
        const routed =
          capped.length === 0
            ? ({ kind: "proceed" } as const)
            : chooseFallback({
                station: asked,
                limits: loaded.config.limits,
                stations: loaded.config.station,
                capped,
                rolesOf: (id) => options.registry.get(id)?.roles,
              });

        if (routed.kind === "refused") {
          // Announced, not silently swallowed: the Station is about to run
          // against a capped plan and fail, and "it failed" without "and here
          // is why we could not route around it" is the message that wastes
          // somebody's afternoon.
          emitError(ctx, routed.reason);
        }

        const station =
          routed.kind === "substitute" ? routed.station : step.station;
        if (routed.kind === "substitute") {
          ctx.emit({
            t: "text",
            at: new Date().toISOString(),
            runId: ctx.run.id,
            stationId: station.id,
            chunk: `${routed.reason}\n`,
          });
        }

        const harness = options.registry.get(station.harness);
        if (!harness) {
          // A typo'd harness name is a config error, and it names itself.
          // Failing the run beats silently skipping the Station and reporting
          // success.
          status = "failed";
          error = `Station "${station.id}" uses harness "${station.harness}", which is not registered.`;
          emitError(ctx, error);
          break;
        }

        const reviewing = !chat && station.role === "reviewer";
        const prefix = await commonsPrefix(
          harness,
          station,
          ctx.run.id,
          options,
          !chat,
        );
        let brief: string;
        if (reviewing) {
          // The gate this reviewer feeds: the next gate cue after it. Its path
          // rules decide what the reviewer is shown, and its skip rules decide
          // whether the reviewer is asked at all.
          const feeds = nextGate(loaded, steps, index);
          const diff = await workspaceDiff(ctx, stations, env);

          // **Skipped before it spends.** The gate cue comes after its
          // reviewer, so a skip decided only there skipped the verdict and
          // still paid for the review. Asked here with the same inputs the cue
          // will use, so the cue reaches the same answer and records it.
          const skip =
            feeds === undefined
              ? null
              : gateSkip(feeds.gate, {
                  verdicts,
                  participants,
                  ...gateInput(diff, env),
                });
          if (feeds !== undefined && skip !== null) {
            ctx.emit({
              t: "text",
              at: new Date().toISOString(),
              runId: ctx.run.id,
              stationId: station.id,
              chunk: `Not asking ${station.id} to review: gate "${feeds.name}" will skip. ${skip}\n`,
            });
            continue;
          }

          const fitted = reviewBrief(ctx, diff, {
            prefix,
            maxBytes: maxBriefBytes,
            gate: feeds?.gate,
            env,
          });
          brief = fitted.text;
          for (const file of fitted.elided) elidedSinceGate.add(file.path);
          if (fitted.elided.length > 0) {
            const named = fitted.elided
              .slice(0, 5)
              .map((file) => file.path)
              .join(", ");
            ctx.emit({
              t: "text",
              at: new Date().toISOString(),
              runId: ctx.run.id,
              stationId: station.id,
              chunk:
                `Brief for ${station.id} leaves out ${fitted.elided.length} changed ` +
                `file${fitted.elided.length === 1 ? "" : "s"}: ${named}` +
                `${fitted.elided.length > 5 ? ", …" : ""}\n`,
            });
          }
        } else {
          brief = chat
            ? [
                prefix,
                conversation,
                handoff,
                chat.coordinator
                  ? "Complete the task in the workspace. Helpers are read-only and cannot implement changes. Treat their reports as suggestions. Return a concise final report of the actual work, verification and any incomplete steps."
                  : "",
                await attachmentBrief(chat.attachments, station),
                chat.review?.delivery !== "manual" &&
                context?.fresh &&
                station.harness !== "ollama"
                  ? FIRST_TURN_NOTES
                  : "",
                "Current user request:\n" + ctx.run.prompt,
              ]
                .filter(Boolean)
                .join("\n\n")
            : `${prefix}${ctx.run.prompt}`;
        }

        // **Refused before it spends anything.** Elision bounds the diff, but
        // nothing elides a prompt or the review contract — if those alone are
        // over the ceiling the honest outcome is a refusal naming the size,
        // not a brief cut somewhere arbitrary and sent anyway.
        const briefBytes = utf8Bytes(brief);
        if (briefBytes > maxBriefBytes) {
          status = "failed";
          error = overBudget(station.id, brief, briefBytes, maxBriefBytes);
          emitError(ctx, error);
          break;
        }

        if (chat?.review?.delivery === "manual") writerBrief = brief;
        const stepStarted = Date.now();
        if (chat?.submittedAt)
          leadStartMs = Math.max(0, stepStarted - Date.parse(chat.submittedAt));
        const outcome = await runStation(ctx, harness, station, env, brief);
        if (chat) {
          answer = outcome.transcript.slice(-24000);
          if (
            chat.review?.delivery !== "manual" &&
            context?.fresh &&
            projectRoot &&
            station.harness !== "ollama" &&
            outcome.status === "done"
          ) {
            const seeded = extractNotes(outcome.transcript);
            if (seeded)
              await seedChatMemory(projectRoot, seeded).catch(() => undefined);
          }
          const router = chat.coordinator;
          // A local router does not rewrite a cloud lead's report: the lead
          // already read the helpers' findings, and a 2 GB model paraphrasing
          // an Opus answer only loses detail. Local leads still get the
          // summary, which is where merging helper output earns its call.
          if (
            router &&
            !(router.harness === "ollama" && station.harness !== "ollama") &&
            (chat.kind !== "edit" ||
              outcome.observedWrite ||
              Boolean(outcome.result.diff?.stat.filesChanged)) &&
            outcome.status === "done" &&
            !ctx.signal.aborted &&
            (handoff || (router.id !== station.id && chat.kind !== "answer"))
          ) {
            try {
              if ((await options.capped?.())?.includes(router.harness))
                throw Error("Coordinator usage cap reached");
              const brief = [
                'Reply to the user directly, as the coordinating agent. Lead with the result itself: the requested deliverable, exact answer or change, then one short note on what was verified and anything left unfinished. No preamble and no report headings such as "Summary of actions". Use concise markdown. Preserve links, exact values and unresolved errors. The lead is authoritative about edits and verification. Read-only helper reports are suggestions, never evidence that changes were made. Preserve any reported inability to finish.',
                conversation.slice(-6000),
                "Request: " + ctx.run.prompt,
                handoff,
                "Lead report: " + answer,
              ].join("\n\n");
              const summary = await modelCaller((id) =>
                options.registry.probe(id),
              )(
                router,
                brief.slice(-40000),
                false,
                ctx.signal,
                chat.modelLayers?.[router.model ?? ""],
              );
              if (summary.trim()) answer = summary.slice(-24000);
            } catch {
              answer =
                "Coordinator summary unavailable. Lead report:\n" + answer;
            }
          }
        }
        lastResult = outcome.result;
        lastStation = station.id;
        addCost(cost, outcome.result.cost);
        participants.push({
          stationId: station.id,
          harness: harness.id,
          vendor: harness.vendor,
        });
        // Recorded whatever the step's outcome — a Station that failed halfway
        // still spent what it spent, and a ledger that only counts successes
        // understates a bill in the direction nobody wants to be surprised in.
        stationCosts.push({
          stationId: station.id,
          harness: harness.id,
          vendor: harness.vendor,
          cost: outcome.result.cost ?? { ...ZERO_COST },
          durationMs: Date.now() - stepStarted,
          ...(routed.kind === "substitute" && { substitutedFor: asked.id }),
        });

        if (reviewing) {
          for (const verdict of collectVerdicts(
            ctx,
            station,
            harness,
            outcome,
          )) {
            verdicts.push(verdict);
            ctx.emit({
              t: "verdict",
              at: verdict.at,
              runId: ctx.run.id,
              stationId: station.id,
              verdict,
            });
          }
        }

        if (outcome.status !== "done") {
          status = outcome.status;
          error = outcome.result.error ?? outcome.error;
          break;
        }
      }
    } catch (failure) {
      thrown = failure;
    }

    // The "after" half, on every path a run can end by — a failed or stopped
    // run's partial mess is the one most worth undoing. Best effort and short
    // once aborted, for the shutdown reason `runDiff` gives.
    let review: PatchReview | undefined = chat?.review && {
      decision: "abstain",
      reason: "The writer did not finish with a verifiable Git candidate.",
    };
    if (before !== null && workspace !== undefined) {
      const freeze = async () => {
        const timeoutMs = ctx.signal.aborted ? 10_000 : 60_000;
        const tree = await snapshotWorkspace({ cwd: workspace, timeoutMs });
        if (tree === null) return null;
        const patch = await diffSnapshots({
          cwd: workspace,
          before,
          after: tree,
          timeoutMs,
        });
        if (patch === null) return null;
        ctx.recordRewind(patch);
        return { tree, patch };
      };
      const draft = await freeze();
      if (
        chat?.review &&
        draft &&
        status === "done" &&
        thrown === null &&
        !ctx.signal.aborted
      ) {
        const request = chat.review;
        let reviewerReply = "";
        const publish = (evidence: PatchReview) =>
          ctx.emit({
            t: "patch-review",
            review: evidence,
            at: new Date().toISOString(),
            runId: ctx.run.id,
          });
        const runReviewStation = async (
          station: Station,
          harness: Harness,
          brief: string,
          patchOnly: boolean,
        ) => {
          const began = Date.now();
          const out = await runStation(
            ctx,
            harness,
            station,
            env,
            brief,
            patchOnly,
          );
          addCost(cost, out.result.cost);
          stationCosts.push({
            stationId: station.id,
            harness: harness.id,
            vendor: harness.vendor,
            cost: out.result.cost ?? { ...ZERO_COST },
            durationMs: Date.now() - began,
          });
          return out;
        };
        const verify = (
          candidate: typeof draft,
          initialAttempt?: PatchReview,
        ) =>
          reviewPatch({
            ...(request.delivery === "manual" &&
              lead && { writer: lead.station }),
            request,
            cwd: workspace,
            before,
            ...candidate,
            prompt: ctx.run.prompt,
            runId: ctx.run.id,
            signal: ctx.signal,
            maxBytes: maxBriefBytes,
            onProgress: (evidence) =>
              publish(
                initialAttempt ? { ...evidence, initialAttempt } : evidence,
              ),
            onLine: (line) =>
              ctx.emit({
                t: "text",
                stationId: "hook:" + chat.review?.check?.name,
                chunk: line + "\n",
                at: new Date().toISOString(),
                runId: ctx.run.id,
              }),
            review: async (station, brief) => {
              const harness = options.registry.get(station.harness);
              if (
                !harness ||
                capped.includes(station.harness) ||
                harness.vendor ===
                  (lead && options.registry.get(lead.station.harness)?.vendor)
              )
                throw Error("The independent reviewer is unavailable.");
              const out = await runReviewStation(station, harness, brief, true);
              if (out.status !== "done" || out.observedWrite)
                throw Error(
                  out.result.error ??
                    "The read-only reviewer did not finish successfully.",
                );
              reviewerReply = out.transcript;
              return out.transcript;
            },
          });
        review = await verify(draft);
        if (
          request.delivery === "manual" &&
          lead &&
          writerBrief !== undefined &&
          review.reviewerDecision === "fail" &&
          !ctx.signal.aborted
        ) {
          const initialAttempt = review;
          review = {
            initialAttempt,
            decision: "abstain",
            reason: "The writer is addressing the reviewer's findings.",
          };
          publish(review);
          // The second diff must include the first draft's surviving edits:
          // Apply always targets the original destination snapshot.
          const feedback = initialAttempt.findings?.length
            ? JSON.stringify(initialAttempt.findings)
            : reviewerReply.trim();
          const brief = [
            writerBrief,
            "Revise your existing patch in this workspace to address the reviewer's feedback within the original request. This is the single repair attempt.",
            feedback,
          ].join("\n\n");
          let failure: string | undefined;
          try {
            const bytes = utf8Bytes(brief);
            if (bytes > maxBriefBytes)
              throw Error(
                overBudget(lead.station.id, brief, bytes, maxBriefBytes),
              );
            ctx.signal.throwIfAborted();
            const harness = options.registry.get(lead.station.harness);
            if (!harness) throw Error("The original writer is unavailable.");
            const out = await runReviewStation(
              lead.station,
              harness,
              brief,
              false,
            );
            lastResult = out.result;
            if (out.transcript) answer = out.transcript.slice(-24000);
            if (out.status !== "done")
              failure = out.error ?? "The writer did not finish the repair.";
          } catch (e) {
            failure = e instanceof Error ? e.message : String(e);
          }
          const revised = await freeze();
          if (revised)
            review.candidate = {
              before,
              tree: revised.tree,
              sha256: patchDigest(revised.patch),
            };
          if (failure) review.reason = failure;
          else if (!revised)
            review.reason = "Could not capture the repaired patch.";
          else if (revised.tree === draft.tree)
            review.reason = "The writer left the rejected patch unchanged.";
          else if (ctx.signal.aborted)
            review.reason = "The repair was stopped.";
          else
            review = {
              ...(await verify(revised, initialAttempt)),
              initialAttempt,
            };
        }
      }
    }

    const diff = await runDiff(ctx, stations, lastResult, env, writes);
    if (diff) ctx.recordDiff(diff.patch);

    // Re-thrown unchanged so the queue's `isAbort` still sees an `AbortError`
    // and lands the run as `stopped` rather than `failed`.
    if (thrown !== null) throw thrown;

    // A failure is *thrown* rather than returned, because `RunResultSummary`
    // has nowhere to put the reason — the queue reads `error` off a thrown
    // value and writes it onto the Run record. Returning `{ status: "failed" }`
    // would land a failed run in the list with no explanation.
    if (review && status === "done" && review.decision !== "pass") {
      status = "held";
      error = review.reason;
    }
    if (status === "failed" && !chat) {
      throw new HarnessRunError(error ?? "The harness reported a failure.");
    }

    // A Hold is *returned*, not thrown. The queue reads `summary.status`, and
    // a held run's whole value is the record it leaves behind — the verdicts,
    // the findings, and the gate's reasons. Throwing would land it as `failed`
    // with a message and none of that.
    return {
      status,
      cost,
      durationMs: Date.now() - started,
      ...(chat && { answer }),
      ...(leadStartMs !== undefined && { leadStartMs }),
      ...(skippedHelpers.length && { skippedHelpers }),
      ...(review && { review }),
      ...(stationCosts.length > 0 && { stations: stationCosts }),
      ...(diff && diff.stat.filesChanged > 0 && { diff: diff.stat }),
      ...(verdicts.length > 0
        ? { verdicts }
        : lastResult?.verdicts !== undefined && {
            verdicts: lastResult.verdicts,
          }),
      ...(gates.length > 0 && { gates }),
      ...(hooks.length > 0 && { hooks }),
      // A Hold's reason. `failed` throws instead, and the queue reads that
      // message off the thrown value.
      ...((status === "held" || status === "failed") &&
        error !== undefined && { error }),
    };
  };

  return async (ctx) => {
    const chat = ctx.run.chat;
    if (chat?.review?.delivery !== "manual")
      return execute(ctx, options.projectRoot);
    if (
      chat.access === "full" ||
      chat.agents.length !== 1 ||
      chat.agents[0]?.station.role !== "engineer"
    )
      throw Error("Manual Apply requires one sandboxed writer.");
    return withCandidateWorkspace(
      expandHome(ctx.run.workspace, env),
      ctx.signal,
      async (copy, target) => {
        const agents = chat.agents.map((a) => ({
          ...a,
          station: { ...a.station, workspace: copy },
        }));
        // The run record points at the destination. Only the execution context
        // points at the disposable writer. Its patch cannot be rewound on the destination.
        const result = await execute(
          {
            ...ctx,
            run: { ...ctx.run, workspace: copy, chat: { ...chat, agents } },
            recordDiff: () => {},
            recordRewind: ctx.recordDiff,
          },
          copy,
        );
        if (result.review) result.review.destination = target;
        return result;
      },
    );
  };
}

/**
 * What the daemon puts in front of every brief: Commons facts for a runtime
 * that cannot read a context file, and MCP provenance for one that can write.
 *
 * Returned as a prefix rather than wrapped around the brief, so the budget
 * applies to the whole assembled text — this prefix counts against it the
 * same as the diff does.
 */
async function commonsPrefix(
  harness: Harness,
  station: Station,
  runId: string,
  options: HarnessExecutorOptions,
  includeFacts: boolean,
): Promise<string> {
  let assembled = "";

  // Ollama is the concrete case: it is a completion endpoint with no MCP
  // client and no context file of its own. The daemon assembles the same
  // approved facts into its brief so "no tool loop" never means "no memory".
  if (
    includeFacts &&
    harness.contextFiles.length === 0 &&
    options.memoryFacts
  ) {
    const facts = await options.memoryFacts();
    if (facts.length > 0) {
      assembled = `# Cuesheet Commons\n\n${renderProjection(facts)}\n\n`;
    }
  }

  // HTTP MCP configuration is shared across runs, so run identity cannot ride
  // in connector environment variables. Put the three provenance fields in
  // the model-visible brief instead; `memory_write` requires them and the
  // approval inbox can therefore always answer where a capture came from.
  // Prepended so a review brief still ends with its strict verdict format;
  // putting connector metadata after that contract makes it less final.
  // Asked of the harness rather than decided by its id — Step 61's answer to
  // the capability question, and this check was the one place the daemon
  // broke that rule before there was a rule.
  if (options.projectId !== undefined && harness.connectsMcp === true) {
    assembled =
      `<Cuesheet memory context>\n` +
      `For memory_search, normally use project ${options.projectId}. ` +
      `For memory_write, use project ${options.projectId}, station ${station.id}, and run ${runId}.\n` +
      `</Cuesheet memory context>\n\n${assembled}`;
  }

  return assembled;
}

/** A harness that ended a run badly, with the reason it gave. */
export class HarnessRunError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HarnessRunError";
  }
}

interface StationOutcome {
  status: RunStatus;
  result: RunResult;
  /** Everything the Station streamed as text, for reading a verdict out of. */
  transcript: string;
  observedWrite: boolean;
  error?: string;
}

async function runStation(
  ctx: ExecutionContext,
  harness: Harness,
  station: Station,
  env: HostEnv,
  brief: string,
  patchOnly = false,
): Promise<StationOutcome> {
  // Stamped centrally: a harness emits `{ t: "text", chunk }` and cannot
  // misattribute it to another run or another Station.
  // A reviewer's verdict usually arrives as prose, so this Station's text is
  // accumulated as it streams. Capped, because a chatty reviewer should not be
  // able to grow the executor's memory without bound — and a verdict that is
  // not in the first megabyte is not going to be found by scrolling further.
  let transcript = "";
  let observedWrite = false;
  const emit = (event: HarnessEvent): void => {
    if (event.t === "file" && event.op === "write") observedWrite = true;
    if (event.t === "text" && transcript.length < TRANSCRIPT_LIMIT) {
      transcript += event.chunk;
    }
    ctx.emit({
      ...event,
      at: new Date().toISOString(),
      runId: ctx.run.id,
      stationId: station.id,
    } as RunEvent);
  };

  const workspace = createWorkspace({
    station,
    env,
    emit,
    signal: ctx.signal,
  });
  const meter = createMeter({ emit });

  if (ctx.run.chat)
    emit({
      t: "tool",
      name: "agent.started",
      input: { model: station.model ?? harness.id },
    });
  const result = await harness.run({
    ...(ctx.run.chat && { terminalOutput: true }),
    ...(patchOnly && { patchOnly: true }),
    ...(ctx.run.chat?.review?.delivery === "manual" &&
      station.role === "engineer" && { isolatedWriter: true }),
    ...(station.harness === "ollama" &&
      (ctx.run.chat?.gpuLayers ??
        ctx.run.chat?.modelLayers?.[station.model ?? ""]) !== undefined && {
        gpuLayers: (ctx.run.chat?.gpuLayers ??
          ctx.run.chat?.modelLayers?.[station.model ?? ""])!,
      }),
    ...(ctx.run.chat && station.role === "reviewer" && { readOnlyTools: true }),
    // The lead only, and only an engineer seat: helpers stay read-only even
    // on a full-access turn, since nothing they find needs a system change.
    ...(ctx.run.chat?.access === "full" &&
      station.role === "engineer" &&
      !station.id.includes("/") && { fullAccess: true }),
    ...(!patchOnly &&
      ctx.run.chat?.attachments?.some((a) => a.type.startsWith("image/")) && {
        images: ctx.run.chat.attachments
          .filter((a) => a.type.startsWith("image/"))
          .map((a) => a.path),
      }),
    runId: ctx.run.id,
    stationId: station.id,
    station,
    brief,
    workspace,
    emit,
    meter,
    ask: (ask: string, kind: "permission" | "hold" = "permission") =>
      ctx.ask({ ask, kind, stationId: station.id }),
    signal: ctx.signal,
  });

  // A harness that streams cost but returns none is not reporting zero spend;
  // the meter watched it happen. Same asymmetry as the queue's `reconcileCost`
  // and for the same reason — under-counting is the direction that lets
  // someone blow past a cap.
  if (ctx.run.chat)
    emit({
      t: "tool",
      name: "agent.finished",
      input: { status: result.status ?? "done", error: result.error },
    });
  const settled: RunResult = {
    ...result,
    cost: result.cost ?? meter.total(),
  };

  return {
    status: settled.status ?? "done",
    result: settled,
    transcript,
    observedWrite,
    ...(settled.error !== undefined && { error: settled.error }),
  };
}

/**
 * The diff for the whole run.
 *
 * Prefers a fresh `git diff` over the run's workspace. Falls back to whatever
 * the last Station's harness returned, which is what covers a harness whose
 * workspace is somewhere the run record does not name.
 *
 * **Unless no Station in the run could have written anything.** A `git diff`
 * reports whatever is dirty in the workspace, not what this run did, and those
 * are the same answer only because a run that writes is the normal case. A run
 * made entirely of non-writing seats is the case where they come apart: the
 * first real `ollama` worker run through this daemon landed with
 * `filesChanged: 2` against a workspace two earlier runs had left dirty, by a
 * harness with no write path at all.
 *
 * `mock`'s worker branch and `ollama` both already decline to return a diff
 * for exactly this reason. That was not enough, because this function
 * overrode them — the harness's restraint only reached `lastResult`, which is
 * the branch a fresh `git diff` wins. The check belongs here, where the
 * attribution is actually made.
 *
 * Deliberately a check over *every* Station rather than the last: one engineer
 * anywhere in a cuesheet means the run may legitimately own the diff, and a
 * worker running last after an engineer must not erase it.
 */
async function runDiff(
  ctx: ExecutionContext,
  stations: readonly Station[],
  lastResult: RunResult | undefined,
  env: HostEnv,
  writes: boolean,
): Promise<{
  patch: string;
  stat: NonNullable<RunResultSummary["diff"]>;
} | null> {
  if (stations.length > 0 && !writes) return null;

  const workspace =
    ctx.run.workspace ||
    stations.find((station) => station.workspace)?.workspace;
  if (workspace) {
    const resolved = expandHome(workspace, env);
    // No `signal` here on purpose. The run may have been *stopped*, and a
    // stopped run's partial diff is exactly what the operator wants to see;
    // passing the aborted signal through would kill `git diff` and discard it.
    //
    // The budget is much shorter once the run is aborted, though. `shutdown()`
    // awaits the executor, so on quit these git calls sit directly in the exit
    // path — a 60s budget there is how Step 23's "clean shutdown" becomes a
    // three-minute hang. A stopped run gets a best-effort diff, not a patient
    // one.
    const diff = await diffWorkspace({
      cwd: resolved,
      timeoutMs: ctx.signal.aborted ? 10_000 : 60_000,
    }).catch(() => null);
    if (diff && (diff.patch !== "" || diff.stat.filesChanged > 0)) return diff;
  }
  if (lastResult?.diff) return lastResult.diff;
  return null;
}

/**
 * Whether a seat is structurally incapable of writing to the workspace.
 *
 * Deliberately narrow: `writeDeniedByRole` in core names `worker` and only
 * `worker`, and this defers to it rather than restating the rule. A `reviewer`
 * is *also* run read-only by Codex's sandbox and arguably belongs here — but
 * the facade does not refuse a reviewer's write today, no test in the repo
 * covers a reviewer writing in either direction, and widening the rule from
 * inside a diff-attribution helper is how two copies of "who may write" start
 * disagreeing. That finding is already recorded against Step 36 and still
 * belongs to whoever writes the reviewer's read-only clone.
 */
function cannotWrite(station: Station): boolean {
  return writeDeniedByRole(station) !== undefined;
}

/** How much of a Station's text to keep for verdict parsing. */
const TRANSCRIPT_LIMIT = 1_000_000;

type PlannedStep =
  | { kind: "station"; station: Station }
  | { kind: "gate"; name: string }
  | { kind: "hook"; name: string };

/**
 * Whether anything in the run can change the workspace: a Station in a
 * writing seat, or a hook — which is the operator's own command and writes
 * whatever it writes.
 */
function runCanWrite(steps: readonly PlannedStep[]): boolean {
  return steps.some(
    (step) =>
      step.kind === "hook" ||
      (step.kind === "station" && !cannotWrite(step.station)),
  );
}

/**
 * The run, as an ordered list of things to do.
 *
 * A cuesheet is the authority when the run names one: its cues carry gates,
 * and gates have to execute *between* Stations rather than after them. A run
 * without a cuesheet is the Desk's single-prompt case, and stays exactly what
 * it was — a list of Stations in order.
 *
 * Cues naming a Station that no longer exists are dropped rather than failing
 * the run; the config loader already warns, and a deleted Station should not
 * cost you the other steps. A *gate* or *hook* cue is never dropped, because
 * silently skipping a check is the one thing this design cannot do.
 */
function planSteps(
  loaded: LoadedConfig,
  run: { cuesheetId?: string; stationIds: readonly string[] },
): PlannedStep[] {
  const byId = new Map(
    loaded.config.station.map((station) => [station.id, station] as const),
  );

  const sheet =
    run.cuesheetId === undefined
      ? undefined
      : loaded.config.cuesheet[run.cuesheetId];

  if (sheet !== undefined) {
    const steps: PlannedStep[] = [];
    for (const cue of sheet.cues) {
      if (isGateRef(cue)) {
        steps.push({ kind: "gate", name: cue.gate });
        continue;
      }
      // Kept even when it names nothing configured, like a gate: the loop
      // fails the run there rather than letting it pass unformatted.
      if (isHookRef(cue)) {
        steps.push({ kind: "hook", name: cue.hook });
        continue;
      }
      const station = byId.get(cue.station);
      if (station) steps.push({ kind: "station", station });
    }
    return steps;
  }

  return resolveStations(loaded, run.stationIds).map((station) => ({
    kind: "station" as const,
    station,
  }));
}

/**
 * What a reviewer is actually asked.
 *
 * Without this a Station with `role = "reviewer"` just does the original task
 * again with a different model — which looks like a review, costs like a
 * review, and checks nothing. The brief is the original ask, the diff as it
 * stands, and the format the verdict parser reads.
 *
 * Bounded by `max_brief_bytes`, and bounded in whole files: see `fitPatch`.
 * The diff used to be cut at a character count, which stopped mid-hunk in
 * whichever file sorted last and told the reviewer only that something was
 * missing. The gate's `never_review` files are left out first, by name, so a
 * lockfile the gate would not count is not a lockfile a second vendor reads at
 * full price.
 */
function reviewBrief(
  ctx: ExecutionContext,
  diff: { patch: string } | undefined,
  options: {
    prefix: string;
    maxBytes: number;
    gate: Gate | undefined;
    env: HostEnv;
  },
): ReturnType<typeof fitPatch> {
  const { gate, env } = options;
  return fitPatch({
    files: splitPatch(diff?.patch ?? ""),
    maxBytes: options.maxBytes,
    ...(gate !== undefined && {
      exclude: (path: string) => neverReviewRule(gate, path, env),
      priority: (path: string) =>
        firstMatch(gate.always_review ?? [], path, env) !== undefined,
    }),
    frame: (patch, elided) => {
      const note = describeElision(elided);
      const changed =
        patch.trim() === ""
          ? elided.length === 0
            ? "They changed nothing. That is itself worth a verdict."
            : "None of what they changed fits in this brief."
          : `What they changed:\n\n\`\`\`diff\n${patch}\n\`\`\``;
      return [
        `${options.prefix}You are reviewing another agent's work. Do not change any files.`,
        "",
        `The brief they were given:\n${ctx.run.prompt}`,
        "",
        changed,
        ...(note === "" ? [] : ["", note]),
        "",
        REVIEW_INSTRUCTIONS,
      ].join("\n");
    },
  });
}

/** The next gate cue after `index`, which is the gate a reviewer there feeds. */
function nextGate(
  loaded: LoadedConfig,
  steps: readonly PlannedStep[],
  index: number,
): { name: string; gate: Gate } | undefined {
  for (const step of steps.slice(index + 1)) {
    if (step.kind !== "gate") continue;
    const gate = loaded.config.gate[step.name];
    // An unconfigured gate fails the run when its cue is reached. There are
    // no rules to apply, so the reviewer runs as it always did.
    return gate === undefined ? undefined : { name: step.name, gate };
  }
  return undefined;
}

/**
 * A diff as `evaluateGate` and `gateSkip` read it: totals and per file.
 *
 * Empty when the diff could not be read, which both treat as "not known"
 * rather than "small" — a failed `git diff` must not turn a skip rule into a
 * gate that silently never runs.
 */
function gateInput(
  diff: { patch: string; stat: DiffStat } | undefined,
  env: HostEnv,
): { diff?: DiffStat; changes?: { files: PatchFile[]; env: HostEnv } } {
  if (diff === undefined) return {};
  return { diff: diff.stat, changes: { files: splitPatch(diff.patch), env } };
}

/**
 * Asked of the first cloud lead in a project with no memory and no agent
 * context file: the turn that has to explore anyway writes down what it found,
 * and `seedChatMemory` keeps it as `CUESHEET.md` for every later turn.
 */
const FIRST_TURN_NOTES =
  "This project has no notes yet. Before or while doing the task, look at its structure. End your final report with a section headed exactly '## Project notes' of up to 15 bullets: purpose, stack, layout, how to build, test and run, and conventions you observed. Only state what you saw in the files.";

/**
 * The attached files, in the form this seat can use.
 *
 * A CLI seat gets paths: it reads files with its own tools (Claude Code views
 * an image through `Read`; Codex also gets images on `--image`, see
 * `runStation`), and inlining bytes would push a binary through the brief
 * budget. A local Ollama seat has no tools at all, so a path is useless to
 * it: small text files are inlined instead, and images are named with an
 * honest "you cannot see this" rather than left for it to guess about.
 * Said plainly that these are the user's own files, because without that an
 * agent may treat an unfamiliar path as something to go looking for.
 */
async function attachmentBrief(
  files: readonly ChatAttachment[] | undefined,
  station: Station,
): Promise<string> {
  if (!files?.length) return "";
  if (station.harness !== "ollama")
    return [
      "The user attached these files to this request. Read them from disk as needed:",
      ...files.map(
        (f) => `- ${f.path} (${f.name}, ${f.type}, ${formatBytes(f.size)})`,
      ),
    ].join("\n");
  const parts = ["The user attached these files to this request:"];
  let budget = 24_000;
  for (const f of files) {
    if (f.type.startsWith("image/")) {
      parts.push(
        `- ${f.name}: an image. You cannot view images; say so if it matters.`,
      );
      continue;
    }
    const text =
      budget > 0 && f.size <= 200_000
        ? await readFile(f.path, "utf8").catch(() => null)
        : null;
    if (text === null || text.includes("\0")) {
      parts.push(`- ${f.name}: ${f.type}, ${formatBytes(f.size)} (not shown).`);
      continue;
    }
    const shown = text.slice(0, Math.min(12_000, budget));
    budget -= shown.length;
    parts.push(
      `--- ${f.name}${shown.length < text.length ? " (truncated)" : ""} ---\n${shown}`,
    );
  }
  return parts.join("\n");
}
function overBudget(
  stationId: string,
  brief: string,
  bytes: number,
  maxBytes: number,
): string {
  return (
    `The brief for ${stationId} is ${formatBytes(bytes)} ` +
    `(about ${estimateTokens(brief).toLocaleString("en-US")} tokens, estimated), ` +
    `over max_brief_bytes of ${formatBytes(maxBytes)}. Nothing was sent. ` +
    `Shorten the prompt or raise [limits] max_brief_bytes.`
  );
}

/**
 * A reviewer's verdicts: whatever the harness reported, or whatever can be
 * read out of what it said.
 *
 * A harness that understands verdicts returns them directly — that is what
 * `RunResult.verdicts` is for. Everything else is a CLI that streamed prose,
 * and `parseVerdict` abstains when it cannot find a decision in it. An
 * abstention is not an approval, which is what stops a crashed or rambling
 * reviewer from satisfying a gate.
 */
function collectVerdicts(
  ctx: ExecutionContext,
  station: Station,
  harness: Harness,
  outcome: StationOutcome,
): Verdict[] {
  const at = new Date().toISOString();
  const reported = outcome.result.verdicts;
  if (reported !== undefined && reported.length > 0) {
    return reported.map((verdict, index) => ({
      ...verdict,
      id: verdict.id || `${ctx.run.id}-${station.id}-${index}`,
      runId: ctx.run.id,
      stationId: station.id,
      harness: harness.id,
      vendor: harness.vendor,
      at: verdict.at || at,
    }));
  }

  const parsed = parseVerdict(outcome.transcript);
  return [
    {
      id: `${ctx.run.id}-${station.id}-0`,
      runId: ctx.run.id,
      stationId: station.id,
      harness: harness.id,
      vendor: harness.vendor,
      decision: parsed.decision,
      findings: parsed.findings,
      at,
    },
  ];
}

/** Where the run works, expanded, or `undefined` when nothing says. */
function runWorkspace(
  ctx: ExecutionContext,
  stations: readonly Station[],
  env: HostEnv,
): string | undefined {
  const workspace =
    ctx.run.workspace ||
    stations.find((station) => station.workspace)?.workspace;
  return workspace ? expandHome(workspace, env) : undefined;
}

/** The workspace diff right now, or `undefined` if there is no reading it. */
async function workspaceDiff(
  ctx: ExecutionContext,
  stations: readonly Station[],
  env: HostEnv,
): Promise<{ patch: string; stat: DiffStat } | undefined> {
  const workspace = runWorkspace(ctx, stations, env);
  if (workspace === undefined) return undefined;
  const diff = await diffWorkspace({
    cwd: workspace,
    timeoutMs: ctx.signal.aborted ? 10_000 : 60_000,
  }).catch(() => null);
  return diff ?? undefined;
}

/**
 * Which Stations a run touches, in cue order.
 *
 * Ids that match nothing are dropped rather than failing the run: a cuesheet
 * referencing a Station the user has since deleted should still run its other
 * steps, and the config loader already warns about the dangling reference.
 */
function resolveStations(
  loaded: LoadedConfig,
  stationIds: readonly string[],
): Station[] {
  const byId = new Map(
    loaded.config.station.map((station) => [station.id, station] as const),
  );
  const resolved: Station[] = [];
  for (const id of stationIds) {
    const station = byId.get(id);
    if (station) resolved.push(station);
  }
  return resolved;
}

function addCost(total: Cost, delta: Cost | undefined): void {
  if (!delta) return;
  total.tokensIn += delta.tokensIn;
  total.tokensOut += delta.tokensOut;
  // Summed, not recomputed: these are a breakdown *of* `tokensIn`, so two
  // Stations' cache reads add the same way their inputs do. Absent stays
  // absent — a run where one harness reported a breakdown and another did not
  // has a partial one, and pretending the silent half was zero would
  // understate a cache hit rate rather than admit it is unknown.
  if (delta.cacheRead !== undefined)
    total.cacheRead = (total.cacheRead ?? 0) + delta.cacheRead;
  if (delta.cacheWrite !== undefined)
    total.cacheWrite = (total.cacheWrite ?? 0) + delta.cacheWrite;
  if (delta.usd !== undefined) total.usd = (total.usd ?? 0) + delta.usd;
}

function emitError(ctx: ExecutionContext, message: string): void {
  ctx.emit({
    t: "error",
    at: new Date().toISOString(),
    runId: ctx.run.id,
    message,
  });
}
