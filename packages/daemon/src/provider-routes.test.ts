import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import { describe, it, expect, vi } from "vitest";
import { providerTools } from "./provider-routes.js";

describe("Ollama settings through the daemon", () => {
  it("reports streamed installation, refreshes discovery, removes a tag and persists a device profile", async () => {
    let installed = false;
    const service = createServer(async (req, res) => {
      let input = "";
      for await (const chunk of req) input += String(chunk);
      const tag = "qa-model:small";
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/pull" && JSON.parse(input).model === tag) {
        installed = true;
        res.write('{"status":"pulling","total":25,"completed":5}\n');
        res.end('{"status":"success"}\n');
      } else if (req.url === "/api/tags")
        res.end(
          JSON.stringify({
            models: installed ? [{ name: tag, size: 25 }] : [],
          }),
        );
      else if (req.url === "/api/delete" && JSON.parse(input).model === tag) {
        installed = false;
        res.end("{}");
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    });
    service.listen(0, "127.0.0.1");
    await once(service, "listening");
    vi.stubEnv(
      "OLLAMA_HOST",
      "http://127.0.0.1:" + (service.address() as AddressInfo).port,
    );
    const env = {
      homedir: await mkdtemp(join(tmpdir(), "cuesheet-library-")),
      platform: process.platform,
    };
    const probe = async (harness: string) => ({
      harness,
      installed: false,
      authed: false,
    });
    const invalidate = vi.fn(),
      app = Fastify();
    providerTools(env, probe, invalidate).register(app);
    try {
      const tag = { name: "qa-model:small" };
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/ollama/models",
            payload: tag,
          })
        ).statusCode,
      ).toBe(202);
      await vi.waitFor(async () => {
        expect((await app.inject("/ollama/library")).json()).toMatchObject({
          models: [tag],
          transfer: { active: false, status: "success" },
        });
      });
      expect(invalidate).toHaveBeenCalledWith("ollama");
      expect(
        (
          await app.inject({
            method: "DELETE",
            url: "/ollama/models",
            payload: tag,
          })
        ).statusCode,
      ).toBe(200);
      expect((await app.inject("/ollama/library")).json().models).toEqual([]);
      expect(
        (
          await app.inject({
            method: "PUT",
            url: "/ollama/gpu-policy",
            payload: { mode: "custom", layers: 7 },
          })
        ).statusCode,
      ).toBe(200);
      expect(
        await providerTools(env, probe, invalidate).layers({
          id: "qa",
          harness: "ollama",
          model: "qa-model:small",
          role: "worker",
        }),
      ).toBe(7);
      expect(
        (
          await app.inject({
            method: "PUT",
            url: "/ollama/gpu-policy",
            payload: { mode: "custom", layers: -1 },
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/providers/nonexistent/connect",
            payload: {},
          })
        ).statusCode,
      ).toBe(404);
    } finally {
      await app.close();
      service.closeAllConnections();
      await new Promise<void>((resolve) => service.close(() => resolve()));
      vi.unstubAllEnvs();
    }
  });
});
