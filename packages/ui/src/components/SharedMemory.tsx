import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { ApiError, fetchChatMemory, saveChatMemory } from "../api/client.js";
import { useModal } from "../hooks/useModal.js";
import {
  classifyConflict,
  editorText,
  isDirty,
  memoryMeter,
  memoryOrigin,
  memoryOutline,
  memoryStats,
  type MemoryLoad,
  type MemoryOrigin,
} from "../shared-memory.js";
import { Markdown } from "./Markdown.js";

type Tab = "edit" | "preview" | "agents";

/** A starting shape for a project with no notes and no context files. */
const TEMPLATE = `# Project notes

## What this is

## How to build and test

## Conventions

## Gotchas
`;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * The project's `CUESHEET.md`: the notes every lead and helper is handed at
 * the start of a chat turn.
 *
 * The editor shows what agents will *actually* receive, not just the file:
 * when the file is blank they read the project's own context files, and that
 * is said and shown rather than hidden behind an empty box. Adopting those
 * files is an explicit action, never what Save does by default — saving them
 * freezes a truncated copy, and agents stop picking up edits to `AGENTS.md`.
 *
 * A save that the daemon refuses as stale keeps the draft and shows both
 * versions side by side. It used to show the 409 text and leave the only way
 * forward as "reopen", which threw the draft away.
 */
