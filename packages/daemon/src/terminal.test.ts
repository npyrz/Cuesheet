import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import websocket from "@fastify/websocket";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ProjectRuntime } from "./projects.js";
import {
  CWD_MARKER,
  createTerminalManager,
  parseCd,
  registerTerminalRoutes,
  posixScript,
  powershellScript,
  terminalHostAllowed,
  terminalOriginAllowed,
  type TerminalEvent,
  type TerminalManager,
} from "./terminal.js";

async function waitFor<T>(
  read: () => T | undefined,
  timeoutMs = 20_000,
): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > until) throw new Error("Timed out waiting.");
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("terminal helpers", () => {
  it("admits the Desk's own origins and refuses web pages", () => {
    for (const ok of [
      undefined,
      "",
      "null",
      "file://",
      "http://localhost:5173",
      "http://127.0.0.1:7373",
      "http://[::1]:7373",
    ])
      expect(terminalOriginAllowed(ok)).toBe(true);
    for (const bad of [
      "https://evil.test",
      "http://localhost.evil.test",
      "http://127.0.0.1.nip.io",
      "chrome-extension://abc",
      "not a url",
    ])
      expect(terminalOriginAllowed(bad)).toBe(false);
  });

  it("recognises a bare cd and leaves compound commands to the shell", () => {
    expect(parseCd("cd packages")).toBe("packages");
    expect(parseCd('cd "my dir"')).toBe("my dir");
    expect(parseCd("cd")).toBe(null);
    expect(parseCd("Set-Location ..")).toBe("..");
    expect(parseCd("cd .. && ls")).toBe(undefined);
    expect(parseCd("cd $HOME")).toBe(undefined);
    expect(parseCd("cdk deploy")).toBe(undefined);
  });

  it("wraps a command so the session learns where it ended", () => {
    const ps = powershellScript(`echo "a b" ; Write-Output 'x'`);
    expect(ps).toContain(`echo "a b" ; Write-Output 'x'`);
    expect(ps).toContain("CUESHEET_CWD:");
    expect(ps).toContain("$ProgressPreference = 'SilentlyContinue'");
    expect(posixScript("ls")).toMatch(/^ls\n[\s\S]*CUESHEET_CWD:/);
  });
});

