import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ListedProject, Run, RunEvent, Station } from "@cuesheet/core";
import { request } from "../api/client.js";
import { bridge } from "../api/base.js";
import { isTerminalStatus } from "@cuesheet/core/types";
import {
  fetchChats,
  fetchChatTurns,
  sendChat,
  uploadFile,
  type ChatHead,
} from "../api/client.js";
import { admit, formatSize, isImage, type Picked } from "../attachments.js";
import { TransferPanel } from "./TransferPanel.js";
import type { DeskApi } from "../store/useDesk.js";
import { SharedMemory } from "./SharedMemory.js";
import { PlanUsage } from "./ProviderSettings.js";
import { Markdown } from "./Markdown.js";
import { ReviewEvidence } from "./ReviewEvidence.js";
import { GitDesk } from "./GitDesk.js";
import { TerminalPane } from "./TerminalPane.js";
import { BrowserPane } from "./BrowserPane.js";
import {
  AgentOutput,
  RoutingDecision,
  RoutingPending,
  TurnMeta,
} from "./ChatParts.js";
import {
  clampSide,
  clampTerminal,
  DEFAULT_PANES,
  paneShortcut,
  parsePanes,
  shortcutLabel,
  toggleSide,
  type Panes,
} from "../panes.js";
import {
  defaultModelsOf,
  providerName,
  seatLabel,
  SUGGESTIONS,
} from "../routing.js";
import "../chat.css";

const issue = (e: unknown) => (e instanceof Error ? e.message : String(e));