export function SharedMemory({
  project,
  close,
  inbox,
}: {
  project: string;
  close: () => void;
  inbox: () => void;
}) {
  /** The daemon's last answer: what is on disk and what agents read. */
  const [load, setLoad] = useState<MemoryLoad | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [conflict, setConflict] = useState<MemoryLoad | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [tab, setTab] = useState<Tab>("edit");
  const area = useRef<HTMLTextAreaElement | null>(null);

  const saved = load ? editorText(load) : "";
  const dirty = load !== null && isDirty(draft, saved);
  const origin = load ? memoryOrigin(load) : null;
  const meter = useMemo(() => memoryMeter(draft), [draft]);
  const outline = useMemo(() => memoryOutline(draft), [draft]);
  const stats = useMemo(() => memoryStats(draft), [draft]);

  const apply = useCallback((next: MemoryLoad) => {
    setLoad(next);
    setDraft(editorText(next));
  }, []);

  useEffect(() => {
    let live = true;
    void fetchChatMemory(project)
      .then((v) => {
        if (live) apply(v);
      })
      .catch((e: unknown) => {
        if (live) setLoadError(message(e));
      });
    return () => {
      live = false;
    };
  }, [project, apply]);

  /** Closing with unsaved notes asks first; Escape used to drop them silently. */
  const leave = useCallback(
    (then: () => void) => {
      if (
        dirty &&
        !window.confirm("Discard your unsaved changes to the shared memory?")
      )
        return;
      then();
    },
    [dirty],
  );
  const dismiss = useCallback(() => leave(close), [leave, close]);
  const modal = useModal(dismiss);

  const save = useCallback(
    async (text: string, revision: string) => {
      setBusy(true);
      setError("");
      try {
        const written = await saveChatMemory(project, text, revision);
        setConflict(null);
        setSavedAt(Date.now());
        // Re-read rather than trust the PUT's echo alone: a blank save hands
        // agents back to the imported files, and "What agents see" must say
        // so. The echo is the fallback — the save itself did succeed.
        apply(await fetchChatMemory(project).catch(() => written));
      } catch (e) {
        if (e instanceof ApiError && e.status === 409) {
          const latest = await fetchChatMemory(project).catch(() => null);
          if (latest && classifyConflict(revision, latest) === "changed")
            setConflict(latest);
          else
            setError(
              "Another window was saving at the same moment. Save again.",
            );
        } else setError(message(e));
      } finally {
        setBusy(false);
      }
    },
    [project, apply],
  );

  const canSave = load !== null && !busy && !conflict && dirty && !meter.over;
  const trySave = () => {
    if (canSave && load) void save(draft, load.revision);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      trySave();
      return;
    }
    modal.onKeyDown(event);
  };

  const jump = (offset: number) => {
    setTab("edit");
    // After the tab switch has put the textarea back on screen.
    requestAnimationFrame(() => {
      const ta = area.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(offset, offset);
      const line = draft.slice(0, offset).split("\n").length - 1;
      const height = parseFloat(getComputedStyle(ta).lineHeight) || 18;
      ta.scrollTop = Math.max(0, line * height - height * 2);
    });
  };

  const status = loadError
    ? null
    : !load
      ? "Reading CUESHEET.md…"
      : busy
        ? "Saving…"
        : dirty
          ? "Unsaved changes"
          : savedAt
            ? "Saved · the next turn reads it"
            : "Up to date";

  return (
    <div className="scrim">
      <section
        {...modal}
        onKeyDown={onKeyDown}
        className="modal shared-memory"
        role="dialog"
        aria-modal="true"
        aria-labelledby="smem-title"
      >
        <header className="smem-head">
          <div className="smem-glyph" aria-hidden="true">
            <span />
            <span />
            <span />
          </div>
          <div className="smem-titles">
            <h2 id="smem-title">Shared memory</h2>
            <p>
              <code>CUESHEET.md</code> — handed to every lead and helper at the
              start of a chat turn.
            </p>
          </div>
          {origin && <OriginBadge origin={origin} />}
        </header>

        <div className="smem-tabs" role="tablist" aria-label="View">
          {(
            [
              ["edit", "Edit"],
              ["preview", "Preview"],
              ["agents", "What agents see"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              aria-controls={"smem-panel-" + id}
              className="smem-tab"
              onClick={() => setTab(id)}
            >
              {label}
              {id === "edit" && dirty && (
                <span className="smem-dot" aria-label="unsaved" />
              )}
            </button>
          ))}
        </div>

        <div className="smem-body">
          <div className="smem-main">
            {loadError && (
              <div className="smem-callout" data-tone="bad" role="alert">
                <strong>The shared memory could not be read.</strong>
                <span>{loadError}</span>
                {/^CUESHEET\.md (exceeds|must)/.test(loadError) && (
                  <span>
                    Agents are not reading it while it is in this state. Fix the
                    file in your editor, then reopen this panel.
                  </span>
                )}
              </div>
            )}

            {conflict && load && (
              <ConflictView
                mine={draft}
                theirs={editorText(conflict)}
                busy={busy}
                keepMine={() => void save(draft, conflict.revision)}
                takeTheirs={() => {
                  apply(conflict);
                  setConflict(null);
                }}
              />
            )}

            {!conflict && tab === "edit" && (
              <div id="smem-panel-edit" role="tabpanel" className="smem-edit">
                {origin?.kind === "imported" && !draft.trim() && (
                  <div className="smem-callout" data-tone="info">
                    <strong>
                      Agents are reading {origin.sources.join(", ")} right now.
                    </strong>
                    <span>
                      There is no Cuesheet memory yet, so each turn reads those
                      files fresh. Start CUESHEET.md from them to curate it
                      here; from then on, edits to those files no longer reach
                      agents.
                    </span>
                    <div className="smem-callout-actions">
                      <button
                        type="button"
                        onClick={() => setDraft(origin.text)}
                      >
                        Start from {origin.sources.length > 1 ? "these" : "it"}
                      </button>
                      <button type="button" onClick={() => setTab("agents")}>
                        View
                      </button>
                    </div>
                  </div>
                )}
                {origin?.kind === "empty" && !draft.trim() && (
                  <div className="smem-callout" data-tone="info">
                    <strong>No project notes yet.</strong>
                    <span>
                      The first agent turn will draft some. Or start them now.
                    </span>
                    <div className="smem-callout-actions">
                      <button type="button" onClick={() => setDraft(TEMPLATE)}>
                        Start from a template
                      </button>
                    </div>
                  </div>
                )}
                <label htmlFor="shared-notes" className="smem-sr">
                  CUESHEET.md
                </label>
                <textarea
                  id="shared-notes"
                  ref={area}
                  className="smem-editor"
                  spellCheck={false}
                  value={draft}
                  disabled={!load || busy}
                  placeholder={
                    load
                      ? "How to build and test, conventions, decisions, gotchas — anything every agent should know."
                      : ""
                  }
                  onChange={(e) => {
                    setDraft(e.target.value);
                    setSavedAt(null);
                  }}
                />
              </div>
            )}

            {!conflict && tab === "preview" && (
              <div
                id="smem-panel-preview"
                role="tabpanel"
                className="smem-preview"
              >
                {draft.trim() ? (
                  <Markdown text={draft} />
                ) : (
                  <p className="smem-muted">Nothing to preview yet.</p>
                )}
              </div>
            )}

            {!conflict && tab === "agents" && (
              <div
                id="smem-panel-agents"
                role="tabpanel"
                className="smem-preview"
              >
                <AgentsSee load={load} dirty={dirty} />
              </div>
            )}
          </div>

          <aside className="smem-rail" aria-label="Memory details">
            <section>
              <h3>Capacity</h3>
              <div
                className="smem-meter"
                data-tone={meter.tone}
                role="meter"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(meter.ratio * 100)}
                aria-label="Size of CUESHEET.md against its limit"
              >
                <span style={{ width: `${meter.ratio * 100}%` }} />
              </div>
              <p className="smem-figure" data-tone={meter.tone}>
                {meter.label}
                {meter.over && " — over the limit"}
              </p>
            </section>
            <section className="smem-stats">
              <div>
                <b>{stats.words}</b>
                <small>words</small>
              </div>
              <div>
                <b>{stats.lines}</b>
                <small>lines</small>
              </div>
              <div>
                <b>{outline.length}</b>
                <small>sections</small>
              </div>
            </section>
            <section>
              <h3>Outline</h3>
              {outline.length ? (
                <ol className="smem-outline">
                  {outline.map((h) => (
                    <li key={h.offset} data-level={h.level}>
                      <button type="button" onClick={() => jump(h.offset)}>
                        {h.text}
                      </button>
                    </li>
                  ))}
                </ol>
              ) : (
                <p className="smem-muted">
                  Headings (<code>#</code>, <code>##</code>) appear here.
                </p>
              )}
            </section>
            <section>
              <h3>Agent captures</h3>
              <p className="smem-muted">
                Facts agents propose wait in the Commons inbox for review.
              </p>
              <button
                type="button"
                className="smem-link"
                onClick={() => leave(inbox)}
              >
                Open Commons inbox →
              </button>
            </section>
          </aside>
        </div>

        <footer className="smem-foot">
          <span
            className="smem-status"
            data-state={dirty ? "dirty" : savedAt ? "saved" : "idle"}
            role="status"
          >
            {status}
          </span>
          {error && (
            <span className="smem-error" role="alert">
              {error}
            </span>
          )}
          <button type="button" onClick={dismiss}>
            Close
          </button>
          <button
            type="button"
            className="primary"
            disabled={!canSave}
            title="Save (Ctrl+S)"
            onClick={trySave}
          >
            Save memory
          </button>
        </footer>
      </section>
    </div>
  );
}

