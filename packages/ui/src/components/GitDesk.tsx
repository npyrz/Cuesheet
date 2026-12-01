import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  GitBranch,
  GitChangedFile,
  GitCommit,
  GitCommitDetail,
  GitPulls,
  GitStatus,
  ListedProject,
} from "@cuesheet/core";
import { request } from "../api/client.js";
import { ago, diffLineKind, syncAction } from "../git.js";

const issue = (e: unknown) => (e instanceof Error ? e.message : String(e));
const post = (data: unknown = {}) => ({
  method: "POST",
  body: JSON.stringify(data),
});
const KIND_MARK: Record<GitChangedFile["kind"], string> = {
  modified: "M",
  added: "A",
  deleted: "D",
  renamed: "R",
  untracked: "+",
  conflicted: "!",
};

const Diff = memo(function Diff({ text }: { text: string }) {
  const lines = useMemo(() => text.split("\n").slice(0, 6000), [text]);
  if (!text.trim()) return <p className="git-empty">No textual changes.</p>;
  return (
    <pre className="git-diff">
      {lines.map((l, i) => (
        <span key={i} data-kind={diffLineKind(l)}>
          {l + "\n"}
        </span>
      ))}
    </pre>
  );
});

type Tab = "changes" | "history" | "pulls";
type Selection =
  { kind: "file"; path: string } | { kind: "commit"; sha: string } | null;

