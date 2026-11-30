import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { rateWindows } from "./codex-usage.js";
it("reads the two account windows in the captured app-server response", async () => {
  const raw = await readFile(
    new URL("./fixtures/codex-account-limits.json", import.meta.url),
    "utf8",
  );
  expect(
    rateWindows(JSON.parse(raw), "now").map((w) => [
      w.window,
      w.state === "measured" && w.used,
    ]),
  ).toEqual([
    ["five_hour", 0.98],
    ["weekly", 0.54],
  ]);
  expect(rateWindows({ error: "unsupported" }, "now")).toEqual([]);
});