function OriginBadge({ origin }: { origin: MemoryOrigin }) {
  const [tone, text] =
    origin.kind === "saved"
      ? (["ok", "Live · CUESHEET.md"] as const)
      : origin.kind === "imported"
        ? (["info", "Live · " + origin.sources.join(", ")] as const)
        : (["dim", "Empty · first turn writes it"] as const);
  return (
    <span className="smem-badge" data-tone={tone}>
      <i aria-hidden="true" />
      {text}
    </span>
  );
}

/** The daemon's view, not the draft: what the next turn is handed. */
function AgentsSee({
  load,
  dirty,
}: {
  load: MemoryLoad | null;
  dirty: boolean;
}) {
  if (!load) return <p className="smem-muted">Reading…</p>;
  const origin = memoryOrigin(load);
  return (
    <>
      <p className="smem-muted">
        {origin.kind === "saved"
          ? "The next turn's agents receive CUESHEET.md, as saved:"
          : origin.kind === "imported"
            ? `No Cuesheet memory, so the next turn's agents receive ${origin.sources.join(", ")}, read fresh each turn:`
            : "Nothing. The first turn is asked to write project notes, which are saved here."}
        {dirty && " Your unsaved edits are not included until you save."}
      </p>
      {origin.kind === "saved" && <Markdown text={load.text} />}
      {origin.kind === "imported" && <Markdown text={origin.text} />}
    </>
  );
}

function ConflictView({
  mine,
  theirs,
  busy,
  keepMine,
  takeTheirs,
}: {
  mine: string;
  theirs: string;
  busy: boolean;
  keepMine: () => void;
  takeTheirs: () => void;
}) {
  return (
    <div className="smem-conflict" role="region" aria-label="Save conflict">
      <div className="smem-callout" data-tone="warn">
        <strong>CUESHEET.md changed while you were editing.</strong>
        <span>
          Another window, or an agent writing first notes, saved a newer
          version. Nothing was overwritten. Choose which to keep.
        </span>
      </div>
      <div className="smem-compare">
        <figure>
          <figcaption>Saved elsewhere</figcaption>
          <pre>{theirs || "(empty)"}</pre>
          <button type="button" disabled={busy} onClick={takeTheirs}>
            Use this version
          </button>
        </figure>
        <figure>
          <figcaption>Your draft</figcaption>
          <pre>{mine || "(empty)"}</pre>
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={keepMine}
          >
            Keep mine and save
          </button>
        </figure>
      </div>
    </div>
  );
}