export function GitDesk({ project }: { project: ListedProject }) {
  const base = "/projects/" + project.id + "/git";
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [missing, setMissing] = useState("");
  const [tab, setTab] = useState<Tab>("changes");
  const [log, setLog] = useState<GitCommit[]>([]);
  const [more, setMore] = useState(true);
  const [branches, setBranches] = useState<GitBranch[]>([]);
  const [pulls, setPulls] = useState<GitPulls | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [focus, setFocus] = useState<Selection>(null);
  const [diff, setDiff] = useState("");
  const [detail, setDetail] = useState<GitCommitDetail | null>(null);
  const [summary, setSummary] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [picker, setPicker] = useState(false);
  const [filter, setFilter] = useState("");
  const known = useRef(new Set<string>());

  const refresh = useCallback(async () => {
    try {
      const next = await request<GitStatus>(base + "/status");
      setMissing("");
      setStatus(next);
      // New files start selected, as in GitHub Desktop; a file the user
      // unticked stays unticked across refreshes.
      // Bookkeeping stays outside the updater: StrictMode runs updaters
      // twice, and a second pass that sees every path as "known" unticked
      // them all on first load.
      const fresh = new Set(
        next.files.map((f) => f.path).filter((p) => !known.current.has(p)),
      );
      known.current = new Set(next.files.map((f) => f.path));
      setSelected(
        (prev) =>
          new Set(
            next.files
              .map((f) => f.path)
              .filter((p) => prev.has(p) || fresh.has(p)),
          ),
      );
    } catch (e) {
      setMissing(issue(e));
    }
  }, [base]);

  const loadLog = useCallback(
    async (skip = 0) => {
      try {
        const page = await request<GitCommit[]>(
          `${base}/log?skip=${skip}&limit=60`,
        );
        setLog((old) => (skip ? [...old, ...page] : page));
        setMore(page.length === 60);
      } catch (e) {
        setError(issue(e));
      }
    },
    [base],
  );

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 4000);
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [refresh]);

  useEffect(() => {
    if (tab === "history") void loadLog();
    if (tab === "pulls")
      void request<GitPulls>(base + "/pulls").then(setPulls, (e) =>
        setPulls({ available: false, reason: issue(e), pulls: [] }),
      );
  }, [tab, base, loadLog, status?.head]);

  // Keep the diff of the open file current as it changes on disk.
  const fileVersion = status?.files
    .map((f) => f.path + f.kind + f.staged)
    .join("|");
  const focusGone =
    focus?.kind === "file" &&
    !!status &&
    !status.files.some((f) => f.path === focus.path);
  useEffect(() => {
    let live = true;
    if (focus?.kind === "file") {
      if (focusGone) {
        setFocus(null);
        return;
      }
      void request<{ diff: string }>(
        base + "/diff?path=" + encodeURIComponent(focus.path),
      ).then(
        (d) => live && setDiff(d.diff),
        (e) => live && setDiff("# " + issue(e)),
      );
    } else if (focus?.kind === "commit") {
      setDetail(null);
      void request<GitCommitDetail>(base + "/commits/" + focus.sha).then(
        (d) => live && setDetail(d),
        (e) => live && setError(issue(e)),
      );
    }
    return () => {
      live = false;
    };
  }, [focus, base, fileVersion, focusGone]);

  async function act(label: string, path: string, data?: unknown) {
    setBusy(label);
    setError("");
    setNote("");
    try {
      const next = await request<GitStatus>(base + path, post(data));
      setStatus(next);
      return next;
    } catch (e) {
      setError(issue(e));
      return null;
    } finally {
      setBusy("");
    }
  }

  async function openBranches() {
    setPicker((p) => !p);
    setFilter("");
    try {
      setBranches(await request<GitBranch[]>(base + "/branches"));
    } catch (e) {
      setError(issue(e));
    }
  }

  async function generate() {
    setBusy("generate");
    setError("");
    try {
      const m = await request<{
        summary: string;
        description: string;
        model: string;
      }>(base + "/message", post({ paths: [...selected] }));
      setSummary(m.summary);
      setDescription(m.description);
      setNote("written by " + m.model + " — review before committing");
    } catch (e) {
      setError(issue(e));
    } finally {
      setBusy("");
    }
  }

  async function commit() {
    const done = await act("commit", "/commit", {
      summary,
      description,
      paths: [...selected],
    });
    if (done) {
      setSummary("");
      setDescription("");
      setNote("committed to " + (done.branch ?? "HEAD"));
      void loadLog();
    }
  }

  if (missing && !status)
    return (
      <section className="git-desk git-missing">
        <pre aria-hidden="true">
          {"$ git status\nfatal: not a git repository"}
        </pre>
        <p>{missing}</p>
        <small>Run `git init` in {project.root} to track it here.</small>
      </section>
    );
  if (!status)
    return (
      <section className="git-desk git-missing">
        <small>reading repository…</small>
      </section>
    );

  const sync = syncAction(status);
  const files = status.files;
  const all = files.length > 0 && files.every((f) => selected.has(f.path));
  const shown = branches.filter((b) =>
    b.name.toLowerCase().includes(filter.toLowerCase()),
  );
  const canCreate =
    filter.trim() && !branches.some((b) => b.name === filter.trim());
  const compare =
    status.web && status.branch
      ? `${status.web}/compare/${encodeURIComponent(status.branch)}?expand=1`
      : null;

  return (
    <section className="git-desk" aria-label="Source control">
      <header className="git-bar">
        <div className="git-cell">
          <small>repository</small>
          <b>{project.name}</b>
        </div>
        <div className="git-cell git-branch">
          <button onClick={() => void openBranches()} aria-expanded={picker}>
            <small>current branch</small>
            <b>
              ⎇ {status.branch ?? "(detached " + status.head?.slice(0, 7) + ")"}
            </b>
          </button>
          {picker && (
            <div className="git-picker" role="dialog" aria-label="Branches">
              <input
                autoFocus
                placeholder="filter, or name a new branch…"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                onKeyDown={(e) => e.key === "Escape" && setPicker(false)}
              />
              {canCreate && (
                <button
                  className="git-new-branch"
                  onClick={async () => {
                    setPicker(false);
                    await act("switch", "/switch", {
                      branch: filter.trim(),
                      create: true,
                    });
                  }}
                >
                  + create branch <b>{filter.trim()}</b> from{" "}
                  {status.branch ?? "HEAD"}
                </button>
              )}
              <div className="git-picker-list">
                {shown.map((b) => (
                  <button
                    key={(b.remote ? "r:" : "l:") + b.name}
                    aria-current={b.current || undefined}
                    disabled={b.current || !!busy}
                    onClick={async () => {
                      setPicker(false);
                      await act("switch", "/switch", { branch: b.name });
                    }}
                  >
                    <span>{b.current ? "▸" : " "}</span>
                    {b.name}
                    <small>{b.remote ? "remote" : ago(b.date)}</small>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
        <div className="git-cell git-sync">
          <button
            disabled={!!busy}
            onClick={() => void act(sync.verb, "/" + sync.route)}
          >
            <small>
              {busy && busy !== "generate" && busy !== "commit"
                ? busy + "ing…"
                : status.fetchedAt
                  ? "last fetched " + ago(status.fetchedAt)
                  : "never fetched"}
            </small>
            <b>
              {sync.icon} {sync.label}
            </b>
          </button>
          {sync.route !== "fetch" && (
            <button
              className="git-fetch"
              disabled={!!busy}
              title="Fetch origin"
              onClick={() => void act("fetch", "/fetch")}
            >
              ⟳
            </button>
          )}
        </div>
        {compare && status.upstream && (
          <a
            className="git-pr-link"
            href={compare}
            target="_blank"
            rel="noreferrer"
          >
            open pull request ↗
          </a>
        )}
      </header>

      <div className="git-body">
        <aside className="git-side">
          <nav className="git-tabs" role="tablist">
            {(
              [
                ["changes", `changes ${files.length || ""}`],
                ["history", "history"],
                ["pulls", "pull requests"],
              ] as const
            ).map(([id, text]) => (
              <button
                key={id}
                role="tab"
                aria-selected={tab === id}
                onClick={() => setTab(id)}
              >
                {text}
              </button>
            ))}
          </nav>

          {tab === "changes" && (
            <>
              <label className="git-all">
                <input
                  type="checkbox"
                  checked={all}
                  disabled={!files.length}
                  onChange={() =>
                    setSelected(
                      all ? new Set() : new Set(files.map((f) => f.path)),
                    )
                  }
                />
                {files.length} changed file{files.length === 1 ? "" : "s"}
              </label>
              <div className="git-list">
                {files.map((f) => (
                  <div
                    key={f.path}
                    className="git-file"
                    aria-current={
                      (focus?.kind === "file" && focus.path === f.path) ||
                      undefined
                    }
                  >
                    <input
                      type="checkbox"
                      aria-label={"Include " + f.path}
                      checked={selected.has(f.path)}
                      onChange={() =>
                        setSelected((prev) => {
                          const next = new Set(prev);
                          if (next.has(f.path)) next.delete(f.path);
                          else next.add(f.path);
                          return next;
                        })
                      }
                    />
                    <button
                      title={f.from ? f.from + " → " + f.path : f.path}
                      onClick={() => setFocus({ kind: "file", path: f.path })}
                    >
                      <span>{f.path.slice(f.path.lastIndexOf("/") + 1)}</span>
                      {f.path.includes("/") && (
                        <small>
                          {f.path.slice(0, f.path.lastIndexOf("/"))}
                        </small>
                      )}
                    </button>
                    <i data-kind={f.kind} title={f.kind}>
                      {KIND_MARK[f.kind]}
                    </i>
                  </div>
                ))}
                {!files.length && (
                  <p className="git-empty">
                    No local changes.
                    {status.ahead > 0 &&
                      ` ${status.ahead} commit${status.ahead === 1 ? "" : "s"} to push.`}
                  </p>
                )}
              </div>
              <form
                className="git-commit"
                onSubmit={(e) => {
                  e.preventDefault();
                  void commit();
                }}
              >
                <div className="git-summary">
                  <input
                    aria-label="Commit summary"
                    placeholder="summary (required)"
                    maxLength={200}
                    value={summary}
                    onChange={(e) => setSummary(e.target.value)}
                  />
                  <button
                    type="button"
                    title="Write a message with a local model"
                    disabled={!selected.size || !!busy}
                    onClick={() => void generate()}
                  >
                    {busy === "generate" ? "…" : "✦"}
                  </button>
                </div>
                <textarea
                  aria-label="Commit description"
                  placeholder="description"
                  rows={4}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                />
                {note && <small className="git-note">{note}</small>}
                <button
                  type="submit"
                  className="send"
                  disabled={!summary.trim() || !selected.size || !!busy}
                >
                  {busy === "commit"
                    ? "committing…"
                    : `commit ${selected.size} to ${status.branch ?? "HEAD"}`}
                </button>
              </form>
            </>
          )}

          {tab === "history" && (
            <div className="git-list">
              {log.map((c) => (
                <button
                  key={c.sha}
                  className="git-commit-row"
                  aria-current={
                    (focus?.kind === "commit" && focus.sha === c.sha) ||
                    undefined
                  }
                  onClick={() => setFocus({ kind: "commit", sha: c.sha })}
                >
                  <b>{c.subject}</b>
                  <small>
                    {c.short} · {c.author} · {ago(c.date)}
                  </small>
                  {c.refs.length > 0 && (
                    <span className="git-refs">
                      {c.refs.map((r) => (
                        <em key={r}>{r.replace("HEAD -> ", "")}</em>
                      ))}
                    </span>
                  )}
                </button>
              ))}
              {more && log.length > 0 && (
                <button
                  className="git-more"
                  onClick={() => void loadLog(log.length)}
                >
                  ↓ older commits
                </button>
              )}
              {!log.length && <p className="git-empty">No commits yet.</p>}
            </div>
          )}

          {tab === "pulls" && (
            <div className="git-list">
              {!pulls && <p className="git-empty">loading pull requests…</p>}
              {pulls && !pulls.available && (
                <p className="git-empty">{pulls.reason}</p>
              )}
              {pulls?.pulls.map((p) => (
                <a
                  key={p.number}
                  className="git-pull"
                  href={p.url}
                  target="_blank"
                  rel="noreferrer"
                >
                  <b>
                    <i data-state={p.isDraft ? "DRAFT" : p.state}>
                      {p.isDraft ? "draft" : p.state.toLowerCase()}
                    </i>{" "}
                    #{p.number} {p.title}
                  </b>
                  <small>
                    {p.headRefName} → {p.baseRefName} · {p.author?.login ?? "?"}{" "}
                    · {ago(p.updatedAt)}
                  </small>
                </a>
              ))}
              {pulls?.available && !pulls.pulls.length && (
                <p className="git-empty">No pull requests yet.</p>
              )}
            </div>
          )}
        </aside>

        <div className="git-main">
          {error && (
            <p role="alert" className="git-error">
              {error}
            </p>
          )}
          {focus?.kind === "file" ? (
            <>
              <header className="git-main-head">{focus.path}</header>
              <Diff text={diff} />
            </>
          ) : focus?.kind === "commit" ? (
            detail ? (
              <>
                <header className="git-main-head">
                  <b>{detail.message.split("\n")[0]}</b>
                  <small>
                    {detail.sha.slice(0, 10)} · {detail.author} ·{" "}
                    {ago(detail.date)}
                  </small>
                  {detail.message.includes("\n") && (
                    <p>
                      {detail.message.split("\n").slice(1).join("\n").trim()}
                    </p>
                  )}
                </header>
                <Diff text={detail.diff} />
              </>
            ) : (
              <p className="git-empty">loading commit…</p>
            )
          ) : (
            <div className="git-idle">
              <pre aria-hidden="true">
                {`$ git status\nOn branch ${status.branch ?? "(detached)"}\n` +
                  (status.upstream
                    ? `Tracking ${status.upstream}: ${status.ahead} ahead, ${status.behind} behind\n`
                    : "Not published yet\n") +
                  `${files.length} changed file${files.length === 1 ? "" : "s"}`}
              </pre>
              <p>
                Select a file to see its diff, or a commit in history. Tick the
                files to include and press ✦ to have a local model draft the
                message.
              </p>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
