/**
 * Which model a vendor CLI runs when a Station does not name one.
 *
 * A seat with no `model` passes no `--model`, so the CLI picks — and the Desk
 * used to print the provider's name twice ("Claude Code · Claude Code") where
 * a model belonged. The CLI's choice is not a secret: it is the user's own
 * config, read the same way the CLI reads it. These readers answer only from
 * that config; when nothing is configured they say `undefined` rather than
 * naming a vendor default from memory, because vendor defaults move with plans
 * and releases and a confidently wrong label is worse than "default model".
 *
 * Lives in `core` beside `claude-usage.ts` for the same reason: the harnesses
 * read it in `probe()`, and harnesses never import each other.
 */
import { readFile } from "node:fs/promises";
import { parse as parseToml } from "smol-toml";
import { hostEnv, pathFor, type HostEnv } from "./paths.js";

type Env = Readonly<Record<string, string | undefined>>;

/**
 * `ANTHROPIC_MODEL`, then the user settings' `model`. Not the whole of Claude
 * Code's resolution, and not checked against its docs: a project's own
 * `.claude/settings*.json` can override the user file for runs in that
 * workspace, and a probe is project-agnostic, so it cannot see one. That gap
 * is why the harness prefers the model a run actually resolved to when the
 * config says nothing — and why this is a label, never a routing input.
 */
export function claudeConfiguredModel(
  settings: unknown,
  env: Env = {},
): string | undefined {
  const fromEnv = env["ANTHROPIC_MODEL"]?.trim();
  if (fromEnv) return fromEnv;
  return nonEmpty(record(settings)?.["model"]);
}

/**
 * Codex's `config.toml`: the active profile's `model` wins over the top-level
 * one, exactly as `codex` resolves it. Unparseable TOML is "not configured",
 * never a throw — this runs inside a probe, and a throwing probe takes down
 * `GET /stations` for every harness.
 */
export function codexConfiguredModel(toml: string): string | undefined {
  let doc: Record<string, unknown> | null;
  try {
    doc = record(parseToml(toml.replace(/^\uFEFF/, "")));
  } catch {
    return undefined;
  }
  if (doc === null) return undefined;
  const profile = nonEmpty(doc["profile"]);
  const fromProfile =
    profile === undefined
      ? undefined
      : nonEmpty(record(record(doc["profiles"])?.[profile])?.["model"]);
  return fromProfile ?? nonEmpty(doc["model"]);
}

/** `~/.claude/settings.json` plus the environment. Never throws. */
export async function readClaudeDefaultModel(
  env: Env = process.env,
  host: HostEnv = hostEnv(),
): Promise<string | undefined> {
  const file = pathFor(host).join(host.homedir, ".claude", "settings.json");
  let settings: unknown = null;
  try {
    settings = JSON.parse(
      (await readFile(file, "utf8")).replace(/^\uFEFF/, ""),
    ) as unknown;
  } catch {
    // Missing or hand-broken settings: the environment may still answer.
  }
  return claudeConfiguredModel(settings, env);
}

/** `$CODEX_HOME/config.toml`, else `~/.codex/config.toml`. Never throws. */
export async function readCodexDefaultModel(
  env: Env = process.env,
  host: HostEnv = hostEnv(),
): Promise<string | undefined> {
  const path = pathFor(host);
  // An empty `CODEX_HOME` is read as unset rather than as the cwd.
  const override = env["CODEX_HOME"]?.trim();
  const home = override ? override : path.join(host.homedir, ".codex");
  try {
    return codexConfiguredModel(
      await readFile(path.join(home, "config.toml"), "utf8"),
    );
  } catch {
    return undefined;
  }
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
