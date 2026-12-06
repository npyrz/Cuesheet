import { memo, useEffect, useMemo, useState } from "react";
import type { ChatTurn, Run, RunEvent, Station } from "@cuesheet/core";
import { isTerminalStatus } from "@cuesheet/core/types";
import {
  agentLines,
  agentState,
  compact,
  telemetry,
  type AgentState,
} from "../agents.js";
import {
  elapsed,
  providerName,
  routeLines,
  seatLabel,
  seatModel,
  windowRows,
  type DefaultModels,
  type WindowState,
} from "../routing.js";

const emptyEvents: RunEvent[] = [];
const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** Re-renders every `ms` while `on`, for spinners and live timers. */
export function useTick(on: boolean, ms: number): number {
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setN((x) => x + 1), ms);
    return () => clearInterval(t);
  }, [on, ms]);
  return n;
}

// ── Agent output: what each agent ran. Not the user's own terminal pane. ────

const ROLE_GLYPH: Record<string, string> = {
  lead: "◆",
  planner: "◇",
  scout: "◈",
};

/** A sparkline of how busy an agent has been over the last minute. */
function Pulse({ values }: { values: number[] }) {
  return (
    <span className="agent-pulse" aria-hidden="true">
      {values.map((v, i) => (
        <i key={i} style={{ height: `${String(Math.max(8, v * 100))}%` }} />
      ))}
    </span>
  );
}

/**
 * The route as a circuit: the router that chose, the helpers it briefed, and
 * the lead they report to. Each node lights with its agent's real state; the
 * links flow while work is moving along them.
 */
function Topology({
  run,
  states,
  known,
}: {
  run: Run;
  states: Record<string, AgentState>;
  /** Probed defaults, already emptied by the caller for a finished run. */
  known: DefaultModels;
}) {
  const chat = run.chat!;
  const helpers = chat.agents.filter((a) => a.assignment !== "lead");
  const lead = chat.agents.find((a) => a.assignment === "lead");
  const live = !isTerminalStatus(run.status);
  const node = (
    key: string,
    role: string,
    label: string,
    state: AgentState | "router",
  ) => (
    <div className="ops-node" data-state={state} key={key}>
      <span className="ops-hex" aria-hidden="true">
        {ROLE_GLYPH[role] ?? "◎"}
      </span>
      <b>{role}</b>
      <small title={label}>{label}</small>
    </div>
  );
  const helpersBusy = helpers.some((h) => states[h.station.id] === "running");
  return (
    <div className="ops-graph" aria-label="Agent topology">
      {node(
        "router",
        "router",
        chat.coordinator ? seatLabel(chat.coordinator, known) : "built-in",
        "router",
      )}
      <span
        className="ops-link"
        data-flow={(live && (helpersBusy || !helpers.length)) || undefined}
      />
      {helpers.length > 0 && (
        <>
          <div className="ops-column">
            {helpers.map((h) =>
              node(
                h.station.id,
                h.assignment,
                seatLabel(h.station, known),
                states[h.station.id] ?? "queued",
              ),
            )}
          </div>
          <span
            className="ops-link"
            data-flow={
              (live && lead && states[lead.station.id] === "running") ||
              undefined
            }
          />
        </>
      )}
      {lead &&
        node(
          lead.station.id,
          "lead",
          seatLabel(lead.station, known),
          states[lead.station.id] ?? "queued",
        )}
      {chat.review?.reviewer && (
        <>
          <span className="ops-link" />
          {node(
            chat.review.reviewer.id,
            "reviewer",
            seatLabel(chat.review.reviewer, known),
            states[chat.review.reviewer.id] ?? "queued",
          )}
        </>
      )}
    </div>
  );
}

/**
 * The agent panel: a header of mission telemetry, the route as a circuit,
 * and one console per agent with its own telemetry and controls.
 *
 * Window state (minimize, maximize, close) belongs to the run being shown:
 * a new turn opens every console again, because a closed one on the last
 * turn says nothing about this one.
 */
