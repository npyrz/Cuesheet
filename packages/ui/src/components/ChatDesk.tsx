import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ListedProject, Run, RunEvent } from "@cuesheet/core";
import { isTerminalStatus } from "@cuesheet/core/types";
import {
  fetchChats,
  fetchChatTurns,
  sendChat,
  type ChatHead,
} from "../api/client.js";
import type { DeskApi } from "../store/useDesk.js";
import { SharedMemory } from "./SharedMemory.js";
import { PlanUsage } from "./ProviderSettings.js";
import "../chat.css";

const label = (id: string) =>
  id === "codex"
    ? "Codex"
    : id === "claude-code"
      ? "Claude Code"
      : id === "ollama"
        ? "Ollama"
        : id;
const issue = (e: unknown) => (e instanceof Error ? e.message : String(e));
const emptyEvents: RunEvent[] = [];
const time = (s: string) =>
  new Date(s).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

function eventLine(e: RunEvent): string {
  switch (e.t) {
    case "text":
      return e.chunk;
    case "file":
      return "\n" + e.op + " " + e.path + "\n";
    case "tool":
      if (
        e.name === "shell" &&
        typeof e.input === "object" &&
        e.input &&
        "command" in e.input
      )
        return "\n$ " + String(e.input.command) + "\n";
      if (
        e.name === "shell.result" &&
        typeof e.input === "object" &&
        e.input &&
        "output" in e.input
      )
        return String(e.input.output) + "\n";
      if (e.name === "stderr" || e.name === "tool.result")
        return "\n" + String(e.input) + "\n";
      return e.name === "agent.started"
        ? "▶ Started\n"
        : e.name === "agent.finished"
          ? "\n■ " + JSON.stringify(e.input)
          : "\n$ " +
            e.name +
            " " +
            JSON.stringify(e.input)?.slice(0, 1600) +
            "\n";
    case "cost":
      return "";
    case "verdict":
      return "\n" + e.verdict.decision + "\n";
    default:
      return "";
  }
}

const Terminals = memo(function Terminals({
  run,
  events,
}: {
  run: Run | undefined;
  events: RunEvent[];
}) {
  const groups = useMemo(() => {
    const byAgent = new Map<string, RunEvent[]>();
    for (const e of events)
      if ("stationId" in e) {
        let arr = byAgent.get(e.stationId);
        if (!arr) {
          arr = [];
          byAgent.set(e.stationId, arr);
        }
        arr.push(e);
      }
    return byAgent;
  }, [events]);
  if (!run?.chat)
    return (
      <div className="no-term">
        <span aria-hidden="true">›_</span>
        <p>No agents running</p>
        <small>Agent output appears here when you send a task.</small>
      </div>
    );
  return (
    <>
      {run.chat.agents.map(({ station, assignment, task }) => {
        const lines = groups.get(station.id) ?? emptyEvents;
        const ended = lines.some(
          (e) => e.t === "tool" && e.name === "agent.finished",
        );
        return (
          <details className="agent-term" key={run.id + station.id} open>
            <summary>
              <i
                className={
                  "signal " +
                  (lines.length && !ended && !isTerminalStatus(run.status)
                    ? "active"
                    : "")
                }
              />
              <b>{assignment}</b>
              <span>{station.model ?? label(station.harness)}</span>
            </summary>
            {task && <p className="terminal-task">{task}</p>}
            <pre
              tabIndex={0}
              aria-label={assignment + " terminal"}
              ref={(node) => {
                if (node && document.activeElement !== node)
                  node.scrollTop = node.scrollHeight;
              }}
            >
              {lines.length
                ? lines.slice(-160).map(eventLine).join("").slice(-16000)
                : isTerminalStatus(run.status)
                  ? "No recorded output"
                  : "Queued…"}
            </pre>
          </details>
        );
      })}
    </>
  );
});

