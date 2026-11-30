import os from "node:os";
import { run, resolveHost } from "@cuesheet/harness";
import type { LocalHardware } from "@cuesheet/core";

let cached: { expires: number; result: Promise<LocalHardware> } | undefined;
export function readHardware(): Promise<LocalHardware> {
  if (cached && cached.expires > Date.now()) return cached.result;
  const result = sample();
  cached = { expires: Date.now() + 5000, result };
  return result;
}
async function sample(): Promise<LocalHardware> {
  const cpus = os.cpus();
  const gpu = await run(
    "nvidia-smi",
    [
      "--query-gpu=name,memory.total,memory.used,utilization.gpu",
      "--format=csv,noheader,nounits",
    ],
    { timeoutMs: 2500 },
  ).catch(() => null);
  const gpus =
    gpu?.code === 0
      ? gpu.stdout
          .trim()
          .split(/\r?\n/)
          .flatMap((line) => {
            const [name, total, used, load] = line
              .split(",")
              .map((s) => s.trim());
            if (!name || !Number.isFinite(Number(total))) return [];
            return [
              {
                name,
                totalMiB: Number(total),
                usedMiB: Number.isFinite(Number(used)) ? Number(used) : null,
                utilization: Number.isFinite(Number(load))
                  ? Number(load)
                  : null,
              },
            ];
          })
      : [];
  let local = false;
  try {
    local = ["localhost", "127.0.0.1", "[::1]"].includes(
      new URL(resolveHost(process.env["OLLAMA_HOST"])).hostname,
    );
  } catch {
    /* The model probe reports an invalid server address. */
  }
  return {
    platform: os.platform(),
    cpu: cpus[0]?.model ?? "Unknown CPU",
    threads: cpus.length,
    totalBytes: os.totalmem(),
    freeBytes: os.freemem(),
    gpus,
    local,
  };
}
