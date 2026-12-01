import type { FastifyInstance } from "fastify";
import { run } from "@cuesheet/harness";
import type { HostEnv } from "@cuesheet/core";
import type { HarnessProber } from "./stations.js";
import { localModels, parseGpuPolicy, validTag } from "./local-models.js";

export function providerTools(
  env: HostEnv,
  probe: HarnessProber,
  invalidate: (id: string) => void,
) {
  const models = localModels(env, () => invalidate("ollama"));
  const login = new Map<string, { active: boolean; message: string }>();
  function register(app: FastifyInstance) {
    app.get(
      "/providers/:provider/connect",
      async (req) =>
        login.get((req.params as { provider: string }).provider) ?? {
          active: false,
          message: "",
        },
    );
    app.post("/providers/:provider/connect", async (req, reply) => {
      const { provider } = req.params as { provider: string };
      if (provider !== "codex" && provider !== "claude-code")
        return reply.code(404).send({ error: "Unknown provider." });
      if (login.get(provider)?.active) return login.get(provider);
      const p = await probe(provider);
      if (!p.installed || !p.binPath)
        return reply
          .code(409)
          .send({ error: "Install the provider CLI first." });
      if (p.authed) return { active: false, message: "Connected." };
      if (login.get(provider)?.active) return login.get(provider);
      const status = {
        active: true,
        message: "Complete sign-in in your browser.",
      };
      login.set(provider, status);
      void run(
        p.binPath,
        provider === "codex" ? ["login"] : ["auth", "login"],
        { timeoutMs: 300000, captureStdout: false },
      )
        .then(
          (r) => {
            status.message =
              r.code === 0
                ? "Sign-in finished."
                : "Sign-in did not complete. Try connecting again.";
          },
          () => {
            status.message = "Could not start provider sign-in.";
          },
        )
        .finally(() => {
          status.active = false;
          invalidate(provider);
        });
      return reply.code(202).send(status);
    });
    app.get("/ollama/library", async () => ({
      models: await models.tagList(),
      transfer: models.transfer(),
    }));
    app.get("/ollama/recommendations", () => models.recommendations());
    app.route({
      url: "/ollama/models",
      method: ["POST", "DELETE"],
      handler: async (req, reply) => {
        const name = (req.body as { name?: unknown } | null)?.name;
        if (!validTag(name))
          return reply.code(400).send({
            error: "Enter an Ollama model tag, such as qwen2.5-coder:7b.",
          });
        try {
          if (req.method === "POST")
            return reply.code(202).send(await models.install(name));
          const result = await models.remove(name);
          invalidate("ollama");
          return result;
        } catch (e) {
          return reply
            .code(409)
            .send({ error: e instanceof Error ? e.message : String(e) });
        }
      },
    });
    app.get("/ollama/gpu-policy", () => models.policy());
    app.get("/ollama/placement", async (req, reply) => {
      const { model } = req.query as { model?: string };
      if (!validTag(model))
        return reply.code(400).send({ error: "Choose an installed model." });
      return {
        layers:
          (await models.layers({
            id: model,
            harness: "ollama",
            role: "worker",
            model,
          })) ?? null,
      };
    });
    app.put("/ollama/gpu-policy", async (req, reply) => {
      const p = parseGpuPolicy(req.body);
      if (!p)
        return reply.code(400).send({
          error:
            "Choose a GPU mode and a whole custom layer count from 0 to 1024.",
        });
      return models.save(p);
    });
  }
  return { register, layers: models.layers };
}
