import { useEffect, useState } from "react";
import type { UserProfile } from "@cuesheet/core";
import { request } from "../api/client.js";

interface Snapshot {
  profile: UserProfile;
  revision: string;
  file: string;
  activeOllamaOrigin: string | null;
}
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
export function UserSettings() {
  const [saved, setSaved] = useState<Snapshot>(),
    [draft, setDraft] = useState<UserProfile>(),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  function accept(s: Snapshot) {
    setSaved(s);
    setDraft(s.profile);
    setError("");
  }
  useEffect(() => {
    let live = true;
    void request<Snapshot>("/user/settings")
      .then((s) => {
        if (live) accept(s);
      })
      .catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, []);
  async function reload() {
    setBusy(true);
    try {
      accept(await request<Snapshot>("/user/settings"));
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  function updateDevice(
    id: string,
    patch: Partial<UserProfile["devices"][number]>,
  ) {
    if (!draft) return;
    const devices = draft.devices.map((d) =>
      d.id === id ? { ...d, ...patch } : d,
    );
    setDraft({
      ...draft,
      devices,
      ollamaDeviceId: devices.some(
        (d) =>
          d.id === draft.ollamaDeviceId && d.role !== "personal" && d.ollamaUrl,
      )
        ? draft.ollamaDeviceId
        : null,
    });
  }
  return (
    <section className="settings-group user-profile">
      <h3>User profile and devices</h3>
      {saved && draft && (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            try {
              accept(
                await request<Snapshot>("/user/settings", {
                  method: "PUT",
                  body: JSON.stringify({
                    profile: draft,
                    revision: saved.revision,
                  }),
                }),
              );
            } catch (e) {
              setError(message(e));
            } finally {
              setBusy(false);
            }
          }}
        >
          <fieldset disabled={busy}>
            <label>
              Profile name{" "}
              <input
                maxLength={100}
                value={draft.displayName}
                onChange={(e) =>
                  setDraft({ ...draft, displayName: e.target.value })
                }
              />
            </label>
            <label>
              Personal memory shared with chat agents across projects{" "}
              <textarea
                maxLength={4096}
                value={draft.personalMemory}
                onChange={(e) =>
                  setDraft({ ...draft, personalMemory: e.target.value })
                }
              />
            </label>
            {draft.devices.map((d, i) => (
              <fieldset key={d.id}>
                <legend>{d.name || "New device"}</legend>
                <label>
                  Device name{" "}
                  <input
                    required
                    maxLength={100}
                    value={d.name}
                    onChange={(e) =>
                      updateDevice(d.id, { name: e.target.value })
                    }
                  />
                </label>
                <small>
                  Worker ID: <code>{d.id}</code>
                </small>
                <label>
                  Role{" "}
                  <select
                    value={d.role}
                    onChange={(e) => {
                      const role = e.target.value as typeof d.role;
                      updateDevice(
                        d.id,
                        role === "personal"
                          ? { role, ollamaUrl: "" }
                          : { role },
                      );
                    }}
                  >
                    <option value="personal">Personal client</option>
                    <option value="compute">
                      Dedicated compute and storage
                    </option>
                    <option value="hybrid">Hybrid workstation</option>
                  </select>
                </label>
                {d.role !== "personal" && (
                  <label>
                    Ollama address{" "}
                    <input
                      type="url"
                      placeholder="https://device.tailnet.ts.net"
                      value={d.ollamaUrl}
                      onChange={(e) =>
                        updateDevice(d.id, { ollamaUrl: e.target.value })
                      }
                    />
                  </label>
                )}
                <button
                  type="button"
                  onClick={() =>
                    setDraft({
                      ...draft,
                      devices: draft.devices.filter((_, j) => i !== j),
                      ollamaDeviceId:
                        draft.ollamaDeviceId === d.id
                          ? null
                          : draft.ollamaDeviceId,
                    })
                  }
                >
                  Remove device
                </button>
              </fieldset>
            ))}
            <button
              type="button"
              onClick={() =>
                setDraft({
                  ...draft,
                  devices: [
                    ...draft.devices,
                    {
                      id: crypto.randomUUID(),
                      name: "",
                      role: "personal",
                      ollamaUrl: "",
                    },
                  ],
                })
              }
            >
              Add device
            </button>
            <label>
              Ollama device on next daemon start{" "}
              <select
                value={draft.ollamaDeviceId ?? ""}
                onChange={(e) =>
                  setDraft({ ...draft, ollamaDeviceId: e.target.value || null })
                }
              >
                <option value="">Use installation default</option>
                {draft.devices
                  .filter((d) => d.role !== "personal" && d.ollamaUrl)
                  .map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                    </option>
                  ))}
              </select>
            </label>
            <small>
              Current Ollama server:{" "}
              {saved.activeOllamaOrigin ?? "Invalid address"}
            </small>
            <small>
              An explicit OLLAMA_HOST takes precedence. Set up each worker on
              its own machine.
            </small>
            <button
              type="submit"
              disabled={JSON.stringify(draft) === JSON.stringify(saved.profile)}
            >
              Save profile
            </button>
          </fieldset>
          <small>{saved.file}</small>
        </form>
      )}
      {error && (
        <p role="alert">
          {error}{" "}
          <button type="button" disabled={busy} onClick={() => void reload()}>
            Reload saved profile
          </button>
        </p>
      )}
    </section>
  );
}
