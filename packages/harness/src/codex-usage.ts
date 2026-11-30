import spawn from "cross-spawn";
import { createInterface } from "node:readline";
import { killTree } from "./spawn.js";
import type { UsageWindow } from "./types.js";

export function rateWindows(message: unknown, seenAt: string): UsageWindow[] {
  const obj = (v: unknown): Record<string, unknown> =>
    typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  const limits = obj(obj(obj(message)["result"])["rateLimits"]);
  return ["primary", "secondary"].flatMap((key) => {
    const row = obj(limits[key]);
    const percent = row["usedPercent"],
      minutes = row["windowDurationMins"],
      reset = row["resetsAt"];
    if (
      typeof percent !== "number" ||
      !Number.isFinite(percent) ||
      percent < 0 ||
      percent > 100
    )
      return [];
    const time = typeof reset === "number" ? new Date(reset * 1000) : null;
    return [
      {
        window:
          minutes === 300 ? "five_hour" : minutes === 10080 ? "weekly" : key,
        state: "measured",
        used: percent / 100,
        seenAt,
        ...(time &&
          Number.isFinite(time.valueOf()) && { resetsAt: time.toISOString() }),
      },
    ];
  });
}

// The app server must acknowledge initialization before it accepts an account request.
export function readCodexUsage(bin: string): Promise<UsageWindow[]> {
  return new Promise((resolve) => {
    const child = spawn(bin, ["app-server"], {
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "ignore"],
    });
    const lines = createInterface({ input: child.stdout! });
    let done = false;
    function finish(rows: UsageWindow[] = []) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      lines.close();
      child.stdin?.end();
      void killTree(child);
      resolve(rows);
    }
    const timer = setTimeout(() => finish(), 4500);
    const send = (v: unknown) => child.stdin?.write(JSON.stringify(v) + "\n");
    child.once("error", () => finish());
    child.once("close", () => finish());
    child.stdin?.on("error", () => finish());
    lines.on("line", (line) => {
      let msg;
      try {
        msg = JSON.parse(line) as { id?: number; error?: unknown };
      } catch {
        return;
      }
      if (msg?.id === 1 && !msg.error)
        send({ id: 2, method: "account/rateLimits/read", params: {} });
      else if (msg?.id === 2 || msg?.error)
        finish(rateWindows(msg, new Date().toISOString()));
    });
    send({
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "cuesheet", version: "1" } },
    });
  });
}