export const AgentOutput = memo(function AgentOutput({
  run,
  events,
  defaults,
}: {
  run: Run | undefined;
  events: RunEvent[];
  /** The CLIs' current defaults — applied only while this run is live. */
  defaults: DefaultModels;
}) {
  const [state, setState] = useState<Record<string, WindowState>>({});
  // Per console, and outliving the run: someone who opened the raw stream to
  // debug a harness wants it on the next turn too. Concise is the default.
  const [raw, setRaw] = useState<Record<string, boolean>>({});
  const runId = run?.id;
  useEffect(() => setState({}), [runId]);
  const live = !!run && !isTerminalStatus(run.status);
  useTick(live, 1000);
  const now = Date.now();
  const groups = useMemo(() => {
    const byAgent = new Map<string, RunEvent[]>();
    for (const e of events)
      if ("stationId" in e) {
        let arr = byAgent.get(e.stationId);
        if (!arr) byAgent.set(e.stationId, (arr = []));
        arr.push(e);
      }
    return byAgent;
  }, [events]);
  if (!run?.chat)
    return (
      <div className="ops ops-idle">
        <div className="ops-radar" aria-hidden="true">
          <i />
        </div>
        <p>Standing by</p>
        <small>
          Send a task and the coordinator brings agents online here: the lead,
          plus up to two helpers, each with a live console.
        </small>
      </div>
    );
  const reviewer = run.chat.review?.reviewer;
  const agents = [
    ...run.chat.agents,
    ...(reviewer
      ? [
          {
            station: reviewer,
            assignment: "reviewer",
            task: "Review the candidate patch",
          },
        ]
      : []),
  ];
  const states: Record<string, AgentState> = {};
  for (const a of agents)
    states[a.station.id] = agentState(
      groups.get(a.station.id) ?? emptyEvents,
      run,
    );
  const set = (id: string, s: WindowState) =>
    setState((old) => ({ ...old, [id]: s }));
  const closed = agents.filter((a) => state[a.station.id] === "closed");
  const rows = windowRows(
    agents.map((a) => ({ id: a.station.id, lead: a.assignment === "lead" })),
    state,
  );
  const total = telemetry(events, now, live);
  const online = Object.values(states).filter((s) => s === "running").length;
  // A finished run keeps the labels it was recorded with: today's default
  // says nothing about which model ran last week.
  const known: DefaultModels = live ? defaults : {};
  return (
    <div className="ops" data-live={live || undefined}>
      <div className="ops-hud">
        <div>
          <small>mission</small>
          <b data-status={run.status}>{run.status}</b>
        </div>
        <div>
          <small>t+</small>
          <b>{elapsed(total.ms)}</b>
        </div>
        <div>
          <small>online</small>
          <b>
            {online}/{agents.length}
          </b>
        </div>
        <div>
          <small>ops</small>
          <b>{compact(total.tools)}</b>
        </div>
        <div>
          <small>files</small>
          <b>{compact(total.files)}</b>
        </div>
        <div>
          <small>tokens</small>
          <b>{compact(total.tokens)}</b>
        </div>
      </div>
      <Topology run={run} states={states} known={known} />
      {closed.length > 0 && (
        <div className="term-restore">
          <span>
            {closed.length} offline:{" "}
            {closed.map((a) => (
              <button
                key={a.station.id}
                onClick={() => set(a.station.id, "open")}
              >
                {a.assignment}
              </button>
            ))}
          </span>
          <button onClick={() => setState({})}>restore all</button>
        </div>
      )}
      <div className="term-grid" style={{ gridTemplateRows: rows }}>
        {agents
          .filter((a) => state[a.station.id] !== "closed")
          .map(({ station, assignment, task }) => {
            const stream = groups.get(station.id) ?? emptyEvents;
            const status = states[station.id]!;
            const win = state[station.id] ?? "open";
            const anyMax = agents.some((a) => state[a.station.id] === "max");
            const folded = win === "min" || (anyMax && win !== "max");
            const t = telemetry(stream, now, status === "running");
            const showRaw = raw[assignment] ?? false;
            const lines = agentLines(stream, 400, showRaw);
            return (
              <section
                className="term"
                data-state={status}
                data-window={folded ? "min" : win}
                data-lead={assignment === "lead" || undefined}
                key={run.id + station.id}
              >
                <header
                  onDoubleClick={(e) => {
                    // Two quick clicks on a control are two clicks, not a
                    // request to maximize. Otherwise a double click on
                    // minimize also maximizes that console and folds the
                    // others, which reads as the other agents going blank.
                    if ((e.target as HTMLElement).closest("button")) return;
                    set(station.id, win === "max" ? "open" : "max");
                  }}
                >
                  <span className="term-role">
                    <span aria-hidden="true">
                      {ROLE_GLYPH[assignment] ?? "◎"}
                    </span>
                    {assignment}
                  </span>
                  <span className="term-model">
                    {seatLabel(station, known)}
                  </span>
                  <span className="term-state">{status}</span>
                  <span className="term-controls">
                    <button
                      className="term-view"
                      aria-pressed={showRaw}
                      aria-label={"Raw output for " + assignment}
                      title={
                        showRaw
                          ? "Showing commands and output. Click for updates."
                          : "Showing updates. Click for commands and output."
                      }
                      onClick={() =>
                        setRaw((old) => ({ ...old, [assignment]: !showRaw }))
                      }
                    >
                      raw
                    </button>
                    <button
                      aria-label={
                        (folded ? "Restore " : "Minimize ") + assignment
                      }
                      title={folded ? "Restore" : "Minimize"}
                      onClick={() => set(station.id, folded ? "open" : "min")}
                    >
                      {folded ? "▢" : "–"}
                    </button>
                    <button
                      aria-label={
                        (win === "max" ? "Unmaximize " : "Maximize ") +
                        assignment
                      }
                      title={win === "max" ? "Unmaximize" : "Maximize"}
                      onClick={() =>
                        set(station.id, win === "max" ? "open" : "max")
                      }
                    >
                      {win === "max" ? "❐" : "□"}
                    </button>
                    <button
                      aria-label={"Close " + assignment}
                      title="Close"
                      onClick={() => set(station.id, "closed")}
                    >
                      ×
                    </button>
                  </span>
                </header>
                {!folded && (
                  <div className="term-telemetry">
                    <span>
                      <small>t+</small>
                      {elapsed(t.ms)}
                    </span>
                    <span>
                      <small>ops</small>
                      {compact(t.tools)}
                    </span>
                    <span>
                      <small>files</small>
                      {compact(t.files)}
                    </span>
                    <span>
                      <small>tok</small>
                      {compact(t.tokens)}
                    </span>
                    <Pulse values={t.activity} />
                  </div>
                )}
                {!folded && task && <p className="term-task">{task}</p>}
                {!folded && (
                  <div
                    className="term-out"
                    data-view={showRaw ? "raw" : "updates"}
                    role="log"
                    tabIndex={0}
                    aria-label={assignment + " output"}
                    // Follows the newest line only while the reader is at the
                    // bottom. Each console scrolls on its own now, and the
                    // one-second tick re-renders it: snapping on every render
                    // would pull someone reading back down once a second.
                    onScroll={(e) => {
                      const n = e.currentTarget;
                      const atEnd =
                        n.scrollHeight - n.scrollTop - n.clientHeight < 24;
                      n.dataset["follow"] = atEnd ? "" : "off";
                    }}
                    ref={(node) => {
                      if (node && node.dataset["follow"] !== "off")
                        node.scrollTop = node.scrollHeight;
                    }}
                  >
                    {lines.length ? (
                      lines.map((l, i) => (
                        <div key={i} data-kind={l.kind}>
                          {l.text}
                          {l.count !== undefined && (
                            <span className="term-count">×{l.count}</span>
                          )}
                        </div>
                      ))
                    ) : (
                      <div data-kind="meta">
                        {status === "running"
                          ? "working…"
                          : status !== "queued"
                            ? "no recorded output"
                            : assignment === "lead" && agents.length > 1
                              ? "awaiting helper reports…"
                              : "queued for launch…"}
                      </div>
                    )}
                  </div>
                )}
              </section>
            );
          })}
      </div>
    </div>
  );
});

