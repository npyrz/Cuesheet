import { useEffect, useState } from "react";
import type {
  GpuPolicy,
  HarnessUsage,
  Limits,
  ModelFit,
  ModelTransfer,
  LocalHardware,
} from "@cuesheet/core";
import { harnessSetup } from "@cuesheet/core/setup";
import { request, fetchHardware } from "../api/client.js";
import type { DeskApi } from "../store/useDesk.js";
import { LimitsStrip } from "./LimitsStrip.js";
import { describeProviderNote, describeUsage } from "../limits.js";

type Library = {
  models: { name: string; size: number }[];
  transfer: ModelTransfer | null;
};
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const body = (method: string, data: unknown) => ({
  method,
  body: JSON.stringify(data),
});
function ProviderNote({
  usage,
  limits,
}: {
  usage: HarnessUsage[];
  limits: Limits | undefined;
}) {
  const note = describeProviderNote(usage, limits);
  return <small title={note.title || undefined}>{note.text}</small>;
}
export function PlanUsage({ desk }: { desk: DeskApi }) {
  return (
    <section className="plan-usage">
      <h3>Plan usage</h3>
      {[
        ["claude-code", "Claude Code"],
        ["codex", "Codex"],
      ].map(([id, name]) => {
        const probe = desk.state.stations?.harnesses.find(
            (p) => p.harness === id,
          ),
          usage = desk.state.usage?.filter((u) => u.harness === id);
        return (
          <div className="plan-provider" key={id}>
            <strong>{name}</strong>
            {!probe ? (
              <small>Checking provider…</small>
            ) : !probe.authed ? (
              <small>Disconnected</small>
            ) : usage?.length &&
              desk.state.stations &&
              // A row without a bar is a vendor *status* ("reports no plan
              // windows"); in a 250px sidebar that sentence read as an
              // error. Show bars when there are any, a short note otherwise.
              describeUsage(usage, desk.state.stations.limits).some((v) =>
                v.windows.some((w) => w.bar !== null),
              ) ? (
              <LimitsStrip usage={usage} limits={desk.state.stations.limits} />
            ) : (
              <ProviderNote
                usage={usage ?? []}
                limits={desk.state.stations?.limits}
              />
            )}
          </div>
        );
      })}
    </section>
  );
}
function Connection({ id, desk }: { id: string; desk: DeskApi }) {
  const probe = desk.state.stations?.harnesses.find((p) => p.harness === id),
    setup = harnessSetup(id)!;
  const [login, setLogin] = useState<{ active: boolean; message: string }>({
      active: false,
      message: "",
    }),
    [starting, setStarting] = useState(false);
  useEffect(() => {
    let alive = true;
    let t: ReturnType<typeof setTimeout>;
    const check = async () => {
      try {
        const next = await request<typeof login>(
          "/providers/" + id + "/connect",
        );
        if (!alive) return;
        setLogin(next);
        if (next.active) t = setTimeout(() => void check(), 1500);
        else if (next.message) desk.reload();
      } catch (e) {
        if (alive) setLogin({ active: false, message: message(e) });
      }
    };
    void check();
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [id, starting, desk.reload]);
  return (
    <div className="setting-row">
      <div>
        <b>{setup.name}</b>
        <small>
          {!probe
            ? "Checking…"
            : probe.authed
              ? "Connected"
              : login.message || probe.error || "Disconnected"}
        </small>
      </div>
      {probe && !probe.installed ? (
        <a href={setup.url} target="_blank" rel="noreferrer">
          Install {setup.name}
        </a>
      ) : probe && !probe.authed ? (
        <button
          disabled={starting || login.active}
          onClick={async () => {
            setStarting(true);
            try {
              setLogin(
                await request(
                  "/providers/" + id + "/connect",
                  body("POST", {}),
                ),
              );
            } catch (e) {
              setLogin({ active: false, message: message(e) });
            } finally {
              setStarting(false);
            }
          }}
        >
          {login.active ? "Connecting…" : "Connect " + setup.name}
        </button>
      ) : null}
    </div>
  );
}
export function ProviderSettings({ desk }: { desk: DeskApi }) {
  const [lib, setLib] = useState<Library | null>(null),
    [fits, setFits] = useState<ModelFit[] | null>(null),
    [finding, setFinding] = useState(false);
  const [policy, setPolicy] = useState<GpuPolicy | null>(null),
    [custom, setCustom] = useState(""),
    [info, setInfo] = useState<LocalHardware | null>(null);
  const [name, setName] = useState(""),
    [confirm, setConfirm] = useState(""),
    [rev, setRev] = useState(0),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [gpuNotice, setGpuNotice] = useState("");
  useEffect(() => {
    let live = true;
    void Promise.all([
      request<GpuPolicy>("/ollama/gpu-policy"),
      fetchHardware(),
    ])
      .then(([p, h]) => {
        if (live) {
          setPolicy(p);
          if (p.mode === "custom") setCustom(String(p.layers));
          setInfo(h);
        }
      })
      .catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, []);
  useEffect(() => {
    let live = true;
    let t: ReturnType<typeof setTimeout>;
    let polling = false;
    async function poll() {
      try {
        const value = await request<Library>("/ollama/library");
        if (!live) return;
        setLib(value);
        if (value.transfer?.active) {
          polling = true;
          t = setTimeout(() => void poll(), 900);
        } else if (polling) desk.reload();
      } catch (e) {
        if (live) setError(message(e));
      }
    }
    void poll();
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [rev, desk.reload]);
  async function mutate(method: string, model: string) {
    setBusy(true);
    setError("");
    try {
      await request("/ollama/models", body(method, { name: model }));
      setRev((n) => n + 1);
      setName("");
      setConfirm("");
      desk.reload();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  const [previewModel, setPreviewModel] = useState(""),
    [placement, setPlacement] = useState<string>("");
  const selectedModel = lib?.models.some((m) => m.name === previewModel)
    ? previewModel
    : lib?.models[0]?.name;
  const [saved, setSaved] = useState(0);
  useEffect(() => {
    let live = true;
    if (!selectedModel) return;
    setPlacement("Checking placement…");
    void request<{ layers: number | null }>(
      "/ollama/placement?model=" + encodeURIComponent(selectedModel),
    )
      .then((p) => {
        if (live)
          setPlacement(
            p.layers === null
              ? "Ollama chooses GPU placement"
              : p.layers === 0
                ? "CPU only"
                : p.layers + " GPU layers requested",
          );
      })
      .catch((e) => {
        if (live) setPlacement(message(e));
      });
    return () => {
      live = false;
    };
  }, [selectedModel, saved]);
  const transfer = lib?.transfer;
  return (
    <>
      <section className="settings-group">
        <h3>Provider connections</h3>
        <Connection id="claude-code" desk={desk} />
        <Connection id="codex" desk={desk} />
      </section>
      <section className="settings-group">
        <h3>Ollama library</h3>
        {lib?.models.map((m) => (
          <div className="setting-row" key={m.name}>
            <div>
              <b>{m.name}</b>
              <small>{(m.size / 2 ** 30).toFixed(1)} GiB</small>
            </div>
            {confirm === m.name ? (
              <div>
                <button onClick={() => setConfirm("")}>Cancel</button>
                <button
                  disabled={busy}
                  onClick={() => void mutate("DELETE", m.name)}
                >
                  Confirm removal
                </button>
              </div>
            ) : (
              <button
                disabled={busy || !!transfer?.active}
                onClick={() => setConfirm(m.name)}
              >
                Remove
              </button>
            )}
          </div>
        ))}
        {lib && !lib.models.length && <small>No models installed</small>}
        <form
          className="setting-row"
          onSubmit={(e) => {
            e.preventDefault();
            void mutate("POST", name.trim());
          }}
        >
          <input
            aria-label="Ollama model tag"
            placeholder="Model tag, e.g. qwen2.5-coder:7b"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <button disabled={!name.trim() || busy || !!transfer?.active}>
            Install
          </button>
        </form>
        {transfer && (
          <p role="status">
            {transfer.name} · {transfer.error ?? transfer.status}
            {transfer.percent !== undefined
              ? " · " + transfer.percent + "%"
              : ""}
          </p>
        )}
        <button
          disabled={finding || info?.local === false}
          onClick={async () => {
            setFinding(true);
            setError("");
            try {
              setFits(await request("/ollama/recommendations"));
            } catch (e) {
              setError(message(e));
            } finally {
              setFinding(false);
            }
          }}
        >
          {finding ? "Checking hardware fit…" : "Find recommended models"}
        </button>
        {fits && (
          <>
            <h4>Recommended by llmfit for this PC</h4>
            {!fits.length && <p>No matching Ollama tags.</p>}
            {fits.map((f) => (
              <div className="setting-row" key={f.name}>
                <div>
                  <b>{f.name}</b>
                  <small>
                    {f.fit} fit · {f.tps} estimated tokens/s
                  </small>
                </div>
                <button
                  disabled={
                    !!transfer?.active ||
                    busy ||
                    lib?.models.some((m) => m.name === f.name)
                  }
                  onClick={() => void mutate("POST", f.name)}
                >
                  {lib?.models.some((m) => m.name === f.name)
                    ? "Installed"
                    : "Install"}
                </button>
              </div>
            ))}
          </>
        )}
      </section>
      <section className="settings-group">
        <h3>Device GPU profile</h3>
        {info && (
          <>
            <p>
              {info.cpu} · {info.threads} threads ·{" "}
              {Math.round(info.totalBytes / 2 ** 30)} GiB RAM
            </p>
            {info.gpus.map((g, i) => (
              <p key={i}>
                {g.name} · {g.usedMiB ?? "?"} / {g.totalMiB} MiB VRAM
              </p>
            ))}
            {!info.local && (
              <small>
                Ollama is remote. Automatic placement uses the server’s
                defaults.
              </small>
            )}
          </>
        )}
        {policy && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const p =
                policy.mode === "custom"
                  ? { mode: "custom", layers: Number(custom) }
                  : policy;
              try {
                await request("/ollama/gpu-policy", body("PUT", p));
                setSaved((n) => n + 1);
                setGpuNotice("Saved for future turns on this device.");
              } catch (e) {
                setError(message(e));
              }
            }}
          >
            <label>
              GPU mode{" "}
              <select
                value={policy.mode}
                onChange={(e) => {
                  setGpuNotice("");
                  setPolicy(
                    e.target.value === "custom"
                      ? { mode: "custom", layers: 0 }
                      : {
                          mode: e.target.value as
                            "auto" | "cpu" | "balanced" | "performance",
                        },
                  );
                }}
              >
                {["balanced", "performance", "auto", "cpu", "custom"].map(
                  (m) => (
                    <option key={m}>{m}</option>
                  ),
                )}
              </select>
            </label>
            {policy.mode === "custom" && (
              <label>
                GPU layers{" "}
                <input
                  required
                  type="number"
                  min={0}
                  max={1024}
                  step={1}
                  value={custom}
                  onChange={(e) => {
                    setCustom(e.target.value);
                    setGpuNotice("");
                  }}
                />
              </label>
            )}
            <small>
              {
                {
                  balanced:
                    "Reserves VRAM for other apps and estimates offload for each model.",
                  performance: "Uses more available VRAM for each model.",
                  auto: "Lets Ollama choose placement.",
                  cpu: "Runs local models on the CPU.",
                  custom: "Requests an exact GPU layer count.",
                }[policy.mode]
              }
            </small>
            <button>Save GPU profile</button>
            {gpuNotice && <small role="status">{gpuNotice}</small>}
          </form>
        )}
      </section>
      {selectedModel && (
        <label className="gpu-preview">
          Saved placement for{" "}
          <select
            value={selectedModel}
            onChange={(e) => setPreviewModel(e.target.value)}
          >
            {lib?.models.map((m) => (
              <option key={m.name}>{m.name}</option>
            ))}
          </select>
          <small>{placement}</small>
        </label>
      )}
      {error && <p role="alert">{error}</p>}
    </>
  );
}
