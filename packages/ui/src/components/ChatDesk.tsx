import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ListedProject, Run, RunEvent, Station } from "@cuesheet/core";
import { request } from "../api/client.js";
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
import {
  RoutingDecision,
  RoutingPending,
  Terminals,
  TurnMeta,
} from "./ChatParts.js";
import { providerName, seatLabel, SUGGESTIONS } from "../routing.js";
import "../chat.css";

const issue = (e: unknown) => (e instanceof Error ? e.message : String(e));
const emptyEvents: RunEvent[] = [];
const time = (s: string) =>
  new Date(s).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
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
  // What the user just sent, shown with the routing card until the plan
  // comes back; and which turns were routed in this window, so only those
  // type their decision out (history renders whole).
  const [pending, setPending] = useState<{
    prompt: string;
    files: string[];
  } | null>(null);
  const routed = useRef(new Set<string>());
  const [candidates, setCandidates] = useState<Station[]>([]);
  // One send only: full access switches itself off after the turn it was
  // granted for, so it can never become the quiet default.
  const [fullAccess, setFullAccess] = useState(false);
  const [agentsOpen, setAgentsOpen] = useState(
    () => localStorage.getItem("cuesheet.agents") !== "hidden",
  );
  const toggleAgents = () =>
    setAgentsOpen((open) => {
      localStorage.setItem("cuesheet.agents", open ? "hidden" : "shown");
      return !open;
    });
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
  useEffect(() => {
    let live = true;
    void request<Station[]>(`/projects/${project.id}/chat-models`).then(
      (s) => live && setCandidates(s),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [project.id, state.stations]);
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
      setPending({ prompt: text.trim(), files: files.map((f) => f.file.name) });
      const run = await sendChat(project.id, {
        prompt: text.trim(),
        ...(last && { parent: last.id }),
        ...(sent.length > 0 && { attachments: sent.map((s) => s.id!) }),
        ...(fullAccess && { access: "full" as const }),
      });
      if (epoch.current !== token || !run.chat) return;
      routed.current.add(run.id);
      const head = { id: run.chat.id, title: run.chat.title, latest: run.id };
      setHeads((old) => [head, ...old.filter((h) => h.id !== head.id)]);
      setActive(head.id);
      setFocus(run.id);
      setTurns((old) => [...old.filter((r) => r.id !== run.id), run]);
      setText("");
      setFiles([]);
      setFullAccess(false);
      follow.current = true;
    } catch (e) {
      if (epoch.current === token) setError(issue(e));
    } finally {
      if (epoch.current === token) {
        setBusy(false);
        setPending(null);
      }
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
    <main
      className="chat-desk"
      id="work"
      data-agents={view === "chat" && !agentsOpen ? "hidden" : undefined}
    >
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
              ! connect {providerName(p.harness)}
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
              <button
                className="agents-toggle"
                aria-pressed={agentsOpen}
                title={agentsOpen ? "Hide agent windows" : "Show agent windows"}
                onClick={toggleAgents}
              >
                {agentsOpen ? "agents ⇥" : "⇤ agents"}
                {!agentsOpen && activeRun && <i className="signal active" />}
              </button>
            </header>
            <div
              className="dialogue"
              onScroll={(e) => {
                const el = e.currentTarget;
                follow.current =
                  el.scrollHeight - el.clientHeight - el.scrollTop < 96;
              }}
            >
              {!active && !pending ? (
                <div className="welcome">
                  <pre aria-hidden="true">{"▍cuesheet"}</pre>
                  <h1>What are we working on?</h1>
                  <p>
                    Tasks in <b>{project.name}</b> are auto-routed: a
                    coordinator picks the lead, any helpers, and each one's
                    model and effort.
                  </p>
                  <div className="suggestions">
                    {SUGGESTIONS.map((s) => (
                      <button
                        key={s}
                        onClick={() => {
                          setText(s);
                          field.current?.focus();
                        }}
                      >
                        {s}
                      </button>
                    ))}
                  </div>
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
                        {r.chat && (
                          <RoutingDecision
                            chat={r.chat}
                            animate={routed.current.has(r.id)}
                          />
                        )}{" "}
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
                        <TurnMeta run={r} onChanges={() => setView("git")} />
                        {r.id !== focused?.id && (
                          <button
                            className="link"
                            onClick={() => {
                              setFocus(r.id);
                              if (!agentsOpen) toggleAgents();
                            }}
                          >
                            show this turn's terminals →
                          </button>
                        )}
                      </div>
                    </article>
                  ))}
                </>
              )}
              {pending && (
                <article className="chat-turn" data-focused>
                  <div className="prompt">
                    <span aria-hidden="true">&gt;</span>
                    <p>{pending.prompt || "(attachments)"}</p>
                    {pending.files.length > 0 && (
                      <small>{pending.files.join(", ")}</small>
                    )}
                  </div>
                  <div className="response" data-status="queued">
                    <RoutingPending candidates={candidates} />
                  </div>
                </article>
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
                <button
                  type="button"
                  className="access-toggle"
                  aria-pressed={fullAccess}
                  disabled={busy}
                  title={
                    fullAccess
                      ? "Full access for the next message: the lead can run any command and change files outside this project. Click to sandbox again."
                      : "Sandboxed: agents can only change files in this project. Click to allow full access for the next message only."
                  }
                  onClick={() => setFullAccess((f) => !f)}
                >
                  {fullAccess ? "⚠ full access" : "◇ sandboxed"}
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
          {agentsOpen && (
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
          )}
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
