import { memo, useEffect, useMemo, useState } from "react";
import type { ChatTurn, Run, RunEvent, Station } from "@cuesheet/core";
import { isTerminalStatus } from "@cuesheet/core/types";
import {
  elapsed,
  providerName,
  routeLines,
  seatLabel,
  windowRows,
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

function finishLine(input: unknown): string {
  const { status, error } = (input ?? {}) as {
    status?: string;
    error?: string;
  };
  return (status ?? "done") + (error ? ": " + error : "") + "\n";
}

function eventLine(e: RunEvent): string {
  switch (e.t) {
    case "text":
      return e.chunk;
    case "file":
      return "\n" + e.op + " " + e.path + "\n";
    case "tool": {
      const input = e.input as Record<string, unknown> | undefined;
      if (e.name === "shell" && input && "command" in input)
        return "\n$ " + String(input.command) + "\n";
      if (e.name === "shell.result" && input && "output" in input)
        return String(input.output) + "\n";
      if (e.name === "stderr" || e.name === "tool.result")
        return "\n" + String(e.input) + "\n";
      if (e.name === "agent.model")
        return "  model " + String(input?.model ?? "unknown") + "\n";
      if (e.name === "agent.started")
        return "▶ " + String(input?.model ?? "agent") + " started\n";
      if (e.name === "agent.finished") return "\n■ " + finishLine(e.input);
      return (
        "\n$ " + e.name + " " + JSON.stringify(e.input)?.slice(0, 1600) + "\n"
      );
    }
    case "verdict":
      return "\n" + e.verdict.decision + "\n";
    default:
      return "";
  }
}

type AgentState = "queued" | "running" | "done" | "failed" | "stopped";
function agentState(lines: RunEvent[], run: Run): AgentState {
  const finished = lines.findLast(
    (e) => e.t === "tool" && e.name === "agent.finished",
  );
  if (finished && finished.t === "tool") {
    const status = (finished.input as { status?: string } | undefined)?.status;
    return status === "failed" || status === "stopped" ? status : "done";
  }
  if (isTerminalStatus(run.status))
    return run.status === "done"
      ? "done"
      : run.status === "failed"
        ? "failed"
        : "stopped";
  return lines.length ? "running" : "queued";
}

/**
 * One window per agent, each with minimize, maximize and close. Window state
 * belongs to the run being shown: a new turn opens every window again,
 * because a closed window on the last turn says nothing about this one.
 */
export const AgentOutput = memo(function AgentOutput({
  run,
  events,
}: {
  run: Run | undefined;
  events: RunEvent[];
}) {
  const [state, setState] = useState<Record<string, WindowState>>({});
  const runId = run?.id;
  useEffect(() => setState({}), [runId]);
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
      <div className="no-term">
        <p>No agents running</p>
        <small>
          Send a task and the coordinator opens a window here for each agent it
          assigns: the lead, plus up to two helpers.
        </small>
      </div>
    );
  const agents = run.chat.agents;
  const set = (id: string, s: WindowState) =>
    setState((old) => ({ ...old, [id]: s }));
  const closed = agents.filter((a) => state[a.station.id] === "closed");
  const rows = windowRows(
    agents.map((a) => ({ id: a.station.id, lead: a.assignment === "lead" })),
    state,
  );
  return (
    <div className="term-stack">
      {closed.length > 0 && (
        <div className="term-restore">
          <span>
            {closed.length} closed:{" "}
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
            const lines = groups.get(station.id) ?? emptyEvents;
            const live = agentState(lines, run);
            const win = state[station.id] ?? "open";
            const anyMax = agents.some((a) => state[a.station.id] === "max");
            const folded = win === "min" || (anyMax && win !== "max");
            return (
              <section
                className="term"
                data-state={live}
                data-window={folded ? "min" : win}
                data-lead={assignment === "lead" || undefined}
                key={run.id + station.id}
              >
                <header
                  onDoubleClick={() =>
                    set(station.id, win === "max" ? "open" : "max")
                  }
                >
                  <i className="signal" />
                  <b>{assignment}</b>
                  <span className="term-model">{seatLabel(station)}</span>
                  <span className="term-state">{live}</span>
                  <span className="term-controls">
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
                {!folded && task && <p className="term-task"># {task}</p>}
                {!folded && (
                  <pre
                    tabIndex={0}
                    aria-label={assignment + " output"}
                    ref={(node) => {
                      if (node && document.activeElement !== node)
                        node.scrollTop = node.scrollHeight;
                    }}
                  >
                    {lines.length
                      ? lines.slice(-160).map(eventLine).join("").slice(-16000)
                      : live !== "queued"
                        ? "no recorded output"
                        : assignment === "lead" && agents.length > 1
                          ? "waiting for helpers to report…"
                          : "queued…"}
                  </pre>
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
export function RoutingPending({ candidates }: { candidates: Station[] }) {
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
            {c.model ?? providerName(c.harness)}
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
