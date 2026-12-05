/**
 * A project terminal: run shell commands in the project folder from any
 * client, and watch their output live.
 *
 * **A command runner, not a PTY.** Each line the user submits runs as its own
 * process through the platform shell, with stdin closed, and the session
 * carries the working directory from one command to the next. A real pseudo-
 * terminal needs a native module (`node-pty`), and that is three separate
 * risks on the platform most of this project's bugs came from: a compiler on
 * install, an ABI match with Electron, and surviving the esbuild bundle and
 * asar packaging. What a terminal pane is *for* here — `npm test`, `git log`,
 * starting a dev server and watching it — works through pipes; what does not
 * (full-screen programs, password prompts) is said in the README rather than
 * half-working.
 *
 * Per-command processes also make **stop** honest: `killTree` ends the
 * command and everything it started, which a long-lived shell fed through a
 * pipe cannot offer — there is no Ctrl+C to send down a pipe on Windows.
 *
 * Security. A terminal is a shell, so every terminal route — HTTP and socket
 * alike — checks two headers itself rather than leaning on CORS:
 *
 * - **`Origin`**, when present, must be the Desk's own (see
 *   {@link terminalOriginAllowed}). CORS alone is not enough: a POST with no
 *   body or a `text/plain` body is a "simple" request that a foreign page can
 *   send without any preflight, and a WebSocket upgrade is never preflighted.
 * - **`Host`** must be a loopback name. Binding loopback is not enough either:
 *   under DNS rebinding a page on `evil.test` re-resolves its own name to
 *   127.0.0.1 and talks to the daemon as a same-origin site, but it cannot
 *   change the `Host` it sends, which still says `evil.test`.
 *
 * Other daemon routes share the rebinding exposure; this file closes it for
 * the one that hands out a shell. Session ids are also unguessable, and only a
 * create response ever reveals one.
 */
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { run, which } from "@cuesheet/harness";
import type { ProjectRuntime } from "./projects.js";

/** One line of terminal output, or a lifecycle event, as sent to a client. */
export type TerminalEvent =
  | { seq: number; type: "output"; stream: "stdout" | "stderr"; text: string }
  | { seq: number; type: "start"; command: string; cwd: string }
  | {
      seq: number;
      type: "exit";
      code: number | null;
      cwd: string;
      stopped: boolean;
      ms: number;
    }
  | { seq: number; type: "closed" };

export interface TerminalInfo {
  id: string;
  projectId: string;
  title: string;
  cwd: string;
  shell: string;
  running: string | null;
  createdAt: string;
}

/** Lines kept per session for a client that connects late. */
export const TERMINAL_BACKLOG = 2000;
/** Sessions across the whole daemon; a runaway client should not fork-bomb. */
export const MAX_TERMINALS = 12;
/** A command longer than this is a paste accident, not a command. */
export const MAX_COMMAND_CHARS = 16_000;

/**
 * Printed by the wrapper after every command so the session learns where a
 * `cd` left it. A control character up front, so no ordinary program output
 * collides with it.
 */
export const CWD_MARKER = "\u001eCUESHEET_CWD:";

export interface ShellSpec {
  /** What the UI shows: "powershell", "pwsh", "bash", "sh". */
  name: string;
  bin: string;
  /** argv for one command, plus what to tidy up once it has exited. */
  prepare: (
    command: string,
  ) => Promise<{ args: string[]; cleanup: () => Promise<void> }>;
}

/** The PowerShell script that runs one command and reports where it ended. */
export function powershellScript(command: string): string {
  return [
    // 5.1 writes the OEM code page into a pipe unless told otherwise, and
    // draws progress bars as serialized objects on stderr.
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "$OutputEncoding = [System.Text.Encoding]::UTF8",
    "$ProgressPreference = 'SilentlyContinue'",
    "$global:LASTEXITCODE = 0",
    command,
    "$__ok = $?",
    "$__code = if ($global:LASTEXITCODE) { $global:LASTEXITCODE } elseif ($__ok) { 0 } else { 1 }",
    "[Console]::Out.WriteLine([char]30 + 'CUESHEET_CWD:' + (Get-Location).ProviderPath)",
    "exit $__code",
  ].join("\n");
}

/** The POSIX equivalent, small enough to pass as `-c`. */
export function posixScript(command: string): string {
  return (
    command +
    "\n__cuesheet_code=$?\nprintf '\\036CUESHEET_CWD:%s\\n' \"$PWD\"\nexit $__cuesheet_code\n"
  );
}

/**
 * PowerShell runs the command from a temporary `.ps1` via `-File`.
 *
 * Not `-Command` (a second layer of quoting between Node's Windows argv
 * rules and PowerShell's parser) and not `-EncodedCommand`, which was the
 * first version: in that mode PowerShell assumes its caller is another
 * PowerShell and writes every error and progress record to stderr as CLIXML,
 * so a mistyped command printed a screen of XML. `-File` writes plain text.
 * The BOM is what makes 5.1 read the file as UTF-8 rather than ANSI.
 */