const keys = (key: string, shift = false) =>
  shortcutLabel(bridge()?.platform ?? navigator.platform, key, shift);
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
  const [mode, setMode] = useState("auto");
  const solo = mode === "solo";
  const [checks, setChecks] = useState<string[]>([]);
  const [reviewCheck, setReviewCheck] = useState("");
  const [model, setModel] = useState("");
  const [candidates, setCandidates] = useState<Station[]>([]);
  // What model-less Claude Code / Codex seats run, from the stations probe.
  // A prop rather than module state so a late `/stations` answer re-renders
  // the labels that read it.
  const harnesses = desk.state.stations?.harnesses;
  const defaults = useMemo(() => defaultModelsOf(harnesses ?? []), [harnesses]);
  // One send only: full access switches itself off after the turn it was
  // granted for, so it can never become the quiet default.
  const [fullAccess, setFullAccess] = useState(false);
  const [panes, setPanesState] = useState<Panes>(() => {
    const stored = localStorage.getItem("cuesheet.panes");
    // Carry over the old agents-panel switch for anyone upgrading.
    if (!stored && localStorage.getItem("cuesheet.agents") === "hidden")
      return { ...DEFAULT_PANES, side: null };
    return parsePanes(stored);
  });
  const setPanes = useCallback((update: (p: Panes) => Panes) => {
    setPanesState((old) => {
      const next = update(old);
      localStorage.setItem("cuesheet.panes", JSON.stringify(next));
      return next;
    });
  }, []);
  // On a phone-width window the sidebar is an overlay, so it starts closed
  // and closes again once something in it has been picked.
  const narrow = () => window.matchMedia("(max-width: 760px)").matches;
  const [sidebar, setSidebar] = useState(() => !narrow());
  const pickedInSidebar = () => {
    if (narrow()) setSidebar(false);
  };
  const [browse, setBrowse] = useState<{ url: string; nonce: number } | null>(
    null,
  );
  const [servers, setServers] = useState<string[]>([]);
  const openInBrowser = useCallback(
    (url: string) => {
      setBrowse((b) => ({ url, nonce: (b?.nonce ?? 0) + 1 }));
      setPanes((p) => ({ ...p, side: "browser" }));
    },
    [setPanes],
  );
  const showAgents = () => setPanes((p) => ({ ...p, side: "agents" }));
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const pane = paneShortcut(e);
      if (!pane) return;
      e.preventDefault();
      setPanes((p) =>
        pane === "terminal"
          ? { ...p, terminal: !p.terminal }
          : toggleSide(p, pane),
      );
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setPanes]);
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
    setReviewCheck("");
    setChecks([]);
    void request<string[]>(`/projects/${project.id}/review-checks`).then(
      (names) => live && setChecks(names),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [project.id]);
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
        ...(solo && { team: false }),
        ...(mode === "review" && {
          review: true,
          ...(reviewCheck && { reviewCheck }),
        }),
        ...(model && { model }),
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
  const title = heads.find((h) => h.id === active)?.title ?? "New thread";
  const side =
    view === "chat" ? panes.side : panes.side === "browser" ? "browser" : null;
  const others = desk.projects.filter((p) => p.id !== project.id);
  const sendLabel = busy
    ? files.some((f) => !f.id)
      ? "uploading…"
      : "routing…"
    : null;
  return (
    <main
      className="chat-desk"
      id="work"
      data-sidebar={sidebar ? undefined : "hidden"}
      style={
        {
          "--side-w": `${panes.sideWidth}px`,
          "--term-h": `${panes.terminalHeight}px`,
        } as React.CSSProperties
      }
    >
      <aside className="chat-nav" aria-label="Threads and projects">
        <div className="wordmark">
          cuesheet
          <i
            className={
              "signal" + (state.connection === "open" ? " active" : "")
            }
            title={
              state.connection === "open"
                ? "Daemon connected"
                : "Connecting to daemon…"
            }
          />
        </div>
        <div className="nav-actions">
          <button
            className="nav-action"
            onClick={() => {
              setView("chat");
              open(null);
              pickedInSidebar();
            }}
          >
            <span className="glyph" aria-hidden="true">
              ✎
            </span>
            New thread
          </button>
          <button
            className="nav-action"
            aria-current={view === "git" ? "page" : undefined}
            onClick={() => {
              setView(view === "git" ? "chat" : "git");
              pickedInSidebar();
            }}
          >
            <span className="glyph" aria-hidden="true">
              ⎇
            </span>
            Changes
          </button>
          <button className="nav-action" onClick={() => setMemory(true)}>
            <span className="glyph" aria-hidden="true">
              ◎
            </span>
            Shared memory
          </button>
        </div>
        <div className="nav-scroll">
          <h3>Threads</h3>
          <div className="nav-item project-head" title={project.root}>
            <span className="glyph" aria-hidden="true">
              ▾
            </span>
            <span>{project.name}</span>
          </div>
          <div className="chat-list">
            {heads.map((h) => {
              const busyHere = state.runs.some(
                (r) => r.chat?.id === h.id && !isTerminalStatus(r.status),
              );
              return (
                <button
                  className="nav-item chat-link"
                  title={h.title}
                  aria-current={
                    view === "chat" && h.id === active ? "page" : undefined
                  }
                  onClick={() => {
                    setView("chat");
                    if (active !== h.id) open(h.id);
                    pickedInSidebar();
                  }}
                  key={h.id}
                >
                  <span>{h.title}</span>
                  {busyHere && <i className="signal active" />}
                </button>
              );
            })}
            {!heads.length && <small>No threads yet</small>}
          </div>
          <h3>
            Projects
            <button
              aria-label="Open another project"
              title="Open another project"
              onClick={desk.closeProject}
            >
              + Open
            </button>
          </h3>
          <div className="project-list">
            {others.map((p) => (
              <button
                className="nav-item"
                key={p.id}
                title={p.root}
                disabled={p.status !== "ok"}
                onClick={() => void desk.switchTo(p.id)}
              >
                <span className="glyph" aria-hidden="true">
                  ▸
                </span>
                <span>{p.name}</span>
              </button>
            ))}
            {!others.length && (
              <small className="nav-item">Only this one</small>
            )}
          </div>
          <PlanUsage desk={desk} />
          {local.length > 0 && (
            <section className="local-models">
              <h3>Local models</h3>
              {local.map((m) => (
                <div key={m}>
                  <i className="signal active" />
                  {m}
                </div>
              ))}
            </section>
          )}
        </div>
        <footer>
          {disconnected.map((p) => (
            <button key={p.harness} className="warn" onClick={onSettings}>
              ! Connect {providerName(p.harness)}
            </button>
          ))}
          <button onClick={onSettings}>
            <span aria-hidden="true">⚙</span> Settings
          </button>
          {state.connection !== "open" && (
            <div className="daemon">
              <i className="signal" />
              Connecting to daemon…
            </div>
          )}
        </footer>
      </aside>
      <section className="workspace">
        <header className="workspace-head">
          <button
            className="icon-button"
            aria-label={sidebar ? "Hide sidebar" : "Show sidebar"}
            title={sidebar ? "Hide sidebar" : "Show sidebar"}
            aria-pressed={sidebar}
            onClick={() => setSidebar((s) => !s)}
          >
            ☰
          </button>
          <div className="crumb">
            <strong title={view === "git" ? project.root : title}>
              {view === "git" ? "Changes" : title}
            </strong>
            <span>{project.name}</span>
          </div>
          <nav className="pane-toggles" aria-label="Panels">
            {view === "chat" && (
              <button
                className="pane-toggle"
                aria-pressed={panes.side === "agents"}
                title={`Agent output (${keys("a", true)})`}
                onClick={() => setPanes((p) => toggleSide(p, "agents"))}
              >
                {activeRun && <i className="signal active" />}
                <span aria-hidden="true">▤</span>
                <span className="label">Agents</span>
              </button>
            )}
            <button
              className="pane-toggle"
              aria-pressed={side === "browser"}
              title={`Browser (${keys("b", true)})`}
              onClick={() => setPanes((p) => toggleSide(p, "browser"))}
            >
              <span aria-hidden="true">◫</span>
              <span className="label">Browser</span>
            </button>
            <button
              className="pane-toggle"
              aria-pressed={panes.terminal}
              title={`Terminal (${keys("j")})`}
              onClick={() => setPanes((p) => ({ ...p, terminal: !p.terminal }))}
            >
              <span aria-hidden="true">⌨</span>
              <span className="label">Terminal</span>
            </button>
          </nav>
        </header>
        <div className="workspace-body" data-side={side ?? undefined}>
          {view === "git" ? (
            <GitDesk key={project.id} project={project} />
          ) : (
            <section className="chat-stage" aria-label="Thread">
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
                    <h1>What should we build in {project.name}?</h1>
                    <p>
                      Choose Solo for one agent, Auto team for helpers, or
                      Review required for an independent patch review. Pick a
                      lead model or let Cuesheet choose.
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
                  </div>
                ) : (
                  <>
                    {before && (
                      <button
                        className="older"
                        onClick={() => void older()}
                        disabled={loading}
                      >
                        ↑ Earlier turns
                      </button>
                    )}
                    {loading && <small>Loading thread…</small>}
                    {shown.map((r) => (
                      <article
                        className="chat-turn"
                        key={r.id}
                        data-focused={r.id === focused?.id || undefined}
                      >
                        <div className="prompt">
                          <p>{r.prompt}</p>
                          {r.chat?.attachments && (
                            <ul
                              className="attach-list"
                              aria-label="Attachments"
                            >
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
                          <time dateTime={r.createdAt}>
                            {time(r.createdAt)}
                          </time>
                        </div>
                        <div className="response" data-status={r.status}>
                          <div className="reply-head">
                            <i className="signal" />
                            <b>Cuesheet</b>
                            {r.chat?.kind && <span>{r.chat.kind}</span>}
                            <small>{r.status}</small>
                          </div>
                          {r.chat && (
                            <RoutingDecision
                              chat={r.chat}
                              animate={routed.current.has(r.id)}
                            />
                          )}
                          {r.result?.answer ? (
                            <div className="answer">
                              <Markdown text={r.result.answer} />
                            </div>
                          ) : (
                            !isTerminalStatus(r.status) && (
                              <div className="answer working">
                                Agents are working.{" "}
                                {panes.side !== "agents" && (
                                  <button
                                    className="link"
                                    onClick={() => {
                                      setFocus(r.id);
                                      showAgents();
                                    }}
                                  >
                                    Watch their output →
                                  </button>
                                )}
                              </div>
                            )
                          )}
                          {(r.error || r.result?.error) && (
                            <p role="alert">{r.error ?? r.result?.error}</p>
                          )}
                          {(r.result?.review ||
                            (r.chat?.review &&
                              !isTerminalStatus(r.status))) && (
                            <ReviewEvidence
                              key={r.id}
                              project={project.id}
                              run={r}
                              active={r.id === last?.id}
                              progress={
                                !r.result?.review
                                  ? state.events[r.id]?.findLast(
                                      (e) => e.t === "patch-review",
                                    )?.review
                                  : undefined
                              }
                            />
                          )}
                          <TurnMeta run={r} onChanges={() => setView("git")} />
                          {r.id !== focused?.id && (
                            <button
                              className="link"
                              onClick={() => {
                                setFocus(r.id);
                                showAgents();
                              }}
                            >
                              Show this turn's agent output →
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
                      <p>{pending.prompt || "(attachments)"}</p>
                      {pending.files.length > 0 && (
                        <small>{pending.files.join(", ")}</small>
                      )}
                    </div>
                    <div className="response" data-status="queued">
                      {mode !== "auto" || model ? (
                        <p role="status">
                          Preparing {model || "the lead"}
                          {solo ? " for a solo turn" : ""}…
                        </p>
                      ) : (
                        <RoutingPending
                          candidates={candidates}
                          defaults={defaults}
                        />
                      )}
                    </div>
                  </article>
                )}
                <div ref={bottom} />
              </div>
              <div
                className="compose-area"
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
                {active && (
                  <TransferPanel projectId={project.id} chatId={active} />
                )}
                {state.standbys
                  .filter((s) => s.runId === last?.id)
                  .map((s) => (
                    <div key={s.id} className="chat-ask">
                      <span>? {s.ask}</span>
                      <button onClick={() => void desk.answer(s.id, "go")}>
                        Allow
                      </button>
                      <button onClick={() => void desk.answer(s.id, "no")}>
                        Decline
                      </button>
                    </div>
                  ))}
                <div
                  className="compose-box"
                  data-dragging={dragging || undefined}
                >
                  {files.length > 0 && (
                    <ul className="attach-list" aria-label="Files to send">
                      {files.map((p) => (
                        <PickedChip
                          key={p.key}
                          picked={p}
                          disabled={busy}
                          onRemove={() =>
                            setFiles((old) =>
                              old.filter((o) => o.key !== p.key),
                            )
                          }
                        />
                      ))}
                    </ul>
                  )}
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      void submit();
                    }}
                  >
                    <textarea
                      aria-label="Task"
                      ref={field}
                      rows={2}
                      placeholder={
                        active
                          ? "Reply, or ask for a follow-up…"
                          : "Ask Cuesheet to build, fix or explain anything…"
                      }
                      value={text}
                      onChange={(e) => setText(e.target.value)}
                      onPaste={(e) => {
                        // A pasted screenshot arrives as a file, not as text;
                        // plain text pastes fall through untouched.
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
                      className="icon-button"
                      aria-label="Attach files or images"
                      title="Attach files or images (or drop / paste them)"
                      disabled={busy}
                      onClick={() => picker.current?.click()}
                    >
                      +
                    </button>
                    <button
                      type="button"
                      className="pill"
                      aria-pressed={fullAccess}
                      disabled={busy || mode === "review"}
                      title={
                        fullAccess
                          ? "Full access for the next message: the lead can run any command and change files outside this project. Click to sandbox again."
                          : "Sandboxed: agents can only change files in this project. Click to allow full access for the next message only."
                      }
                      onClick={() => setFullAccess((f) => !f)}
                    >
                      {fullAccess ? "⚠ Full access" : "◇ Sandboxed"}
                    </button>
                    <select
                      className="routing-choice"
                      aria-label="Routing mode"
                      value={mode}
                      disabled={busy}
                      onChange={(e) => {
                        setMode(e.target.value);
                        if (e.target.value === "review") setFullAccess(false);
                      }}
                    >
                      <option value="auto">Auto team</option>
                      <option value="solo">Solo</option>
                      <option value="review">Review required</option>
                    </select>
                    <select
                      className="routing-choice"
                      aria-label="Lead model"
                      value={model}
                      disabled={busy}
                      onChange={(e) => setModel(e.target.value)}
                    >
                      <option value="">Auto lead</option>
                      {model && !candidates.some((s) => s.id === model) && (
                        <option value={model}>{model} (unavailable)</option>
                      )}
                      {candidates.map((s) => (
                        <option value={s.id} key={s.id}>
                          {s.id}
                          {!(s.model && s.id.endsWith("/" + s.model))
                            ? " · " + seatLabel(s, defaults)
                            : ""}
                        </option>
                      ))}
                    </select>
                    {mode === "review" && checks.length > 0 && (
                      <select
                        aria-label="Candidate check"
                        value={reviewCheck}
                        disabled={busy}
                        onChange={(e) => setReviewCheck(e.target.value)}
                      >
                        <option value="">No check requested</option>
                        {checks.map((name) => (
                          <option key={name} value={name}>
                            {name}
                          </option>
                        ))}
                      </select>
                    )}
                    {activeRun ? (
                      <button
                        type="button"
                        className="send stop"
                        aria-label="Stop"
                        title="Stop this turn"
                        onClick={() => void desk.stop(last.id)}
                      >
                        ■
                      </button>
                    ) : (
                      <button
                        className={"send" + (sendLabel ? " busy" : "")}
                        aria-label="Send"
                        title="Send (Enter)"
                        disabled={
                          busy || loading || (!text.trim() && !files.length)
                        }
                        onClick={() => void submit()}
                      >
                        {sendLabel ?? "↑"}
                      </button>
                    )}
                  </div>
                </div>
                <p className="compose-hint">
                  Enter to send · Shift+Enter for a new line · {keys("j")}{" "}
                  terminal
                </p>
              </div>
            </section>
          )}
          {side && (
            <>
              <Resizer
                axis="vertical"
                onDrag={(dx) =>
                  setPanes((p) => ({
                    ...p,
                    sideWidth: clampSide(p.sideWidth - dx, window.innerWidth),
                  }))
                }
              />
              <aside
                className="side-panel"
                aria-label={side === "browser" ? "Browser" : "Agent output"}
              >
                {side === "browser" ? (
                  <BrowserPane
                    request={browse}
                    suggestions={servers}
                    onClose={() => setPanes((p) => ({ ...p, side: null }))}
                  />
                ) : (
                  <>
                    <header>
                      <strong>Agents</strong>
                      {focused?.chat?.reason && (
                        <span title={focused.chat.reason}>
                          {focused.chat.coordinator
                            ? "routed by " + seatLabel(focused.chat.coordinator)
                            : focused.chat.reason}
                        </span>
                      )}
                      <button
                        className="icon-button"
                        aria-label="Close agent output"
                        title={`Close (${keys("a", true)})`}
                        onClick={() => setPanes((p) => ({ ...p, side: null }))}
                      >
                        ×
                      </button>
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
                      <AgentOutput
                        run={focused}
                        events={log}
                        defaults={defaults}
                      />
                    </div>
                  </>
                )}
              </aside>
            </>
          )}
        </div>
        {panes.terminal && (
          <div>
            <Resizer
              axis="horizontal"
              onDrag={(_dx, dy) =>
                setPanes((p) => ({
                  ...p,
                  terminalHeight: clampTerminal(
                    p.terminalHeight - dy,
                    window.innerHeight,
                  ),
                }))
              }
            />
            <TerminalPane
              projectId={project.id}
              onClose={() => setPanes((p) => ({ ...p, terminal: false }))}
              onOpenUrl={openInBrowser}
              onFound={setServers}
            />
          </div>
        )}
      </section>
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

/** A drag handle. Reports movement since the last event, not since the start. */
function Resizer({
  axis,
  onDrag,
}: {
  axis: "vertical" | "horizontal";
  onDrag: (dx: number, dy: number) => void;
}) {
  const [dragging, setDragging] = useState(false);
  const last = useRef<{ x: number; y: number } | null>(null);
  return (
    <div
      className={"resizer " + axis}
      role="separator"
      aria-orientation={axis}
      data-dragging={dragging || undefined}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        last.current = { x: e.clientX, y: e.clientY };
        setDragging(true);
      }}
      onPointerMove={(e) => {
        if (!last.current) return;
        const dx = e.clientX - last.current.x;
        const dy = e.clientY - last.current.y;
        last.current = { x: e.clientX, y: e.clientY };
        if (dx || dy) onDrag(dx, dy);
      }}
      onPointerUp={() => {
        last.current = null;
        setDragging(false);
      }}
      onPointerCancel={() => {
        last.current = null;
        setDragging(false);
      }}
    />
  );
}
