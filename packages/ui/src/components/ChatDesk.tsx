import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ListedProject, Run, RunEvent, Station } from "@cuesheet/core";
import { isTerminalStatus } from "@cuesheet/core/types";
import {
  fetchChats,
  fetchChatTurns,
  sendChat,
  uploadFile,
  type ChatHead,
} from "../api/client.js";
import { admit, formatSize, isImage, type Picked } from "../attachments.js";
import type { DeskApi } from "../store/useDesk.js";
import { SharedMemory } from "./SharedMemory.js";
import { PlanUsage } from "./ProviderSettings.js";
import { Markdown } from "./Markdown.js";
import { GitDesk } from "./GitDesk.js";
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
        ? "▶ " +
            String(
              (e.input as { model?: string } | undefined)?.model ?? "agent",
            ) +
            " started\n"
        : e.name === "agent.finished"
          ? "\n■ " + finishLine(e.input)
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

/** `opus · high`, or the provider's name when the seat runs its default model. */
function seatLabel(station: Station): string {
  return [station.model ?? label(station.harness), station.effort]
    .filter(Boolean)
    .join(" · ");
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
        <pre aria-hidden="true">{"$ cuesheet agents\n  (idle)\n\n_"}</pre>
        <p>No agents running</p>
        <small>
          Send a task and the coordinator opens a window here for each agent it
          assigns: the lead, plus up to two helpers.
        </small>
      </div>
    );
  return (
    <div className="term-grid" data-count={run.chat.agents.length}>
      {run.chat.agents.map(({ station, assignment, task }) => {
        const lines = groups.get(station.id) ?? emptyEvents;
        const state = agentState(lines, run);
        return (
          <section
            className="term"
            data-state={state}
            data-lead={assignment === "lead" || undefined}
            key={run.id + station.id}
          >
            <header>
              <i className="signal" />
              <b>{assignment}</b>
              <span className="term-model">{seatLabel(station)}</span>
              <span className="term-state">{state}</span>
            </header>
            {task && <p className="term-task"># {task}</p>}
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
                : state !== "queued"
                  ? "no recorded output"
                  : assignment === "lead" && run.chat!.agents.length > 1
                    ? "waiting for helpers to report…"
                    : "queued…"}
            </pre>
          </section>
        );
      })}
    </div>
  );
});
let nextFileKey = 0;
/** A queued file: an image shows itself, anything else shows its name. */
function PickedChip({
  picked,
  onRemove,
  disabled,
}: {
  picked: Picked;
  onRemove: () => void;
  disabled: boolean;
}) {
  const { file } = picked;
  const [preview, setPreview] = useState<string | null>(null);
  // Created and revoked in the same effect: StrictMode runs effects twice in
  // development, and a URL made during render would be revoked by the first
  // cleanup while still on screen. An object URL pins the bytes until revoked.
  useEffect(() => {
    if (!isImage(file.type)) return;
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => {
      URL.revokeObjectURL(url);
      setPreview(null);
    };
  }, [file]);
  return (
    <li className="attach-chip" title={file.name}>
      {preview ? (
        <img src={preview} alt="" />
      ) : (
        <span aria-hidden="true">▤</span>
      )}
      <span className="attach-name">{file.name}</span>
      <small>{formatSize(file.size)}</small>
      <button
        type="button"
        aria-label={"Remove " + file.name}
        disabled={disabled}
        onClick={onRemove}
      >
        ×
      </button>
    </li>
  );
}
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
  // Per session, not per project: the workspace remounts on a project switch,
  // and someone reviewing changes across repos should stay in the git view.
  const [view, pickView] = useState<"chat" | "git">(() =>
    sessionStorage.getItem("cuesheet.view") === "git" ? "git" : "chat",
  );
  const setView = useCallback((v: "chat" | "git") => {
    sessionStorage.setItem("cuesheet.view", v);
    pickView(v);
  }, []);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [files, setFiles] = useState<Picked[]>([]);
  const [dragging, setDragging] = useState(false);
  const epoch = useRef(0);
  const field = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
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
    setFiles([]);
    setError("");
    setBusy(false);
    setLoading(!!id);
    follow.current = true;
    field.current?.focus();
  }, []);
  const attach = (incoming: File[]) => {
    if (!incoming.length || busy) return;
    const { accepted, problems } = admit(files, incoming);
    setError(problems.join(" "));
    if (accepted.length)
      setFiles((old) => [
        ...old,
        ...accepted.map((i) => ({
          // Not `crypto.randomUUID()`: it does not exist outside a secure
          // context, and the phone client will reach this over plain HTTP.
          key: "file-" + String(nextFileKey++),
          file: incoming[i]!,
        })),
      ]);
  };
  const submit = async () => {
    if (busy || loading || activeRun || (!text.trim() && !files.length)) return;
    const token = epoch.current;
    setBusy(true);
    setError("");
    try {
      // Uploaded one at a time, and the id kept on the entry: if the send
      // below fails, a retry must not store the same bytes again.
      const sent: Picked[] = [];
      try {
        for (const item of files) {
          sent.push(
            item.id
              ? item
              : { ...item, id: (await uploadFile(project.id, item.file)).id },
          );
        }
      } finally {
        if (epoch.current === token && sent.length)
          setFiles((old) =>
            old.map((o) => sent.find((s) => s.key === o.key) ?? o),
          );
      }
      const run = await sendChat(project.id, {
        prompt: text.trim(),
        ...(last && { parent: last.id }),
        ...(sent.length > 0 && { attachments: sent.map((s) => s.id!) }),
      });
      if (epoch.current !== token || !run.chat) return;
      const head = { id: run.chat.id, title: run.chat.title, latest: run.id };
      setHeads((old) => [head, ...old.filter((h) => h.id !== head.id)]);
      setActive(head.id);
      setFocus(run.id);
      setTurns((old) => [...old.filter((r) => r.id !== run.id), run]);
      setText("");
      setFiles([]);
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
  const local =
    state.stations?.harnesses.find((p) => p.harness === "ollama")?.models ?? [];
  const disconnected =
    state.stations?.harnesses.filter(
      (p) => ["codex", "claude-code"].includes(p.harness) && !p.authed,
    ) ?? [];
  const elsewhere = state.runs.filter(
    (r) => r.chat && r.chat.id !== active && !isTerminalStatus(r.status),
  );
  const title = heads.find((h) => h.id === active)?.title ?? "new chat";
  return (
    <main className="chat-desk" id="work">
      <aside className="chat-nav" aria-label="Projects and status">
        <div className="wordmark">
          <span aria-hidden="true">▍</span>cuesheet
          <small>{state.connection === "open" ? "online" : "offline"}</small>
        </div>
        <nav className="view-tabs" role="tablist" aria-label="Workspace view">
          {(["chat", "git"] as const).map((v) => (
            <button
              key={v}
              role="tab"
              aria-selected={view === v}
              onClick={() => setView(v)}
            >
              {v === "chat" ? "› chat" : "⎇ git"}
            </button>
          ))}
        </nav>
        <button
          className="new-chat"
          onClick={() => {
            setView("chat");
            open(null);
          }}
        >
          <span aria-hidden="true">+</span> new chat
        </button>
        <h3>
          projects
          <button aria-label="Open another project" onClick={desk.closeProject}>
            + open
          </button>
        </h3>
        <div className="project-list">
          {desk.projects.map((p) => (
            <button
              className="nav-item"
              aria-current={p.id === project.id ? "page" : undefined}
              key={p.id}
              title={p.root}
              disabled={p.status !== "ok"}
              onClick={() => void desk.switchTo(p.id)}
            >
              <span aria-hidden="true">{p.id === project.id ? "▸" : " "}</span>
              {p.name}
            </button>
          ))}
        </div>
        <h3>chats</h3>
        <div className="chat-list">
          {heads.map((h) => (
            <button
              className="nav-item chat-link"
              title={h.title}
              aria-current={h.id === active ? "page" : undefined}
              onClick={() => {
                setView("chat");
                if (active !== h.id) open(h.id);
              }}
              key={h.id}
            >
              {h.title}
            </button>
          ))}
          {!heads.length && <small>no chats yet</small>}
        </div>
        <PlanUsage desk={desk} />
        {local.length > 0 && (
          <section className="local-models">
            <h3>local models</h3>
            {local.map((m) => (
              <div key={m}>
                <i className="signal active" />
                {m}
              </div>
            ))}
          </section>
        )}
        <footer>
          {disconnected.map((p) => (
            <button key={p.harness} className="warn" onClick={onSettings}>
              ! connect {label(p.harness)}
            </button>
          ))}
          <button onClick={() => setMemory(true)}>shared memory</button>
          <button onClick={onSettings}>settings</button>
          <div className="daemon">
            <i
              className={
                "signal " + (state.connection === "open" ? "active" : "")
              }
            />
            {state.connection === "open"
              ? "daemon connected"
              : "connecting to daemon…"}
          </div>
        </footer>
      </aside>
      {view === "git" ? (
        <GitDesk key={project.id} project={project} />
      ) : (
        <>
          <section className="chat-stage" aria-label="Chat">
            <header>
              <span>~/{project.name}</span>
              <span aria-hidden="true">›</span>
              <strong title={title}>{title}</strong>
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
                  <pre aria-hidden="true">{"▍cuesheet"}</pre>
                  <h1>What are we working on?</h1>
                  <p>
                    Tasks in <b>{project.name}</b> are auto-routed: a
                    coordinator picks the lead, any helpers, and each one's
                    model and effort.
                  </p>
                  <ul>
                    <li>
                      <kbd>enter</kbd> send
                    </li>
                    <li>
                      <kbd>shift+enter</kbd> new line
                    </li>
                  </ul>
                </div>
              ) : (
                <>
                  {before && (
                    <button
                      className="older"
                      onClick={() => void older()}
                      disabled={loading}
                    >
                      ↑ earlier turns
                    </button>
                  )}
                  {loading && <small>loading conversation…</small>}
                  {shown.map((r) => (
                    <article
                      className="chat-turn"
                      key={r.id}
                      data-focused={r.id === focused?.id || undefined}
                    >
                      <div className="prompt">
                        <span aria-hidden="true">&gt;</span>
                        <p>{r.prompt}</p>
                        {r.chat?.attachments && (
                          <ul className="attach-list" aria-label="Attachments">
                            {r.chat.attachments.map((a) => (
                              <li className="attach-chip" key={a.id}>
                                <span aria-hidden="true">
                                  {isImage(a.type) ? "▣" : "▤"}
                                </span>
                                <span className="attach-name">{a.name}</span>
                                <small>{formatSize(a.size)}</small>
                              </li>
                            ))}
                          </ul>
                        )}
                        <time dateTime={r.createdAt}>{time(r.createdAt)}</time>
                      </div>
                      <div className="response" data-status={r.status}>
                        <div className="reply-head">
                          <i className="signal" />
                          <b>router</b>
                          {r.chat?.kind && <span>{r.chat.kind}</span>}
                          <small>{r.status}</small>
                        </div>
                        {r.chat?.reason && (
                          <p className="reason">⎿ {r.chat.reason}</p>
                        )}
                        {r.chat && (
                          <ul className="team" aria-label="Assigned agents">
                            {r.chat.agents.map((a) => (
                              <li key={a.station.id}>
                                <b>{a.assignment}</b> {seatLabel(a.station)}
                              </li>
                            ))}
                          </ul>
                        )}
                        {(r.result?.answer || !isTerminalStatus(r.status)) && (
                          <div className="answer">
                            {r.result?.answer ? (
                              <Markdown text={r.result.answer} />
                            ) : (
                              "agents working, live output is in the terminals →"
                            )}
                          </div>
                        )}
                        {(r.error || r.result?.error) && (
                          <p role="alert">{r.error ?? r.result?.error}</p>
                        )}
                        {r.id !== focused?.id && (
                          <button
                            className="link"
                            onClick={() => setFocus(r.id)}
                          >
                            show this turn's terminals →
                          </button>
                        )}
                      </div>
                    </article>
                  ))}
                </>
              )}
              <div ref={bottom} />
            </div>
            <div
              className="compose-area"
              data-dragging={dragging || undefined}
              onDragOver={(e) => {
                if (e.dataTransfer.types.includes("Files")) {
                  e.preventDefault();
                  setDragging(true);
                }
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null))
                  setDragging(false);
              }}
              onDrop={(e) => {
                setDragging(false);
                if (!e.dataTransfer.files.length) return;
                e.preventDefault();
                attach([...e.dataTransfer.files]);
              }}
            >
              {error && <p role="alert">{error}</p>}
              {files.length > 0 && (
                <ul className="attach-list" aria-label="Files to send">
                  {files.map((p) => (
                    <PickedChip
                      key={p.key}
                      picked={p}
                      disabled={busy}
                      onRemove={() =>
                        setFiles((old) => old.filter((o) => o.key !== p.key))
                      }
                    />
                  ))}
                </ul>
              )}
              {state.standbys
                .filter((s) => s.runId === last?.id)
                .map((s) => (
                  <div key={s.id} className="chat-ask">
                    <span>? {s.ask}</span>
                    <button onClick={() => void desk.answer(s.id, "go")}>
                      allow
                    </button>
                    <button onClick={() => void desk.answer(s.id, "no")}>
                      decline
                    </button>
                  </div>
                ))}
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void submit();
                }}
              >
                <span className="caret" aria-hidden="true">
                  &gt;
                </span>
                <textarea
                  aria-label="Task"
                  ref={field}
                  rows={2}
                  placeholder={
                    active ? "reply to this chat…" : "describe a task…"
                  }
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  onPaste={(e) => {
                    // A pasted screenshot arrives as a file, not as text; plain
                    // text pastes fall through untouched.
                    if (e.clipboardData.files.length) {
                      e.preventDefault();
                      attach([...e.clipboardData.files]);
                    }
                  }}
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
              </form>
              <div className="composer-tools">
                <input
                  ref={picker}
                  type="file"
                  multiple
                  hidden
                  onChange={(e) => {
                    attach([...(e.target.files ?? [])]);
                    // Cleared so choosing the same file again fires onChange.
                    e.target.value = "";
                  }}
                />
                <button
                  type="button"
                  className="attach-button"
                  aria-label="Attach files or images"
                  title="Attach files or images (or drop / paste them)"
                  disabled={busy}
                  onClick={() => picker.current?.click()}
                >
                  + attach
                </button>
                <span className="routing-label">
                  <i className="signal active" /> auto route · model + effort
                  per agent
                </span>
                {activeRun ? (
                  <button
                    type="button"
                    className="send stop"
                    onClick={() => void desk.stop(last.id)}
                  >
                    ■ stop
                  </button>
                ) : (
                  <button
                    className="send"
                    disabled={
                      busy || loading || (!text.trim() && !files.length)
                    }
                    onClick={() => void submit()}
                  >
                    {busy
                      ? files.some((f) => !f.id)
                        ? "uploading…"
                        : "routing…"
                      : "send ⏎"}
                  </button>
                )}
              </div>
            </div>
          </section>
          <aside className="inspector" aria-label="Agent terminals">
            <header>
              <strong>agents</strong>
              {focused?.chat?.reason && (
                <span title={focused.chat.reason}>
                  {focused.chat.coordinator
                    ? "routed by " + seatLabel(focused.chat.coordinator)
                    : focused.chat.reason}
                </span>
              )}
              <small>{focused?.chat?.agents.length ?? 0}</small>
            </header>
            {elsewhere.length > 0 && (
              <div className="elsewhere">
                {elsewhere.map((r) => (
                  <button key={r.id} onClick={() => open(r.chat!.id)}>
                    <i className="signal active" />
                    {r.status} · {r.chat!.title}
                  </button>
                ))}
              </div>
            )}
            <div className="inspector-scroll">
              <Terminals run={focused} events={log} />
            </div>
          </aside>
        </>
      )}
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