function powershellSpec(name: string, bin: string): ShellSpec {
  return {
    name,
    bin,
    async prepare(command) {
      const dir = await mkdtemp(nodePath.join(tmpdir(), "cuesheet-term-"));
      const file = nodePath.join(dir, "command.ps1");
      await writeFile(file, "﻿" + powershellScript(command), "utf8");
      return {
        args: [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          file,
        ],
        cleanup: () =>
          rm(dir, { recursive: true, force: true }).catch(() => undefined),
      };
    },
  };
}

/** The shell this machine runs commands with: `pwsh` if present, else 5.1. */
export async function detectShell(
  platform: NodeJS.Platform = process.platform,
): Promise<ShellSpec> {
  if (platform === "win32") {
    const pwsh = await which("pwsh");
    if (pwsh) return powershellSpec("pwsh", pwsh);
    return powershellSpec(
      "powershell",
      (await which("powershell")) ?? "powershell.exe",
    );
  }
  const bash = await which("bash");
  return {
    name: bash ? "bash" : "sh",
    bin: bash ?? "/bin/sh",
    prepare: async (command) => ({
      args: ["-c", posixScript(command)],
      cleanup: async () => undefined,
    }),
  };
}

/**
 * Whether a WebSocket upgrade may attach to a terminal.
 *
 * Absent is a non-browser client (the CLI, a test). `file://` and `null` are
 * the packaged Desk. Any loopback http(s) origin is the daemon serving the
 * Desk itself or the Vite dev server proxying to it. Everything else is a web
 * page the user happens to have open — refused, because a browser sends a
 * WebSocket upgrade to any host without asking anyone.
 */
export function terminalOriginAllowed(origin: string | undefined): boolean {
  if (origin === undefined || origin === "") return true;
  if (origin === "null" || origin === "file://") return true;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  return ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
}

/**
 * Whether a request's `Host` names this machine. See the header: this is
 * what defeats DNS rebinding, which the loopback bind alone does not.
 */
export function terminalHostAllowed(host: string | undefined): boolean {
  if (host === undefined || host === "") return true;
  let hostname: string;
  try {
    hostname = new URL("http://" + host).hostname;
  } catch {
    return false;
  }
  return (
    hostname === "localhost" ||
    hostname === "[::1]" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)
  );
}

