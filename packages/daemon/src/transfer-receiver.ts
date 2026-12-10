#!/usr/bin/env node
/**
 * `cuesheet-receiver [port]` — the destination half of transfers.
 *
 * A separate listener, not daemon routes, for the reason the Ollama worker is
 * one: exposing it through `tailscale serve` must not expose the daemon's own
 * routes to the tailnet. Settings are re-read per request, so a pairing made
 * in the Desk applies without a restart.
 */
import { realpath } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { hostEnv } from "@cuesheet/core";
import { createTransferReceiver, transferSettingsStore } from "./transfer.js";

export const DEFAULT_RECEIVER_PORT = 11436;

if (
  process.argv[1] &&
  pathToFileURL(await realpath(process.argv[1])).href === import.meta.url
) {
  const port = Number(process.argv[2] ?? DEFAULT_RECEIVER_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw Error("Usage: cuesheet-receiver [PORT]");
  const store = transferSettingsStore(hostEnv());
  const app = createTransferReceiver({ config: () => store.read() });
  await app.listen({ host: "127.0.0.1", port });
  console.log(`Cuesheet transfer receiver listening on 127.0.0.1:${port}`);
}