interface Props {
  desk: DeskApi;
  project: ListedProject;
  onSettings: () => void;
  onMemory: () => void;
}
export function ChatDesk({ desk, project, onSettings, onMemory }: Props) {
  const [heads, setHeads] = useState<ChatHead[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const [turns, setTurns] = useState<Run[]>([]);
  const [before, setBefore] = useState<string | null>(null);
  const loadedOlder = useRef(false);
  const [focus, setFocus] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [memory, setMemory] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const epoch = useRef(0);
  const field = useRef<HTMLTextAreaElement>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const state = desk.state;
  const recent = state.runs[0];
  const recentId = recent?.id;
  const finished = state.runs.find((r) => isTerminalStatus(r.status))?.id;
  useEffect(() => {
    let live = true;
    void fetchChats(project.id)
      .then((h) => {
        if (live) setHeads(h);
      })
      .catch((e) => {
        if (live) setError(issue(e));
      });
    return () => {
      live = false;
    };
  }, [project.id, recentId, finished, state.connection]);
  useEffect(
    () => () => {
      epoch.current++;
    },
    [],
  );
  const currentHead = heads.find((h) => h.id === active)?.latest;
  const { select } = desk;
  useEffect(() => {
    if (!active) return;
    let live = true;
    void fetchChatTurns(project.id, active)
      .then((page) => {
        if (live) {
          setTurns((prev) => [
            ...prev.filter(
              (r) =>
                r.chat?.id === active && !page.turns.some((t) => t.id === r.id),
            ),
            ...page.turns,
          ]);
          if (!loadedOlder.current) setBefore(page.before);
          setLoading(false);
        }
      })
      .catch((e) => {
        if (live) {
          setError(issue(e));
          setLoading(false);
        }
      });
    return () => {
      live = false;
    };
  }, [active, project.id, currentHead, state.connection]);
  const liveRuns = useMemo(
    () => new Map(state.runs.map((r) => [r.id, r])),
    [state.runs],
  );
  const shown = turns.map((r) =>
    liveRuns.get(r.id)?.chat ? liveRuns.get(r.id)! : r,
  );
  const last = shown.at(-1);
  const focused = shown.find((r) => r.id === focus) ?? last;
  const log = focused ? (state.events[focused.id] ?? emptyEvents) : emptyEvents;
  const activeRun = last && !isTerminalStatus(last.status);
  useEffect(() => {
    if (focused?.id) void select(focused.id);
  }, [focused?.id, select]);
  useEffect(() => {
    if (follow.current) bottom.current?.scrollIntoView({ block: "nearest" });
  }, [last?.id, last?.status, log.length]);
  const open = useCallback((id: string | null) => {
    epoch.current++;
    loadedOlder.current = false;
    setActive(id);
    setFocus(null);
    setTurns([]);
    setBefore(null);
    setText("");
    setError("");
    setBusy(false);
    setLoading(!!id);
    follow.current = true;
    field.current?.focus();
  }, []);
  const submit = async () => {
    if (busy || loading || activeRun || !text.trim()) return;
    const token = epoch.current;
    setBusy(true);
    setError("");
    try {
      const run = await sendChat(project.id, {
        prompt: text.trim(),
        ...(last && { parent: last.id }),
      });
      if (epoch.current !== token || !run.chat) return;
      const head = { id: run.chat.id, title: run.chat.title, latest: run.id };
      setHeads((old) => [head, ...old.filter((h) => h.id !== head.id)]);
      setActive(head.id);
      setFocus(run.id);
      setTurns((old) => [...old.filter((r) => r.id !== run.id), run]);
      setText("");
      follow.current = true;
    } catch (e) {
      if (epoch.current === token) setError(issue(e));
    } finally {
      if (epoch.current === token) setBusy(false);
    }
  };
  const older = async () => {
    if (!active || !before) return;
    const token = epoch.current;
    setLoading(true);
    try {
      const page = await fetchChatTurns(project.id, active, before);
      if (token === epoch.current) {
        loadedOlder.current = true;
        setTurns((old) => [
          ...page.turns.filter((r) => !old.some((t) => t.id === r.id)),
          ...old,
        ]);
        setBefore(page.before);
      }
    } catch (e) {
      if (token === epoch.current) setError(issue(e));
    } finally {
      if (token === epoch.current) setLoading(false);
    }
  };
  return (
    <main className="chat-desk" id="work">
      <aside className="chat-nav">
        <div className="wordmark">
          <span aria-hidden="true">≋</span> Cuesheet
        </div>
        <button className="new-chat" onClick={() => open(null)}>
          ＋ New chat
        </button>
        <h3>
          Projects{" "}
          <button aria-label="Open another project" onClick={desk.closeProject}>
            ＋
          </button>
        </h3>
        {desk.projects.map((p) => (
          <button
            className="nav-item"
            aria-current={p.id === project.id ? "page" : undefined}
            key={p.id}
            disabled={p.status !== "ok"}
            onClick={() => void desk.switchTo(p.id)}
          >
            <span aria-hidden="true">▱</span>
            {p.name}
          </button>
        ))}
        <h3>Chats</h3>
        <div className="chat-list">
          {heads.map((h) => (
            <button
              className="nav-item chat-link"
              title={h.title}
              aria-current={h.id === active ? "page" : undefined}
              onClick={() => {
                if (active !== h.id) open(h.id);
              }}
              key={h.id}
            >
              {h.title}
            </button>
          ))}
          {!heads.length && <small>No chats yet</small>}
        </div>
        <footer>
          <PlanUsage desk={desk} />
          <button onClick={() => setMemory(true)}>Shared memory</button>
          <button onClick={onSettings}>Project settings</button>
          {state.stations?.harnesses
            .filter(
              (p) => ["codex", "claude-code"].includes(p.harness) && !p.authed,
            )
            .map((p) => (
              <button key={p.harness} onClick={onSettings}>
                Connect {label(p.harness)}
              </button>
            ))}
          <div>
            <i
              className={
                "signal " + (state.connection === "open" ? "active" : "")
              }
            />
            {state.connection === "open"
              ? "Daemon connected"
              : "Connecting to daemon…"}
          </div>
        </footer>
      </aside>
      <section className="chat-stage">
        <header>
          <span>{project.name}</span>
          <span aria-hidden="true"> / </span>
          <strong>
            {heads.find((h) => h.id === active)?.title ?? "New chat"}
          </strong>
        </header>
        <div
          className="dialogue"
          onScroll={(e) => {
            const el = e.currentTarget;
            follow.current =
              el.scrollHeight - el.clientHeight - el.scrollTop < 96;
          }}
        >
          {!active ? (
            <div className="welcome">
              <div className="cue-glyph" aria-hidden="true">
                ≋
              </div>
              <h1>What are we working on?</h1>
              <p>
                Start a task in <b>{project.name}</b>.
              </p>
            </div>
          ) : (
            <>
              {before && (
                <button onClick={() => void older()} disabled={loading}>
                  Earlier turns
                </button>
              )}
              {loading && <small>Loading conversation…</small>}
              {shown.map((r) => {
                return (
                  <article className="chat-turn" key={r.id}>
                    <div className="bubble">
                      <small>You · {time(r.createdAt)}</small>
                      <p>{r.prompt}</p>
                    </div>
                    <div className="response">
                      <div>
                        <i className="signal" />
                        <b>Cuesheet router</b>
                        <small>{r.status}</small>
                      </div>
                      <p>
                        {r.result?.answer ||
                          (isTerminalStatus(r.status)
                            ? ""
                            : "Agents are working. Follow their terminals for live output.")}
                      </p>
                      {(r.error || r.result?.error) && (
                        <p role="alert">{r.error ?? r.result?.error}</p>
                      )}
                      <button onClick={() => setFocus(r.id)}>
                        {r.chat?.agents.length} agent
                        {r.chat?.agents.length === 1 ? "" : "s"} · View output
                      </button>
                    </div>
                  </article>
                );
              })}
            </>
          )}
          <div ref={bottom} />
        </div>
        <div className="compose-area">
          {error && <p role="alert">{error}</p>}
          {state.standbys
            .filter((s) => s.runId === last?.id)
            .map((s) => (
              <div key={s.id} className="chat-ask">
                {s.ask}
                <button onClick={() => void desk.answer(s.id, "go")}>
                  Allow
                </button>
                <button onClick={() => void desk.answer(s.id, "no")}>
                  Decline
                </button>
              </div>
            ))}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <textarea
              aria-label="Task"
              ref={field}
              placeholder={active ? "Reply to this chat…" : "Describe a task…"}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing
                ) {
                  e.preventDefault();
                  void submit();
                }
              }}
            />
            <div className="composer-tools">
              <span className="routing-label">
                <i className="signal active" /> Auto route
              </span>
              {activeRun ? (
                <button
                  type="button"
                  className="send"
                  onClick={() => void desk.stop(last.id)}
                >
                  Stop
                </button>
              ) : (
                <button
                  className="send"
                  disabled={busy || loading || !text.trim()}
                  type="submit"
                >
                  {busy ? "Routing…" : "Send ↑"}
                </button>
              )}
            </div>
          </form>
        </div>
      </section>
      <aside className="inspector">
        <header>
          <strong>Agent terminals</strong>
          <small>{focused?.chat?.agents.length ?? 0}</small>
        </header>
        <div className="inspector-scroll">
          {state.runs
            .filter(
              (r) =>
                r.chat && r.chat.id !== active && !isTerminalStatus(r.status),
            )
            .map((r) => (
              <button
                key={r.id}
                className="nav-item"
                onClick={() => open(r.chat!.id)}
              >
                <i className="signal active" />
                {r.status} · {r.chat!.title}
              </button>
            ))}
          {focused?.chat && (
            <p className="route-reason">
              {focused.chat.reason} · {time(focused.createdAt)}
            </p>
          )}
          <Terminals run={focused} events={log} />
        </div>
      </aside>
      {memory && (
        <SharedMemory
          project={project.id}
          close={() => setMemory(false)}
          inbox={() => {
            setMemory(false);
            onMemory();
          }}
        />
      )}
    </main>
  );
}