// ── Routing card ────────────────────────────────────────────────────────────

/**
 * Shown while the coordinator is choosing. The candidates are the daemon's
 * real roster for this project; the scan highlight is decoration over real
 * data, and it says "routing", never a decision it has not made.
 */
export function RoutingPending({
  candidates,
  defaults,
}: {
  candidates: Station[];
  defaults: DefaultModels;
}) {
  const tick = useTick(true, 90);
  const local = candidates.filter((c) => c.harness === "ollama");
  const router = local.at(-1) ?? candidates[0];
  const scan = candidates.length
    ? Math.floor(tick / 5) % candidates.length
    : -1;
  return (
    <div className="route-card" data-state="pending" aria-live="polite">
      <div className="route-head">
        <span className="route-spin">{SPIN[tick % SPIN.length]}</span>
        <b>routing</b>
        <span>
          {router
            ? `asking ${router.harness === "ollama" ? "local " : ""}coordinator…`
            : "reading roster…"}
        </span>
      </div>
      <ul className="route-roster">
        {candidates.map((c, i) => (
          <li key={c.id} data-scan={i === scan || undefined}>
            <span>{i === scan ? "›" : " "}</span>
            {seatModel(c, defaults)}
            <small>
              {c.harness === "ollama"
                ? "local · free"
                : providerName(c.harness) +
                  (c.role === "engineer" ? " · can edit" : " · read only")}
            </small>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The decision, typed out once when it first arrives and shown whole when a
 * chat is reopened — replaying the animation on history would be theatre.
 */
export function RoutingDecision({
  chat,
  animate,
}: {
  chat: ChatTurn;
  animate: boolean;
}) {
  const lines = useMemo(() => routeLines(chat), [chat]);
  const total = lines.reduce((n, l) => n + l.value.length + l.key.length, 0);
  const [shown, setShown] = useState(animate ? 0 : Infinity);
  useEffect(() => {
    if (!animate) return;
    const step = Math.max(2, Math.ceil(total / 45));
    const t = setInterval(
      () =>
        setShown((n) => {
          if (n >= total) {
            clearInterval(t);
            return Infinity;
          }
          return n + step;
        }),
      22,
    );
    return () => clearInterval(t);
  }, [animate, total]);
  let budget = shown;
  return (
    <div className="route-card" data-state="done">
      {lines.map((l, i) => {
        const keyPart = l.key.slice(0, Math.max(0, budget));
        budget -= l.key.length;
        const valuePart = l.value.slice(0, Math.max(0, budget));
        budget -= l.value.length;
        if (!keyPart) return null;
        return (
          <div key={i} className="route-line" data-tone={l.tone}>
            <span className="route-key">{keyPart}</span>
            <span className="route-value">
              {valuePart}
              {budget < 0 && budget > -l.value.length && (
                <i className="route-caret" aria-hidden="true" />
              )}
            </span>
          </div>
        );
      })}
    </div>
  );
}

// ── Turn footer ─────────────────────────────────────────────────────────────

export function TurnMeta({
  run,
  onChanges,
}: {
  run: Run;
  onChanges: () => void;
}) {
  const running = !isTerminalStatus(run.status);
  useTick(running, 1000);
  const [copied, setCopied] = useState(false);
  const start = Date.parse(run.startedAt ?? run.createdAt);
  const ms = running
    ? Date.now() - start
    : (run.result?.durationMs ??
      (run.finishedAt ? Date.parse(run.finishedAt) - start : 0));
  const diff = run.result?.diff;
  const answer = run.result?.answer;
  return (
    <div className="turn-meta">
      <span>
        {/* Agent time only: routing happens before the run starts. */}
        {running ? "working " : "ran "}
        {elapsed(ms)}
      </span>
      {run.chat?.routingMs !== undefined && (
        <span title="Time spent selecting the team">
          routing {run.chat.routingMs} ms
        </span>
      )}
      {run.result?.leadStartMs !== undefined && (
        <span title="From sending the turn to starting the lead, including queue wait">
          lead started in {run.result.leadStartMs} ms
        </span>
      )}
      {run.result?.skippedHelpers?.map((h) => (
        <span key={h.stationId}>
          {h.stationId} skipped · {h.reason}
        </span>
      ))}
      {diff && diff.filesChanged > 0 && (
        <button
          className="diff-chip"
          onClick={onChanges}
          title="Open in git view"
        >
          {diff.filesChanged} file{diff.filesChanged === 1 ? "" : "s"}{" "}
          <ins>+{diff.insertions}</ins> <del>−{diff.deletions}</del>
        </button>
      )}
      {answer && (
        <button
          className="copy"
          onClick={() => {
            void navigator.clipboard.writeText(answer).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1400);
            });
          }}
        >
          {copied ? "copied" : "copy"}
        </button>
      )}
    </div>
  );
}