describe("terminal manager (real shell)", () => {
  let root: string;
  let manager: TerminalManager;
  beforeAll(async () => {
    root = await realpath(
      await mkdtemp(nodePath.join(tmpdir(), "cuesheet-term-")),
    );
    await mkdir(nodePath.join(root, "sub"));
    manager = createTerminalManager();
  });
  afterAll(async () => {
    manager.closeAll();
    await rm(root, { recursive: true, force: true });
  });

  it("runs a command, streams output, and reports the exit", async () => {
    const term = await manager.create("p1", root);
    const seen: TerminalEvent[] = [];
    manager.attach("p1", term.id, (e) => seen.push(e));
    await manager.exec("p1", term.id, "echo cuesheet-hello");
    const exit = await waitFor(() => seen.find((e) => e.type === "exit"));
    expect(
      seen.some(
        (e) => e.type === "output" && e.text.includes("cuesheet-hello"),
      ),
    ).toBe(true);
    expect(exit).toMatchObject({ code: 0, stopped: false });
    // The marker the wrapper prints is the session's business, not output.
    expect(
      seen.some((e) => e.type === "output" && e.text.includes(CWD_MARKER)),
    ).toBe(false);
    expect(manager.get("p1", term.id)?.running).toBe(null);
  }, 30_000);

  it("keeps the directory after a standalone or compound cd", async () => {
    const term = await manager.create("p1", root);
    await manager.exec("p1", term.id, "cd sub");
    await waitFor(
      () => manager.get("p1", term.id)?.running === null || undefined,
    );
    expect(manager.get("p1", term.id)?.cwd).toBe(nodePath.join(root, "sub"));
    const seen: TerminalEvent[] = [];
    manager.attach("p1", term.id, (e) => seen.push(e));
    await manager.exec(
      "p1",
      term.id,
      process.platform === "win32"
        ? "Set-Location ..; echo ok"
        : "cd .. && echo ok",
    );
    await waitFor(() => seen.find((e) => e.type === "exit"));
    expect(await realpath(manager.get("p1", term.id)!.cwd)).toBe(root);
  }, 30_000);

  it.skipIf(process.platform === "win32")(
    "honors POSIX path escapes, partial output and failed cd status",
    async () => {
      await mkdir(nodePath.join(root, "two words"));
      const term = await manager.create("p1", root);
      const seen: TerminalEvent[] = [];
      manager.attach("p1", term.id, (event) => seen.push(event));
      await manager.exec("p1", term.id, "cd two\\ words");
      await waitFor(() => seen.find((e) => e.type === "exit"));
      expect(manager.get("p1", term.id)?.cwd).toBe(
        nodePath.join(root, "two words"),
      );
      seen.length = 0;
      await manager.exec("p1", term.id, "cd .. && printf done");
      await waitFor(() => seen.find((e) => e.type === "exit"));
      expect(seen.filter((e) => e.type === "output")).toMatchObject([
        { text: "done" },
      ]);
      expect(manager.get("p1", term.id)?.cwd).toBe(root);
      seen.length = 0;
      await manager.exec("p1", term.id, "cd missing");
      const exit = await waitFor(() => seen.find((e) => e.type === "exit"));
      expect(exit).toMatchObject({ code: 1, cwd: root });
    },
  );

  it("keeps non-ASCII output intact and a clean command quiet on stderr", async () => {
    const term = await manager.create("p1", root);
    const seen: TerminalEvent[] = [];
    manager.attach("p1", term.id, (e) => seen.push(e));
    await manager.exec("p1", term.id, "echo naïve-日本");
    const exit = await waitFor(() => seen.find((e) => e.type === "exit"));
    expect(exit).toMatchObject({ code: 0 });
    expect(
      seen.some((e) => e.type === "output" && e.text.includes("naïve-日本")),
    ).toBe(true);
    expect(
      seen.filter((e) => e.type === "output" && e.stream === "stderr"),
    ).toEqual([]);
  }, 30_000);

  it("prints a shell error as text, not serialized objects", async () => {
    const term = await manager.create("p1", root);
    const seen: TerminalEvent[] = [];
    manager.attach("p1", term.id, (e) => seen.push(e));
    await manager.exec("p1", term.id, "definitely-not-a-command-xyz");
    const exit = await waitFor(() => seen.find((e) => e.type === "exit"));
    const err = seen
      .filter((e) => e.type === "output" && e.stream === "stderr")
      .map((e) => (e.type === "output" ? e.text : ""))
      .join("\n");
    expect(err).toContain("definitely-not-a-command-xyz");
    expect(err).not.toContain("CLIXML");
    expect(exit).not.toMatchObject({ code: 0 });
  }, 30_000);

  it("reports a failing command's exit code", async () => {
    const term = await manager.create("p1", root);
    const seen: TerminalEvent[] = [];
    manager.attach("p1", term.id, (e) => seen.push(e));
    await manager.exec("p1", term.id, "exit 3");
    const exit = await waitFor(() => seen.find((e) => e.type === "exit"));
    expect(exit).toMatchObject({ code: 3 });
  }, 30_000);

  it("refuses a second command while one runs, and stops it on request", async () => {
    const term = await manager.create("p1", root);
    const seen: TerminalEvent[] = [];
    manager.attach("p1", term.id, (e) => seen.push(e));
    await manager.exec(
      "p1",
      term.id,
      process.platform === "win32" ? "Start-Sleep -Seconds 30" : "sleep 30",
    );
    await expect(manager.exec("p1", term.id, "echo no")).rejects.toMatchObject({
      status: 409,
    });
    expect(manager.stop("p1", term.id)).toBe(true);
    const exit = await waitFor(() => seen.find((e) => e.type === "exit"));
    expect(exit).toMatchObject({ stopped: true });
  }, 30_000);

  it("keeps one project's terminals out of another's", async () => {
    const term = await manager.create("p1", root);
    expect(manager.get("p2", term.id)).toBe(null);
    expect(manager.list("p2").some((t) => t.id === term.id)).toBe(false);
    expect(manager.close("p2", term.id)).toBe(false);
  });
});

