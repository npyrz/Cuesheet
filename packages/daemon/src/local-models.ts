import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  writeFile,
  access,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import { run, which, resolveHost } from "@cuesheet/harness";
import type {
  HostEnv,
  Station,
  GpuPolicy,
  ModelTransfer,
  ModelFit,
} from "@cuesheet/core";
import { readHardware } from "./hardware.js";

export const validTag = (name: unknown): name is string =>
  typeof name === "string" &&
  name.length <= 180 &&
  /^[\w][\w.-]*(\/[\w][\w.-]*)?(:[\w][\w.-]*)?$/.test(name);
const release = "llmfit-v1.1.21-x86_64-pc-windows-msvc";
const sha = "c2f98f41121d01df68eb2dd4b86c3269537c8c96d24dd22de3e07e093c329d43";
async function fitBinary(home: string) {
  const installed = await which("llmfit");
  if (installed) return installed;
  if (process.platform !== "win32" || process.arch !== "x64")
    throw Error("Install llmfit to see hardware recommendations.");
  const tools = path.join(home, "tools");
  await mkdir(tools, { recursive: true });
  const target = path.join(tools, release),
    exe = path.join(target, "llmfit.exe");
  try {
    await access(exe);
    return exe;
  } catch {
    /* First use on Windows. */
  }
  const stage = await mkdtemp(path.join(tools, "llmfit-"));
  const res = await fetch(
    "https://github.com/AlexsJones/llmfit/releases/download/v1.1.21/" +
      release +
      ".zip",
    { signal: AbortSignal.timeout(60000) },
  );
  if (!res.ok)
    throw Error("Could not download llmfit. GitHub returned " + res.status);
  const data = Buffer.from(await res.arrayBuffer());
  if (createHash("sha256").update(data).digest("hex") !== sha)
    throw Error("llmfit download failed its checksum.");
  const zip = path.join(stage, "download.zip");
  await writeFile(zip, data);
  try {
    const extract = await run(
      "tar.exe",
      ["-xf", zip, "-C", stage, release + "/llmfit.exe", release + "/LICENSE"],
      { timeoutMs: 30000 },
    );
    if (extract.code !== 0) throw Error("Could not unpack llmfit.");
    try {
      await rename(path.join(stage, release), target);
    } catch {
      await access(exe);
    }
    return exe;
  } finally {
    await unlink(zip).catch(() => undefined);
  }
}
export function parseGpuPolicy(value: unknown): GpuPolicy | null {
  if (!value || typeof value !== "object" || !("mode" in value)) return null;
  switch (value.mode) {
    case "auto":
    case "balanced":
    case "performance":
    case "cpu":
      return { mode: value.mode };
    case "custom":
      if (
        "layers" in value &&
        typeof value.layers === "number" &&
        Number.isInteger(value.layers) &&
        value.layers >= 0 &&
        value.layers <= 1024
      )
        return { mode: "custom", layers: value.layers };
  }
  return null;
}
export function gpuLayersFor(
  policy: GpuPolicy,
  freeMiB: number | null,
  modelMiB: number,
  blocks: number,
): number | undefined {
  if (policy.mode === "cpu") return 0;
  if (policy.mode === "custom") return policy.layers;
  if (policy.mode === "auto" || freeMiB === null || !modelMiB || !blocks)
    return undefined;
  const budget =
    policy.mode === "balanced"
      ? Math.max(0, freeMiB - 1024) * 0.65
      : Math.max(0, freeMiB - 512) * 0.9;
  return Math.min(
    blocks,
    Math.max(0, Math.floor((blocks * budget) / modelMiB)),
  );
}
export function localModels(env: HostEnv, onInstalled: () => void = () => {}) {
  const home = path.join(env.homedir, ".cuesheet"),
    file = path.join(home, "gpu-policy.json");
  const host = () => resolveHost(process.env.OLLAMA_HOST);
  const tagList = async () => {
    const r = await fetch(host() + "/api/tags", {
      signal: AbortSignal.timeout(4500),
    });
    if (!r.ok) throw Error("Ollama returned " + r.status);
    const body = (await r.json()) as {
      models?: { name: string; size: number }[];
    };
    return (body.models ?? []) as { name: string; size: number }[];
  };
  let transfer: ModelTransfer | null = null,
    fits: Promise<ModelFit[]> | undefined,
    fitAt = 0;
  const policy = async (): Promise<GpuPolicy> => {
    try {
      return (
        parseGpuPolicy(JSON.parse(await readFile(file, "utf8"))) ?? {
          mode: "balanced",
        }
      );
    } catch {
      return { mode: "balanced" };
    }
  };
  const layers = async (station: Station) => {
    if (station.harness !== "ollama" || !station.model) return undefined;
    const p = await policy();
    if (p.mode === "custom" || p.mode === "cpu" || p.mode === "auto")
      return gpuLayersFor(p, null, 0, 0);
    const hw = await readHardware();
    if (!hw.local || !hw.gpus.length) return undefined;
    try {
      const [info, models, running] = await Promise.all([
        fetch(host() + "/api/show", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: station.model }),
          signal: AbortSignal.timeout(3500),
        }).then(
          async (r) =>
            (await r.json()) as { model_info?: Record<string, unknown> },
        ),
        tagList(),
        fetch(host() + "/api/ps", { signal: AbortSignal.timeout(2500) })
          .then(
            async (r) =>
              (await r.json()) as {
                models?: { name: string; size_vram?: number }[];
              },
          )
          .catch(() => ({ models: [] })),
      ]);
      const block = Object.entries(info.model_info ?? {}).find(([k]) =>
        k.endsWith(".block_count"),
      )?.[1];
      const gpu = hw.gpus
        .filter((g) => g.usedMiB !== null)
        .sort((a, b) => b.totalMiB - b.usedMiB! - (a.totalMiB - a.usedMiB!))[0];
      // A loaded copy already occupies part of this model’s own budget.
      const residentMiB =
        hw.gpus.length === 1
          ? (running.models?.find((m) => m.name === station.model)?.size_vram ??
              0) / 1048576
          : 0;
      return gpuLayersFor(
        p,
        gpu
          ? Math.min(gpu.totalMiB, gpu.totalMiB - gpu.usedMiB! + residentMiB)
          : null,
        (models.find((m) => m.name === station.model)?.size ?? 0) / 1048576,
        Number(block) || 0,
      );
    } catch {
      return undefined;
    }
  };
  function recommendations() {
    if (!fits || Date.now() - fitAt > 600000) {
      fitAt = Date.now();
      fits = (async () => {
        if (!(await readHardware()).local)
          throw Error(
            "Hardware recommendations require an Ollama server on this PC.",
          );
        const bin = await fitBinary(home);
        const res = await run(
          bin,
          ["recommend", "--json", "--use-case", "coding", "--limit", "300"],
          { timeoutMs: 60000 },
        );
        if (res.code !== 0) throw Error("llmfit could not analyze this PC.");
        const models = JSON.parse(res.stdout).models as {
          ollama_name?: string;
          runnable?: boolean;
          fit_level: string;
          score: number;
          estimated_tps: number;
        }[];
        const seen = new Set<string>();
        return models
          .filter(
            (m) =>
              validTag(m.ollama_name) &&
              m.runnable !== false &&
              m.fit_level !== "Too Tight" &&
              !seen.has(m.ollama_name!) &&
              seen.add(m.ollama_name!),
          )
          .slice(0, 6)
          .map((m) => ({
            name: m.ollama_name!,
            fit: m.fit_level,
            score: m.score,
            tps: m.estimated_tps,
          }));
      })().catch((e) => {
        fits = undefined;
        throw e;
      });
    }
    return fits;
  }
  async function install(name: string) {
    if (transfer?.active) {
      if (transfer.name === name) return transfer;
      throw Error("Another model download is running.");
    }
    const job: ModelTransfer = {
      name,
      active: true,
      status: "Starting download",
    };
    transfer = job;
    void (async () => {
      try {
        const res = await fetch(host() + "/api/pull", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: name, stream: true }),
          signal: AbortSignal.timeout(4 * 3600000),
        });
        if (!res.ok || !res.body)
          throw Error(
            (await res.text()).slice(0, 300) || "Ollama is unavailable.",
          );
        const reader = res.body.getReader(),
          decoder = new TextDecoder();
        let pending = "";
        function line(s: string) {
          if (!s.trim()) return;
          const event = JSON.parse(s);
          if (event.error) throw Error(String(event.error));
          job.status = String(event.status ?? "Downloading");
          if (event.total > 0)
            job.percent = Math.min(
              100,
              Math.round((100 * (event.completed ?? 0)) / event.total),
            );
          else delete job.percent;
        }
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            pending += decoder.decode(value, { stream: true });
            const parts = pending.split("\n");
            pending = parts.pop() ?? "";
            for (const part of parts) line(part);
          }
          line(pending + decoder.decode());
        } finally {
          await reader.cancel().catch(() => undefined);
        }
        if (job.status === "success") onInstalled();
        if (job.status !== "success")
          throw Error("Download ended before Ollama confirmed installation.");
      } catch (e) {
        job.error = e instanceof Error ? e.message : String(e);
      } finally {
        job.active = false;
      }
    })();
    return job;
  }
  return {
    layers,
    policy,
    recommendations,
    tagList,
    transfer: () => transfer,
    install,
    async save(p: GpuPolicy) {
      await mkdir(home, { recursive: true });
      const tmp = file + "." + randomUUID();
      await writeFile(tmp, JSON.stringify(p));
      await rename(tmp, file);
      return p;
    },
    async remove(name: string) {
      if (transfer?.active && transfer.name === name)
        throw Error("Wait for this download to finish.");
      const r = await fetch(host() + "/api/delete", {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: name }),
        signal: AbortSignal.timeout(15000),
      });
      if (!r.ok) throw Error((await r.text()).slice(0, 300));
      return { removed: true };
    },
  };
}
