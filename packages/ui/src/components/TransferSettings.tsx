import { useEffect, useState } from "react";
import type { TransferSettingsView } from "@cuesheet/core";
import { request } from "../api/client.js";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * This machine's transfer settings. They are local on purpose, not part of
 * the shared profile: folder paths differ per device, and the pairing codes
 * are secrets for exactly two machines.
 */
export function TransferSettings() {
  const [s, setS] = useState<TransferSettingsView>();
  const [sources, setSources] = useState("");
  const [inbox, setInbox] = useState("");
  const [settle, setSettle] = useState(120);
  const [dest, setDest] = useState({ name: "", url: "", code: "" });
  const [pairName, setPairName] = useState("");
  const [minted, setMinted] = useState<{ name: string; code: string }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  function accept(v: TransferSettingsView) {
    setS(v);
    setSources(v.sources.join("\n"));
    setInbox(v.inbox ?? "");
    setSettle(v.settleSeconds);
  }
  async function act(work: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await work();
      accept(await request<TransferSettingsView>("/transfer/settings"));
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void request<TransferSettingsView>("/transfer/settings").then(accept, (e) =>
      setError(message(e)),
    );
  }, []);

  return (
    <section className="settings-group transfer-settings">
      <h3>Transfers</h3>
      {s && (
        <fieldset disabled={busy}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void act(async () => {
                await request("/transfer/settings", {
                  method: "PUT",
                  body: JSON.stringify({
                    sources: sources
                      .split("\n")
                      .map((l) => l.trim())
                      .filter(Boolean),
                    inbox: inbox.trim() || null,
                    settleSeconds: settle,
                  }),
                });
              });
            }}
          >
            <label>
              Approved folders this device may send from (one absolute path per
              line){" "}
              <textarea
                value={sources}
                onChange={(e) => setSources(e.target.value)}
              />
            </label>
            <label>
              A file is finalized after this many quiet seconds{" "}
              <input
                type="number"
                min={0}
                max={86400}
                value={settle}
                onChange={(e) => setSettle(Number(e.target.value))}
              />
            </label>
            <label>
              Inbox for folders received from paired devices{" "}
              <input value={inbox} onChange={(e) => setInbox(e.target.value)} />
            </label>
            <button type="submit">Save transfer folders</button>
          </form>

          <h4>Destinations this device sends to</h4>
          <ul>
            {s.destinations.map((d) => (
              <li key={d.id}>
                {d.name} <code>{d.url}</code>{" "}
                <button
                  type="button"
                  onClick={() =>
                    void act(async () => {
                      await request(`/transfer/destinations/${d.id}`, {
                        method: "DELETE",
                      });
                    })
                  }
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void act(async () => {
                await request("/transfer/destinations", {
                  method: "POST",
                  body: JSON.stringify(dest),
                });
                setDest({ name: "", url: "", code: "" });
              });
            }}
          >
            <label>
              Name{" "}
              <input
                required
                value={dest.name}
                onChange={(e) => setDest({ ...dest, name: e.target.value })}
              />
            </label>
            <label>
              Receiver address{" "}
              <input
                required
                type="url"
                placeholder="https://desktop.tailnet.ts.net:8443"
                value={dest.url}
                onChange={(e) => setDest({ ...dest, url: e.target.value })}
              />
            </label>
            <label>
              Pairing code from that device{" "}
              <input
                required
                value={dest.code}
                onChange={(e) => setDest({ ...dest, code: e.target.value })}
              />
            </label>
            <button type="submit">Pair destination</button>
          </form>

          <h4>Devices allowed to send here</h4>
          <ul>
            {s.pairings.map((p) => (
              <li key={p.id}>
                {p.name}{" "}
                <button
                  type="button"
                  onClick={() =>
                    void act(async () => {
                      await request(`/transfer/pairings/${p.id}`, {
                        method: "DELETE",
                      });
                    })
                  }
                >
                  Revoke
                </button>
              </li>
            ))}
          </ul>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void act(async () => {
                setMinted(
                  await request<{ name: string; code: string }>(
                    "/transfer/pairings",
                    {
                      method: "POST",
                      body: JSON.stringify({ name: pairName }),
                    },
                  ),
                );
                setPairName("");
              });
            }}
          >
            <label>
              Sending device name{" "}
              <input
                required
                value={pairName}
                onChange={(e) => setPairName(e.target.value)}
              />
            </label>
            <button type="submit">Create pairing code</button>
          </form>
          {minted && (
            <p>
              Code for {minted.name}, shown once: <code>{minted.code}</code>
            </p>
          )}
          <small>
            Receiving needs <code>cuesheet-receiver</code> running and exposed
            privately, for example{" "}
            <code>
              tailscale serve --bg --https=8443 http://127.0.0.1:11436
            </code>
            .
          </small>
          <small>{s.file}</small>
        </fieldset>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