describe("terminal routes", () => {
  let app: FastifyInstance;
  let root: string;
  let url: string;
  const manager = createTerminalManager();
  beforeAll(async () => {
    root = await realpath(
      await mkdtemp(nodePath.join(tmpdir(), "cuesheet-term-routes-")),
    );
    app = Fastify();
    await app.register(websocket);
    const rt = { project: { id: "proj", root } } as unknown as ProjectRuntime;
    registerTerminalRoutes(
      app,
      async (req, reply) => {
        if ((req.params as { id: string }).id !== "proj") {
          void reply.code(404).send({ error: "No such project." });
          return null;
        }
        return rt;
      },
      manager,
    );
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    url =
      "127.0.0.1:" +
      String(typeof address === "object" && address ? address.port : 0);
  });
  afterAll(async () => {
    manager.closeAll();
    await app.close();
    await rm(root, { recursive: true, force: true });
  });

  it("creates in the project root, ignoring any path in the request", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/projects/proj/terminals",
      payload: { cwd: "/etc" },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ cwd: root });
    const list = await app.inject({ url: "/projects/proj/terminals" });
    expect(list.json().terminals).toHaveLength(1);
  });

  it("refuses a socket from a foreign origin and serves the Desk's", async () => {
    const { WebSocket } = await import("ws");
    const created = (
      await app.inject({ method: "POST", url: "/projects/proj/terminals" })
    ).json() as { id: string };
    const path = `ws://${url}/projects/proj/terminals/${created.id}/ws`;

    // Refused before the upgrade, so the client sees a 403, not a socket.
    const foreign = new WebSocket(path, { origin: "https://evil.test" });
    const status = await new Promise<number>((resolve) => {
      foreign.on("unexpected-response", (_req, res) =>
        resolve(res.statusCode ?? 0),
      );
      foreign.on("open", () => resolve(101));
    });
    expect(status).toBe(403);

    const desk = new WebSocket(path, { origin: "http://localhost:5173" });
    const events: TerminalEvent[] = [];
    desk.on("message", (m) => events.push(JSON.parse(String(m))));
    await new Promise((r) => desk.on("open", r));
    const ran = await app.inject({
      method: "POST",
      url: `/projects/proj/terminals/${created.id}/input`,
      payload: { command: "echo via-socket" },
    });
    expect(ran.statusCode).toBe(202);
    await waitFor(() => events.find((e) => e.type === "exit"));
    expect(
      events.some((e) => e.type === "output" && e.text.includes("via-socket")),
    ).toBe(true);
    desk.close();
  }, 30_000);

  it("refuses a foreign origin and a rebinding host on every route", async () => {
    // No body: a "simple" request a foreign page can send with no preflight.
    const foreign = await app.inject({
      method: "POST",
      url: "/projects/proj/terminals",
      headers: { origin: "https://evil.test" },
    });
    expect(foreign.statusCode).toBe(403);
    // DNS rebinding: same-origin to the browser, but the Host gives it away.
    const rebound = await app.inject({
      method: "POST",
      url: "/projects/proj/terminals/term_x/input",
      headers: { host: "evil.test:7373", "content-type": "text/plain" },
      payload: "echo pwned",
    });
    expect(rebound.statusCode).toBe(403);
    for (const host of ["127.0.0.1:7373", "localhost:5173", "[::1]:7373"])
      expect(terminalHostAllowed(host)).toBe(true);
    for (const host of ["evil.test", "127.0.0.1.evil.test", "0.0.0.0:7373"])
      expect(terminalHostAllowed(host)).toBe(false);
  });

  it("404s a terminal id from nowhere", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/projects/proj/terminals/term_nope/input",
      payload: { command: "echo" },
    });
    expect(res.statusCode).toBe(404);
  });
});