/** `cd` with no output to run is handled here, so it is instant. */
export function parseCd(command: string): string | null | undefined {
  const m = /^\s*(?:cd|chdir|set-location|sl)(?:\s+(.*?))?\s*$/i.exec(command);
  if (!m) return undefined;
  const target = m[1]?.trim() ?? "";
  if (/[;&|`$<>]/.test(target)) return undefined;
  return target.replace(/^(["'])(.*)\1$/, "$2") || null;
}

interface Session {
  info: TerminalInfo;
  events: TerminalEvent[];
  seq: number;
  listeners: Set<(event: TerminalEvent) => void>;
  abort: AbortController | null;
}

export interface TerminalManager {
  create(projectId: string, root: string): Promise<TerminalInfo>;
  list(projectId: string): TerminalInfo[];
  get(projectId: string, id: string): TerminalInfo | null;
  exec(projectId: string, id: string, command: string): Promise<void>;
  stop(projectId: string, id: string): boolean;
  close(projectId: string, id: string): boolean;
  attach(
    projectId: string,
    id: string,
    listener: (event: TerminalEvent) => void,
  ): { backlog: TerminalEvent[]; detach: () => void } | null;
  closeAll(): void;
}

export class TerminalError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function createTerminalManager(
  options: {
    shell?: () => Promise<ShellSpec>;
    env?: NodeJS.ProcessEnv;
  } = {},
): TerminalManager {
  const sessions = new Map<string, Session>();
  let shellPromise: Promise<ShellSpec> | null = null;
  const shell = () => (shellPromise ??= (options.shell ?? detectShell)());

  function find(projectId: string, id: string): Session | null {
    const s = sessions.get(id);
    return s && s.info.projectId === projectId ? s : null;
  }

  function emit(session: Session, event: DistributiveOmit<TerminalEvent>) {
    const full = { ...event, seq: ++session.seq } as TerminalEvent;
    session.events.push(full);
    if (session.events.length > TERMINAL_BACKLOG)
      session.events.splice(0, session.events.length - TERMINAL_BACKLOG);
    for (const l of session.listeners) l(full);
  }

  async function changeDir(session: Session, target: string | null) {
    const home = process.env["HOME"] ?? process.env["USERPROFILE"] ?? "/";
    const raw = target === null || target === "~" ? home : target;
    const expanded = raw.startsWith("~") ? home + raw.slice(1) : raw;
    const next = nodePath.resolve(session.info.cwd, expanded);
    try {
      if (!(await stat(next)).isDirectory()) throw new Error();
      session.info.cwd = next;
    } catch {
      emit(session, {
        type: "output",
        stream: "stderr",
        text: `cd: no such directory: ${raw}`,
      });
    }
  }

  return {
    async create(projectId, root) {
      if (sessions.size >= MAX_TERMINALS)
        throw new TerminalError(
          429,
          `At most ${MAX_TERMINALS} terminals can be open. Close one first.`,
        );
      const spec = await shell();
      const id = "term_" + randomBytes(16).toString("hex");
      const count = [...sessions.values()].filter(
        (s) => s.info.projectId === projectId,
      ).length;
      const info: TerminalInfo = {
        id,
        projectId,
        title: count ? `${spec.name} ${count + 1}` : spec.name,
        cwd: root,
        shell: spec.name,
        running: null,
        createdAt: new Date().toISOString(),
      };
      sessions.set(id, {
        info,
        events: [],
        seq: 0,
        listeners: new Set(),
        abort: null,
      });
      return { ...info };
    },
    list(projectId) {
      return [...sessions.values()]
        .filter((s) => s.info.projectId === projectId)
        .map((s) => ({ ...s.info }));
    },
    get(projectId, id) {
      const s = find(projectId, id);
      return s ? { ...s.info } : null;
    },
    async exec(projectId, id, command) {
      const session = find(projectId, id);
      if (!session) throw new TerminalError(404, "No such terminal.");
      if (session.abort)
        throw new TerminalError(
          409,
          "A command is still running in this terminal. Stop it or open another terminal.",
        );
      const line = command.replace(/\r?\n$/, "");
      if (!line.trim()) return;
      if (line.length > MAX_COMMAND_CHARS)
        throw new TerminalError(413, "That command is too long.");
      const abort = new AbortController();
      session.abort = abort;
      session.info.running = line;
      const started = Date.now();
      emit(session, { type: "start", command: line, cwd: session.info.cwd });

      // PowerShell benefits from avoiding a new process for a directory
      // change. On POSIX let the shell interpret quoting, escapes and globs.
      const cd = process.platform === "win32" ? parseCd(line) : undefined;
      if (cd !== undefined) {
        await changeDir(session, cd);
        session.abort = null;
        session.info.running = null;
        emit(session, {
          type: "exit",
          code: 0,
          cwd: session.info.cwd,
          stopped: false,
          ms: Date.now() - started,
        });
        return;
      }

      let spec: ShellSpec;
      let prepared: Awaited<ReturnType<ShellSpec["prepare"]>>;
      try {
        spec = await shell();
        prepared = await spec.prepare(line);
      } catch (error) {
        // Never leave the session wedged as "running" on a setup failure.
        session.abort = null;
        session.info.running = null;
        emit(session, {
          type: "output",
          stream: "stderr",
          text: error instanceof Error ? error.message : String(error),
        });
        emit(session, {
          type: "exit",
          code: null,
          cwd: session.info.cwd,
          stopped: false,
          ms: Date.now() - started,
        });
        return;
      }
      // Not awaited: the POST answers as soon as the command has started, and
      // the socket carries the rest. A dev server never "finishes".
      void run(spec.bin, prepared.args, {
        cwd: session.info.cwd,
        env: { ...(options.env ?? process.env), CUESHEET_TERMINAL: "1" },
        signal: abort.signal,
        captureStdout: false,
        captureStderr: false,
        onStdout: (text) => {
          // printf (or a build tool) can leave its last line unterminated.
          // In that case the wrapper's record shares a line with user output.
          const marker = text.indexOf(CWD_MARKER);
          if (marker !== -1) {
            session.info.cwd =
              text.slice(marker + CWD_MARKER.length) || session.info.cwd;
            if (marker > 0) {
              emit(session, {
                type: "output",
                stream: "stdout",
                text: text.slice(0, marker),
              });
            }
            return;
          }
          emit(session, { type: "output", stream: "stdout", text });
        },
        onStderr: (text) =>
          emit(session, { type: "output", stream: "stderr", text }),
      })
        .then((result) => ({ code: result.code, stopped: result.killed }))
        .catch((error: unknown) => {
          emit(session, {
            type: "output",
            stream: "stderr",
            text: error instanceof Error ? error.message : String(error),
          });
          return { code: null, stopped: false };
        })
        .then(async ({ code, stopped }) => {
          await prepared.cleanup();
          if (session.abort === abort) {
            session.abort = null;
            session.info.running = null;
          }
          if (!sessions.has(id)) return;
          emit(session, {
            type: "exit",
            code,
            cwd: session.info.cwd,
            stopped,
            ms: Date.now() - started,
          });
        });
    },
    stop(projectId, id) {
      const session = find(projectId, id);
      if (!session?.abort) return false;
      session.abort.abort();
      return true;
    },
    close(projectId, id) {
      const session = find(projectId, id);
      if (!session) return false;
      session.abort?.abort();
      sessions.delete(id);
      emit(session, { type: "closed" });
      session.listeners.clear();
      return true;
    },
    attach(projectId, id, listener) {
      const session = find(projectId, id);
      if (!session) return null;
      session.listeners.add(listener);
      return {
        backlog: [...session.events],
        detach: () => session.listeners.delete(listener),
      };
    },
    closeAll() {
      for (const s of sessions.values()) {
        s.abort?.abort();
        s.listeners.clear();
      }
      sessions.clear();
    },
  };
}

type DistributiveOmit<T> = T extends unknown ? Omit<T, "seq"> : never;

export function registerTerminalRoutes(
  app: FastifyInstance,
  runtimeFor: (
    req: FastifyRequest,
    reply: FastifyReply,
  ) => Promise<ProjectRuntime | null>,
  terminals: TerminalManager,
): void {
  // Encapsulated, so the guard applies to these routes and no others.
  void app.register(async (scope) => {
    scope.addHook("onRequest", async (req, reply) => {
      if (!terminalHostAllowed(req.headers.host))
        return reply.code(403).send({ error: "Host not allowed." });
      if (!terminalOriginAllowed(req.headers.origin))
        return reply.code(403).send({ error: "Origin not allowed." });
    });
    terminalRoutes(scope, runtimeFor, terminals);
  });
}

function terminalRoutes(
  app: FastifyInstance,
  runtimeFor: (
    req: FastifyRequest,
    reply: FastifyReply,
  ) => Promise<ProjectRuntime | null>,
  terminals: TerminalManager,
): void {
  const fail = (reply: FastifyReply, e: unknown) => {
    if (e instanceof TerminalError)
      return reply.code(e.status).send({ error: e.message });
    throw e;
  };
  app.get("/projects/:id/terminals", async (req, reply) => {
    const rt = await runtimeFor(req, reply);
    if (!rt) return reply;
    return { terminals: terminals.list(rt.project.id) };
  });
  app.post("/projects/:id/terminals", async (req, reply) => {
    const rt = await runtimeFor(req, reply);
    if (!rt) return reply;
    try {
      // The project root from the registry, never a path from the request.
      return reply
        .code(201)
        .send(await terminals.create(rt.project.id, rt.project.root));
    } catch (e) {
      return fail(reply, e);
    }
  });
  app.post("/projects/:id/terminals/:tid/input", async (req, reply) => {
    const rt = await runtimeFor(req, reply);
    if (!rt) return reply;
    const { tid } = req.params as { tid: string };
    const { command } = (req.body ?? {}) as { command?: unknown };
    if (typeof command !== "string")
      return reply.code(400).send({ error: "Send { command: string }." });
    try {
      await terminals.exec(rt.project.id, tid, command);
      return reply.code(202).send(terminals.get(rt.project.id, tid));
    } catch (e) {
      return fail(reply, e);
    }
  });
  app.post("/projects/:id/terminals/:tid/stop", async (req, reply) => {
    const rt = await runtimeFor(req, reply);
    if (!rt) return reply;
    const { tid } = req.params as { tid: string };
    if (!terminals.get(rt.project.id, tid))
      return reply.code(404).send({ error: "No such terminal." });
    return { stopped: terminals.stop(rt.project.id, tid) };
  });
  app.delete("/projects/:id/terminals/:tid", async (req, reply) => {
    const rt = await runtimeFor(req, reply);
    if (!rt) return reply;
    const { tid } = req.params as { tid: string };
    if (!terminals.close(rt.project.id, tid))
      return reply.code(404).send({ error: "No such terminal." });
    return reply.code(204).send();
  });
  app.get(
    "/projects/:id/terminals/:tid/ws",
    { websocket: true },
    (socket, request) => {
      if (!terminalOriginAllowed(request.headers.origin)) {
        socket.close(1008, "Origin not allowed.");
        return;
      }
      const { id, tid } = request.params as { id: string; tid: string };
      const attached = terminals.attach(id, tid, send);
      if (!attached) {
        socket.close(1008, "No such terminal.");
        return;
      }
      function send(event: TerminalEvent): void {
        if (socket.readyState !== socket.OPEN) return;
        try {
          socket.send(JSON.stringify(event));
        } catch {
          attached?.detach();
        }
        if (event.type === "closed") socket.close(1000, "Terminal closed.");
      }
      for (const event of attached.backlog) send(event);
      socket.on("close", attached.detach);
      socket.on("error", attached.detach);
    },
  );
}
