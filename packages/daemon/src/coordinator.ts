import { mkdtemp, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, resolveHost } from "@cuesheet/harness";
import type { ChatTurn, Station } from "@cuesheet/core";
import { ChatError } from "./chat.js";
import type { HarnessProber } from "./stations.js";

export type ChatPlan = Pick<
  ChatTurn,
  "agents" | "reason" | "coordinator" | "kind"
>;
export type AskModel = (
  station: Station,
  brief: string,
  json: boolean,
  signal?: AbortSignal,
  layers?: number,
) => Promise<string>;
const routeSchema = {
  type: "object",
  properties: {
    kind: { type: "string", enum: ["answer", "inspect", "edit"] },
    lead: { type: "integer", minimum: 0 },
    helpers: {
      type: "array",
      maxItems: 2,
      items: {
        type: "object",
        properties: {
          id: { type: "integer", minimum: 0 },
          task: { type: "string" },
        },
        required: ["id", "task"],
      },
    },
    reason: { type: "string" },
  },
  required: ["kind", "lead", "helpers", "reason"],
};

export function modelCaller(probe: HarnessProber): AskModel {
  return async (station, brief, json, signal, layers) => {
    const abort = AbortSignal.timeout(60000);
    const deadline = signal ? AbortSignal.any([signal, abort]) : abort;
    if (station.harness === "ollama") {
      const res = await fetch(
        resolveHost(process.env.OLLAMA_HOST) + "/api/chat",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          signal: deadline,
          body: JSON.stringify({
            model: station.model,
            stream: false,
            think: false,
            ...(json && { format: routeSchema }),
            options: {
              temperature: 0,
              num_predict: json ? 450 : 1200,
              ...(layers !== undefined && { num_gpu: layers }),
            },
            messages: [{ role: "user", content: brief }],
          }),
        },
      );
      if (!res.ok) throw Error("Ollama coordinator returned " + res.status);
      return String(
        ((await res.json()) as { message?: { content?: string } }).message
          ?.content ?? "",
      );
    }
    const bin = (await probe(station.harness)).binPath;
    if (!bin) throw Error("Coordinator executable unavailable.");
    const dir = await mkdtemp(join(tmpdir(), "cuesheet-router-"));
    try {
      const args =
        station.harness === "claude-code"
          ? [
              "-p",
              "--no-session-persistence",
              "--tools",
              "",
              "--strict-mcp-config",
            ]
          : [
              "exec",
              "--ephemeral",
              "--ignore-user-config",
              "--skip-git-repo-check",
              "--sandbox",
              "read-only",
              "--color",
              "never",
            ];
      if (station.model) args.push("--model", station.model);
      if (station.harness === "codex") args.push("-");
      const result = await run(bin, args, {
        cwd: dir,
        stdin: brief,
        signal: deadline,
      });
      if (result.code !== 0)
        throw Error("Coordinator exited before returning a response.");
      return result.stdout.trim();
    } finally {
      await rmdir(dir).catch(() => undefined);
    }
  };
}
export async function chooseTeam(
  prompt: string,
  context: string,
  eligible: Station[],
  ask: AskModel,
  gpu: (s: Station) => Promise<number | undefined>,
): Promise<ChatPlan> {
  if (!eligible.length)
    throw new ChatError(
      409,
      "Connect a provider or install an Ollama model in Project settings.",
    );
  const choices = [...eligible]
    .reverse()
    .sort(
      (a, b) => Number(b.harness === "ollama") - Number(a.harness === "ollama"),
    );
  const roster = eligible.map((s, i) => ({
    id: i,
    provider: s.harness,
    model: s.model ?? s.id,
    access:
      s.harness === "ollama"
        ? "text only"
        : s.role === "engineer"
          ? "workspace read/write"
          : "workspace read only",
  }));
  const brief = [
    "Choose a lead and zero to two read-only assistants for this task. Select a single agent for simple work. All agents already receive conversation history and the shared project notes. An answer from the notes is a text-only task. Prefer a local model for text-only work. An edit requires a workspace writer, inspection requires a workspace reader. Assign helpers only for separate useful tasks.",
    "Return only JSON with kind (one of answer, inspect, edit), lead (integer roster ID), helpers (empty array or objects with integer id and a specific task), and reason (short explanation).",
    JSON.stringify(roster),
    "Shared project memory and conversation: " + context.slice(-8000),
    "User task: " + prompt.slice(0, 12000),
  ].join("\n");
  const attempted = new Set<string>();
  for (const coordinator of choices) {
    if (attempted.has(coordinator.harness)) continue;
    attempted.add(coordinator.harness);
    try {
      const raw = await ask(
        coordinator,
        brief,
        true,
        undefined,
        await gpu(coordinator),
      );
      const start = raw.indexOf("{"),
        end = raw.lastIndexOf("}");
      const plan = JSON.parse(raw.slice(start, end + 1)) as {
        kind: string;
        lead: number;
        helpers?: { id: number; task: string }[];
        reason?: string;
      };
      if (
        !["edit", "inspect", "answer"].includes(plan.kind) ||
        !Number.isInteger(plan.lead)
      )
        continue;
      // A coordinator can notice the verification step and overlook the explicit edit preceding it.
      const command = prompt.trim();
      const requestsEdit =
        /^(?:please\s+)?(?:implement|refactor|rebuild|migrate|patch|fix)\b/i.test(
          command,
        ) ||
        /\b(?:create|edit|update|delete|rename|write)\s+(?:the\s+|a\s+)?(?:file\b|[\w./-]+\.[\w-]+\b)/i.test(
          command,
        );
      const readOnly =
        /\b(?:read.only (?:task|review)|do not (?:edit|modify|change|write)|without (?:editing|modifying|changing))\b/i.test(
          command,
        ) || /^(?:explain|plan|how|review|describe|why)\b/i.test(command);
      const kind =
        requestsEdit && !readOnly
          ? "edit"
          : (plan.kind as "edit" | "inspect" | "answer");
      const canLead = (s: Station) =>
        kind === "answer" ||
        (s.harness !== "ollama" && (kind !== "edit" || s.role === "engineer"));
      const lead =
        eligible[plan.lead] && canLead(eligible[plan.lead]!)
          ? eligible[plan.lead]
          : eligible.find(canLead);
      if (!lead)
        throw new ChatError(
          409,
          "This task needs a connected workspace provider. Connect Codex or Claude Code in Project settings.",
        );
      const agents: ChatTurn["agents"] = [];
      for (const helper of (Array.isArray(plan.helpers)
        ? plan.helpers
        : []
      ).slice(0, 2)) {
        const seat = eligible[helper.id];
        if (
          !seat ||
          seat.workspace !== lead.workspace ||
          typeof helper.task !== "string" ||
          !helper.task.trim()
        )
          continue;
        const assignment = agents.length ? "scout" : "planner";
        agents.push({
          assignment,
          task: helper.task.trim().slice(0, 800),
          station: {
            ...seat,
            id: assignment + "/" + seat.id,
            role: seat.harness === "ollama" ? "worker" : "reviewer",
          },
        });
      }
      agents.push({
        assignment: "lead",
        station:
          kind !== "edit" && lead.harness !== "ollama"
            ? { ...lead, role: "reviewer" }
            : lead,
      });
      return {
        coordinator,
        kind,
        agents,
        reason:
          typeof plan.reason === "string"
            ? plan.reason.slice(0, 260)
            : "Assigned by " + coordinator.id,
      };
    } catch (err) {
      if (err instanceof ChatError) throw err;
    }
  }
  throw new ChatError(
    503,
    "The available routing models could not return a valid assignment. Check provider status and retry.",
  );
}
