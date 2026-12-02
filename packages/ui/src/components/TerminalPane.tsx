import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  closeTerminal,
  createTerminal,
  listTerminals,
  runInTerminal,
  stopTerminal,
} from "../api/client.js";
import { localUrls } from "../browser.js";
import { bridge } from "../api/base.js";
import { shortcutLabel } from "../panes.js";
import {
  apply,
  blankScreen,
  remember,
  shortCwd,
  terminalSocketUrl,
  type Screen,
  type TerminalEvent,
  type TerminalInfo,
} from "../terminal.js";

const issue = (e: unknown) => (e instanceof Error ? e.message : String(e));

const keys = (key: string, shift = false) =>
  shortcutLabel(bridge()?.platform ?? navigator.platform, key, shift);

/**
 * The project terminal drawer. Sessions live in the daemon, so closing the
 * drawer (or the window) does not end a dev server; reopening replays the
 * backlog. See `packages/daemon/src/terminal.ts` for what it is and is not.
 */
export function TerminalPane({
  projectId,
  onClose,
  onOpenUrl,
  onFound,
}: {
  projectId: string;
  onClose: () => void;
  onOpenUrl: (url: string) => void;
  /** Local server URLs the visible terminal printed, for the browser pane. */
  onFound?: (urls: string[]) => void;
}) {
  const [terms, setTerms] = useState<TerminalInfo[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const [screens, setScreens] = useState<Record<string, Screen>>({});
  const [error, setError] = useState("");
  const [input, setInput] = useState("");
  const [history, setHistory] = useState<string[]>([]);
  const cursor = useRef<number | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const out = useRef<HTMLDivElement>(null);
  const follow = useRef(true);

  const addTerminal = useCallback(async () => {
    try {
      const t = await createTerminal(projectId);
      setTerms((old) => [...old, t]);
      setActive(t.id);
      setError("");
    } catch (e) {
      setError(issue(e));
    }
  }, [projectId]);

  // Pick up the sessions this project already has; open one if none.
  useEffect(() => {
    let live = true;
    void listTerminals(projectId)
      .then(async (list) => {
        if (!live) return;
        if (list.length) {
          setTerms(list);
          setActive((a) => a ?? list[0]!.id);
        } else await addTerminal();
      })
      .catch((e) => live && setError(issue(e)));
    return () => {
      live = false;
    };
  }, [projectId, addTerminal]);

  // One socket for the visible session. The backlog replay on connect is
  // idempotent (`apply` drops seen sequence numbers), so reconnecting after
  // a drop or a tab switch costs nothing.
  useEffect(() => {
    if (!active) return;
    let socket: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    const connect = () => {
      socket = new WebSocket(terminalSocketUrl(projectId, active));
      socket.onmessage = (m) => {
        const event = JSON.parse(String(m.data)) as TerminalEvent;
        setScreens((old) => ({
          ...old,
          [active]: apply(old[active] ?? blankScreen, event),
        }));
        if (event.type === "closed") done = true;
      };
      socket.onclose = (e) => {
        if (done || e.code === 1008) return;
        retry = setTimeout(connect, 1000);
      };
    };
    connect();
    return () => {
      done = true;
      clearTimeout(retry);
      socket?.close();
    };
  }, [projectId, active]);

  const screen = (active && screens[active]) || blankScreen;
  const info = terms.find((t) => t.id === active);
  const running = screen.running;
  const found = useMemo(
    () => localUrls(screen.lines.map((l) => l.text)),
    [screen.lines],
  );

  const key = found.join(" ");
  useEffect(() => {
    onFound?.(key ? key.split(" ") : []);
  }, [key, onFound]);

  useEffect(() => {
    if (follow.current) out.current?.scrollTo({ top: 1e9 });
  }, [screen.lines.length, active]);

  const submit = async () => {
    if (!active) return;
    const command = input;
    if (/^\s*(clear|cls)\s*$/i.test(command)) {
      setScreens((old) => ({
        ...old,
        [active]: { ...(old[active] ?? blankScreen), lines: [] },
      }));
      setInput("");
      return;
    }
    if (!command.trim()) return;
    setHistory((h) => remember(h, command));
    cursor.current = null;
    follow.current = true;
    try {
      await runInTerminal(projectId, active, command);
      setInput("");
      setError("");
    } catch (e) {
      setError(issue(e));
    }
  };

  const stop = () => {
    if (active) void stopTerminal(projectId, active).catch(() => undefined);
  };

  const close = async (id: string) => {
    try {
      await closeTerminal(projectId, id);
    } catch (e) {
      setError(issue(e));
      return;
    }
    const rest = terms.filter((t) => t.id !== id);
    setTerms(rest);
    setScreens(({ [id]: _gone, ...keep }) => keep);
    if (active === id) setActive(rest.at(-1)?.id ?? null);
    if (!rest.length) onClose();
  };

  return (
    <section className="shell" aria-label="Terminal">
      <div className="shell-tabs" role="tablist" aria-label="Terminals">
        <strong>Terminal</strong>
        {terms.map((t) => (
          <span
            key={t.id}
            className="shell-tab"
            role="tab"
            aria-selected={t.id === active}
          >
            <button onClick={() => setActive(t.id)} title={t.cwd}>
              <i
                className={"signal" + (screens[t.id]?.running ? " active" : "")}
              />
              {t.title}
            </button>
            <button
              className="close"
              aria-label={"Close " + t.title}
              title="Close terminal (stops what it is running)"
              onClick={() => void close(t.id)}
            >
              ×
            </button>
          </span>
        ))}
        <button
          className="icon-button"
          aria-label="New terminal"
          title="New terminal"
          onClick={() => void addTerminal()}
        >
          +
        </button>
        <span className="spacer" />
        {found.length > 0 && (
          <span className="found" aria-label="Local servers">
            {found.slice(0, 3).map((u) => (
              <button
                key={u}
                title={"Open " + u + " in the browser panel"}
                onClick={() => onOpenUrl(u)}
              >
                ↗ {u.replace(/^https?:\/\//, "").replace(/\/$/, "")}
              </button>
            ))}
          </span>
        )}
        <button
          className="icon-button"
          aria-label="Hide terminal"
          title={`Hide terminal (${keys("j")})`}
          onClick={onClose}
        >
          ⌄
        </button>
      </div>
      <div
        className="shell-out"
        ref={out}
        role="log"
        aria-live="off"
        onScroll={(e) => {
          const el = e.currentTarget;
          follow.current =
            el.scrollHeight - el.clientHeight - el.scrollTop < 48;
        }}
        onMouseUp={() => {
          // Clicking the output focuses the prompt, unless it was to select.
          if (!window.getSelection()?.toString()) field.current?.focus();
        }}
      >
        {screen.lines.map((l) => (
          <div key={l.seq} data-kind={l.kind}>
            {l.text}
          </div>
        ))}
        {error && <div data-kind="err">{error}</div>}
      </div>
      <form
        className="shell-input"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <label htmlFor="shell-command" title={screen.cwd ?? info?.cwd}>
          {shortCwd(screen.cwd ?? info?.cwd ?? null)} ›
        </label>
        <input
          id="shell-command"
          ref={field}
          autoComplete="off"
          spellCheck={false}
          disabled={!active || screen.closed}
          placeholder={
            running ? `running ${running} — Ctrl+C to stop` : "Run a command"
          }
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "c" && e.ctrlKey && running) {
              const sel = window.getSelection()?.toString();
              if (!sel) {
                e.preventDefault();
                stop();
              }
            } else if (e.key === "ArrowUp" && history.length) {
              e.preventDefault();
              const at =
                cursor.current === null
                  ? history.length - 1
                  : Math.max(0, cursor.current - 1);
              cursor.current = at;
              setInput(history[at]!);
            } else if (e.key === "ArrowDown" && cursor.current !== null) {
              e.preventDefault();
              const at = cursor.current + 1;
              cursor.current = at >= history.length ? null : at;
              setInput(at >= history.length ? "" : history[at]!);
            }
          }}
        />
        {running ? (
          <button type="button" className="pill" onClick={stop}>
            ■ stop
          </button>
        ) : (
          <small>{info?.shell}</small>
        )}
      </form>
    </section>
  );
}
