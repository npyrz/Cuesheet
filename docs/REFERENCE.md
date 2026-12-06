# Cuesheet reference

This document holds the operational and technical detail that would otherwise
make the project README difficult to scan. Start with the [README](../README.md)
for the short introduction, see the [system design diagrams](system-design/)
for architecture, and use [PLAN-STEP.MD](../PLAN-STEP.MD) as the canonical
roadmap and status record.

> **Release status:** the latest packaged release is `v0.1.0-alpha`. The
> repository is on the beta development track, but it is not yet a beta
> release. The source can do substantially more than the published alpha
> installers.

## Contents

- [Install and run](#install-and-run)
- [Concepts](#concepts)
- [Configuration](#configuration)
- [Roles and leashes](#roles-and-leashes)
- [Harnesses](#harnesses)
- [Usage, routing, and the ledger](#usage-routing-and-the-ledger)
- [Gates](#gates)
- [The Commons](#the-commons)
- [HTTP and WebSocket API](#http-and-websocket-api)
- [Development](#development)
- [Security and privacy](#security-and-privacy)
- [Troubleshooting and FAQ](#troubleshooting-and-faq)

## Install and run

### Requirements

- Node.js 22 or newer and npm. The default run store uses `node:sqlite`, which
  is available from Node 22.13; older 22.x runtimes fall back to the file store.
- Git. Cuesheet uses it for workspace diffs and for Commons history.
- macOS 13+ or Windows 10+. Linux may work from source, but it is not yet a
  tested, packaged target and remains on the 1.0 checklist.
- At least one supported harness installed. Authenticate with the harness's own
  CLI; Cuesheet does not ask for or store the model credential.

The currently shipped runtime integrations are:

| Harness | Runtime | Supported roles |
|---|---|---|
| `claude-code` | Claude Code CLI | engineer, reviewer, caller |
| `codex` | Codex CLI | engineer, reviewer, caller |
| `ollama` | Ollama | worker |
| `mock` | Built-in development harness | engineer, reviewer, worker |

The `caller` role exists in the type system and is declared by the two hosted
CLI harnesses, but the Caller workflow is not built yet. Ollama deliberately
accepts only the `worker` role.

### Published alpha installers

The [`v0.1.0-alpha` release](https://github.com/npyrz/Cuesheet/releases/tag/v0.1.0-alpha)
contains a Windows x64 NSIS installer and macOS DMG/ZIP builds for Apple
Silicon and Intel. They are unsigned:

- On macOS, right-click the application and choose **Open**, or remove the
  quarantine attribute with
  `xattr -d com.apple.quarantine /Applications/Cuesheet.app`.
- On Windows, SmartScreen may require **More info** then **Run anyway**.
- Do not select a non-empty install directory on Windows. The alpha
  uninstaller removes its selected directory; use the default or a dedicated
  empty folder.

Signing, notarization, and auto-update belong to the remaining beta release
work. The packaged alpha is also older than the current beta-track source, so
use a checkout when evaluating current project, limits, ledger, Gate, Ollama,
or Commons behavior.

### Run current source

```bash
git clone https://github.com/npyrz/Cuesheet.git
cd Cuesheet
npm install
npm run build
npm run dev -w packages/desktop
```

The Electron application embeds the daemon. To develop the browser UI instead,
run these in separate terminals:

```bash
npx cuesheetd
npm run dev -w packages/ui
```

The Vite development server is at `http://localhost:5173` and proxies API
requests to the daemon on `127.0.0.1:7373`.

To build local installers:

```bash
npm run dist -w packages/desktop
```

Artifacts are written under `packages/desktop/release`. Build installers on
the platform they target.

## Concepts

| Term | Meaning |
|---|---|
| Desk | The React control surface used by both the browser and Electron shell. |
| Project | A registered codebase with its own configuration, runs, queue, and event stream. |
| Station | One harness and model in one role, attached to a workspace and leash. |
| Harness | An adapter for a model runtime such as Claude Code, Codex, or Ollama. |
| Role | The Station's seat: `engineer`, `reviewer`, `worker`, or `caller`. |
| Leash | Workspace containment plus allowed and denied path globs. |
| Cuesheet | An ordered list of Station actions and Gate checks. |
| Gate | A policy decision over reviewer verdicts, findings, and vendor diversity. |
| Standby | A run waiting for a human `go` or `no` answer. |
| Commons | A local Git-backed store of durable Markdown facts projected into harness context files. |

One daemon serves every registered project. There is no daemon-side "active
project"; a project ID in the URL identifies the project. Switching the Desk
to another project does not stop a run.

## Configuration

The Desk can create Stations, but the underlying format is TOML. For a project
with ID `<id>`, configuration is resolved in this order:

1. `<project-root>/cuesheet.toml`
2. `~/.cuesheet/projects/<id>/cuesheet.toml`

The repository-local file is useful when a team wants to review and share its
Station layout. The home-directory fallback lets someone use Cuesheet without
adding a file to the repository.

An optional top-level `version = 1` names the config format. Leaving it out
means version 1, which is the format every released build has written, so no
existing file needs it and Cuesheet never adds it. A build that finds a
version newer than it understands refuses the file, including refusing to add
a Station to it, instead of reading a format it only half understands. When a
format change ships, older files are upgraded as they are read. The file on
disk is never rewritten, because it is often committed and shared with
teammates on other builds.

### Complete schema example

The Stations, Gate, cuesheet, limits, and Commons approval policy below are
live. The later Caller, On-Call, trigger, and remote tables are included to
document the preserved schema only; the parser retains them with warnings, but
their product features are not implemented yet. Commons Git sync is configured
globally from the Desk or HTTP API, not from a project configuration.

```toml
[desk]
name = "api-team"

[[station]]
id        = "opus"
harness   = "claude-code"
role      = "engineer"
model     = "opus"
workspace = "~/code/api"
paths     = ["src/**", "tests/**"]
deny      = ["**/*.env", "infra/**", ".git/**"]

[[station]]
id        = "codex-review"
harness   = "codex"
role      = "reviewer"
workspace = "~/code/api"
paths     = ["src/**", "tests/**"]
deny      = ["**/*.env", "infra/**", ".git/**"]

[[station]]
id        = "backup-engineer"
harness   = "codex"
role      = "engineer"
workspace = "~/code/api"
paths     = ["src/**", "tests/**"]
deny      = ["**/*.env", "infra/**", ".git/**"]

[[station]]
id        = "local-worker"
harness   = "ollama"
role      = "worker"
model     = "qwen3-coder"
workspace = "~/code/api"
paths     = ["src/**", "tests/**"]
deny      = ["**/*.env", "infra/**", ".git/**"]

[gate.default]
require            = "1-of-1"
distinct_vendors   = 2
blocking           = ["security", "correctness"]
skip_if_diff_under = 20
always_review      = ["src/auth/**", "infra/**"]
never_review       = ["**/package-lock.json", "vendor/**"]

[hook.format]
command         = ["npx", "prettier", "--write", "."]
timeout_seconds = 300      # default
on_failure      = "fail"   # default; or "continue"

[cuesheet.ship]
cues = [
  { station = "opus", action = "implement" },
  { hook = "format" },
  { station = "codex-review", action = "review", mode = "adversarial" },
  { gate = "default" },
  { station = "local-worker", action = "commit-message" },
]

[limits]
warn_at     = 0.85
block_at    = 0.97
when_capped = { opus = "backup-engineer" }
max_brief_bytes = 200000

[repo_map]
mode      = "projection"   # default "off"
max_bytes = 24000

# Deferred workflow tables below: parsed and preserved, not executed today.
[caller]
station  = "opus"
budget   = 4000
autorun  = false
min_gate = "default"

[oncall]
enabled       = true
workspace     = "~/code/api"
branch_from   = "deployed"
budget        = 15000
max_per_hour  = 3
dedupe_window = "30m"
cues = [
  { station = "local-worker", action = "triage" },
  { station = "opus", action = "patch", require_failing_test = true },
  { station = "codex-review", action = "review", mode = "adversarial" },
  { gate = "hotfix" },
]

[[trigger]]
id     = "sentry"
kind   = "webhook"
match  = { level = "error", environment = "production" }
secret = "$SENTRY_WEBHOOK_SECRET"

[gate.hotfix]
require          = "1-of-1"
distinct_vendors = 2
blocking         = ["security", "correctness", "data-loss", "unreproduced"]
merges           = false

# Only approval is project configuration. Store, projection, MCP, and sync
# behavior are global and controlled by the daemon.
[commons]
store      = "~/.cuesheet/commons"
project_to = ["CLAUDE.md", "AGENTS.md"]
mcp        = true
approval   = "inbox"

[remote]
bind    = "127.0.0.1:7373"
tailnet = true
pairing = "qr"
```

Station IDs must start with an alphanumeric character and may contain letters,
digits, dots, dashes, and underscores. `paths` and `deny` are optional, but an
absent or empty allow list denies every path. Deny rules always win.

`model` and `effort` are optional. `effort` is one of `low`, `medium`, `high`,
`xhigh` or `max`; Claude Code receives it as `--effort`, Codex as
`model_reasoning_effort` (`max` becomes `xhigh`), and Ollama ignores it.

In a chat, the coordinator picks a model and effort for every seat that does not
pin them: Claude Code from `haiku`, `sonnet` and `opus`, and Codex for effort
only, keeping its own default model. Helpers are capped at `medium`. A value set
in `cuesheet.toml` always wins over the coordinator. The coordinator's own
routing and summary calls use `haiku` at `low` effort when its seat has no pinned
model. Local Ollama seats run with a fixed 8K context, thinking off, a 2,048-token
answer cap, and a system prompt that forbids claiming any action. Briefs longer
than the window are trimmed, and the cut is marked.
`warn_at` defaults to `0.85`, `block_at` to `0.97`, `when_capped` to an
empty mapping, and `max_brief_bytes` to `200000`. A fallback must keep the same role, and its harness must support
that role. Cuesheet refuses unsafe reseating instead of silently changing what
the step is allowed to do.

The parser currently implements `[desk]`, `[[station]]`, `[gate.*]`,
`[cuesheet.*]`, `[limits]`, and `[commons].approval`. The Commons MCP endpoint,
its Claude Code/Codex connector registration, and its Git remote are global
rather than controlled by this table. It preserves several
planned top-level tables while warning that they are not active: `[caller]`,
`[oncall]`, `[[trigger]]`, and `[remote]`. Do not treat a successfully parsed
deferred table as a working feature. Commons `store`, `sync`, `project_to`, and
`mcp` settings from older examples are also preserved but do not override the
built-in paths, repository remote, or automatic connector behavior.


## Roles and leashes

Roles are policy inputs, not just prompt labels, but enforcement is layered and
varies by harness.

| Role | Intended work | Current write posture |
|---|---|---|
| `engineer` | Change code inside its leash | Harness sandbox and leash determine reach. |
| `reviewer` | Read a diff and return a verdict | Codex runs read-only; Claude Code has no role-based sandbox of its own. |
| `worker` | Classification, summaries, commit messages, deduplication | The daemon refuses writes. |
| `caller` | Future plan proposal and phone interaction | Workflow not built; Codex would run read-only, while Claude Code declares no sandbox. |

A relative `workspace` is resolved against the registered project root,
whichever of the two config locations the file is in, and never against the
daemon's working directory; absolute and `~` paths are used as written. A
leash resolves a target against the Station workspace, rejects escapes to a
parent or another Windows drive, resolves symlinks where possible, applies deny
globs first, and then requires an allow glob. A non-glob directory rule such as
`src/config` includes that directory and its descendants. Windows matching is
case-insensitive and normalizes separators for glob evaluation.

There is an important boundary: the in-process workspace facade enforces every
read and write made through it. A harness that launches an external agent CLI
cannot force that subprocess's internal file tools through the facade. For
those harnesses, Cuesheet observes file events and also uses whatever sandbox
the vendor CLI provides. Codex supplies a read-only sandbox for reviewer and
caller roles; Claude Code does not supply an equivalent role sandbox. Configure
leashes defensively and do not describe them as OS-level isolation.

## Harnesses

The `Harness` interface is the main extension seam. A harness provides:

- `id`, `vendor`, and the roles it accepts;
- `probe()` for installation/authentication status;
- `usage()` for plan windows, where an empty answer is valid;
- `contextFiles` for Commons projections;
- `writeConnectors()`, currently allowed to be a no-op;
- `run()` for streamed work and a structured result; and
- optional `confinement(role)` describing the runtime's own sandbox.

For a runnable example, registration instructions, fixture requirements and a
first-PR checklist, see [Writing a harness](harnesses.md). That guide follows the
current interface and distinguishes declared confinement from actual enforcement.

`vendor` affects behavior: a Gate's `distinct_vendors` check counts the vendors
of Stations that actually acted. It is not display-only metadata.

## Usage, routing, and the ledger

`GET /api/usage` is global because a vendor plan window is shared across
projects. Each usage window explicitly says whether it is measured,
not-blocked, unmetered, or unknown. Cuesheet does not turn missing data into a
confident zero.

Current reporting is necessarily uneven:

- Claude Code's headless runs report a status ("not blocked") and a reset
  time, never a percentage. Its five-hour, seven-day and spend percentages
  reach Cuesheet only if you set up the status-line relay, `cuesheet
  statusline` (see the README's "Show Claude Code plan usage"). Claude Code
  pipes its documented `rate_limits` object to that command, and the relay
  keeps only those percentages and reset times in
  `~/.cuesheet/usage/claude-code.json`. The harness reports the five-hour
  and seven-day windows as measured, and drops each one once its reset time
  passes. The spend window is printed but not reported, because it can run
  past 100% and should not trigger `block_at`. A relayed percentage outranks
  a status overheard in a later run, since usage inside a window only grows.
  Every Claude Code reading is historical and carries when it was seen.
  Turning the relay on also lets `block_at` and fallback routing act on
  Claude Code for the first time.
- Codex's plan windows are read from `codex app-server`
  (`account/rateLimits/read`), against a captured response, as measured
  fractions. If the CLI is missing or does not answer in time, the window is
  unknown.
- Ollama is local and reports an unmetered window.

Only a measured fraction can trigger `warn_at`, `block_at`, or fallback
routing. Unknown, not-blocked, and unmetered states never block a run. Routing
is resolved before the pre-run limit check and again before each step because a
long cuesheet may cross a cap while running.

The ledger is per project because spend belongs to the work that caused it. It
aggregates by day, vendor, and Station and retains cache-read/cache-write
breakdowns when the harness reports them. Older records that predate
per-Station accounting remain visible as unsplit spend.

### What your context already costs

Every Station loads its harness's context files before it reads a prompt, on
every run. `GET /api/projects/:id/context`, the **Context** section of the
project view, and `cuesheet context` show what that comes to:

- each file a harness declares (`CLAUDE.md` and `~/.claude/CLAUDE.md` for
  Claude Code, `AGENTS.md` and `~/.codex/AGENTS.md` for Codex), its size, how
  much of it is Cuesheet's generated block, and which Stations load it;
- for a harness with no context file (Ollama), the Commons facts the daemon
  puts in its brief instead;
- the total per run across the project's Stations; and
- the same context over the runs already in the ledger, at today's size.

Every figure is an **estimate**. Tokens are about four bytes each, because an
exact count needs a vendor's API key, which Cuesheet never holds. Dollars use
the price this project has actually paid per input token for each vendor
(`usd / tokensIn` from the ledger). That rate is weighted by the cache mix,
which suits context that a warm cache mostly serves. It also overstates the
price, because a run's dollars pay for output tokens too. A Station whose
vendor has not reported a price on this project is named and left out of the
dollar total. It is not counted as free. A Station on a harness this build
does not know is reported as unknown.

The audit reads the files Cuesheet projects into: project-scoped files under
the project root and user-scoped files under the home directory. A vendor CLI
may also read files nobody declared, such as ancestor directories or local
overrides, and those are not counted.

## Gates

A Gate evaluates all verdicts recorded so far, the Stations that acted, and the
current workspace diff.

- `require = "N-of-M"` requires at least `N` passing verdicts. An abstention,
  unreadable review, or crashed reviewer is not a pass.
- `blocking` lists finding categories that hold the run even if the numerical
  approval tally passes.
- `distinct_vendors` counts the author and reviewers that actually acted, not
  only verdict authors. This makes `1-of-1` with two distinct vendors useful:
  one vendor authored the change and another reviewed it.
- `skip_if_diff_under` counts inserted plus deleted lines outside
  `never_review` paths and skips the Gate when that is under the threshold.
- `always_review` and `never_review` are globs over workspace-relative paths,
  matched by the same matcher as Station leashes (case-insensitive on Windows
  only). A diff made only of `never_review` files skips the Gate; any changed
  file matching `always_review` means the Gate is never skipped, whatever its
  size. `always_review` wins when both match.
- A skip is decided before the reviewer feeding the Gate runs, so a skipped
  Gate costs nothing.

### The brief budget

`[limits] max_brief_bytes` caps every assembled brief in UTF-8 bytes. A
reviewer's diff is fitted to it in whole files: `never_review` files are left
out first, then the largest files until the rest fits, and the reviewer is told
by name what it did not see. The Gate's record lists those files under
`elided`. A brief that still cannot fit — a prompt or Commons context over the
ceiling on its own — is refused before the harness is called, and a prompt over
it is refused at `POST /runs` with `413` before anything is queued.

Token figures shown alongside (`estimatedTokens`, "about N tokens") are local
estimates at roughly four bytes per token. Exact counts need a vendor endpoint
and its key, which Cuesheet does not hold.

A failed Gate ends the current run as `held`; a hold is terminal. Continuing
after a hold means starting a new run, preserving the original decision in
history.

## Hooks

A `{ hook = "name" }` cue runs `[hook.name]`'s command at that point in the
cuesheet — after an engineer to format its work, before a review so the
reviewer reads formatted code, at the end to run tests. The daemon runs it, so
it runs the same way after a Station on any harness, including local models
with no hook system of their own.

- `command` is an argument list, run without a shell; on Windows `npx` and
  other `.cmd` shims resolve as they do for harness CLIs. For pipes or
  redirection, write `["sh", "-c", "..."]` (or the platform's shell) yourself.
- It runs in the run's workspace. It is your command from your config, so it is
  **not** constrained by any Station's leash.
- Standard input is one JSON object: `runId`, `hook`, `after` (the Station it
  followed), `status`, and `diff` — the run's own change so far as a patch, or
  `null` outside a git repository. `CUESHEET_RUN_ID`, `CUESHEET_HOOK` and
  `CUESHEET_AFTER` are set in its environment.
- Its output streams into the run as text from `hook:<name>`.
- A non-zero exit, a timeout (`timeout_seconds`, default 300) or a command that
  cannot start fails the run, naming the exit code and the last lines of
  stderr. `on_failure = "continue"` records the failure and carries on.
- A cue naming a hook that is not configured stops the run there; the loader
  warns about it first.
- Each hook's outcome is on the run's `result.hooks` for a run that finishes.
  A run that a hook failed carries the reason in `error` instead.
- What a hook writes is part of the run: it appears in the run's diff and is
  undone by a rewind.

## Rewind

`cuesheet rewind RUN_ID` (or `POST .../runs/:runId/rewind`) undoes what one run
changed in its workspace.

It does not reverse the run's `diff.patch`. That patch is the workspace's whole
uncommitted state when the run ended — your own edits and earlier runs' work
included — and reversing it would undo all of them. Instead, each run in a git
repository snapshots the workspace before its first Station and after its
last, through a temporary index that never touches yours, and records the
difference as `rewind.patch`. Rewind reverses exactly that.

- **All or nothing.** If any file the run touched has changed since, nothing is
  written, and the refusal names those files. A rewind that already happened
  is reported as such rather than as a conflict.
- **Refused while a run is active** in the same project, and for a run that has
  not finished.
- **Not available** for runs recorded before this feature, runs outside a git
  repository, and runs whose Stations cannot write. The run's
  `hasRewind` field says which runs can be rewound.
- Files are restored as git checks them out, so line endings follow your git
  settings (with `core.autocrlf=true`, text comes back CRLF). Files matched by
  `.gitignore` are not captured and are not rewound. Edits you make *while* a
  run is going are attributed to that run.
- The rewind itself is not added to the run's record.

Run history stores this in SQLite schema version 2. An older Cuesheet build
refuses to open a database this build has upgraded, rather than write to it.

## The Commons

The implemented Commons is one local repository at `~/.cuesheet/commons`. Each
fact is a Markdown file with TOML frontmatter containing its title, tags,
project IDs, and provenance (Station, run, and timestamp when available).
Writes and removals are committed to the Commons Git repository. If Git is not
available, the fact remains a file and the API reports why history could not be
recorded.

Agent-written captures do not enter that repository immediately. By default
they are JSON drafts under `~/.cuesheet/commons-inbox`, outside the Git working
tree and outside every projection. The Desk's **inbox** view shows provenance
and lets a person edit the proposed fact id, title, body, tags, and project
scope before approving it, or discard it. Approval writes and commits the fact,
regenerates projections, and removes the draft only after those operations
succeed. A failed approval remains pending and can be retried.

`approval = "inbox"` is the default even when `[commons]` is absent. A project
may explicitly opt into `approval = "auto"`; captures from that project then
go directly through the committed fact and projection path. Auto approval is
never inferred from an omitted setting.

Facts with project IDs are projected into that project's context files. Facts
with no project IDs are user-scoped. Built-in projections are:

| Harness | Project context | User context |
|---|---|---|
| Claude Code | `<project>/CLAUDE.md` | `~/.claude/CLAUDE.md` |
| Codex | `<project>/AGENTS.md` | `~/.codex/AGENTS.md` |
| Ollama | none | none |

Cuesheet replaces only the content between
`<!-- cuesheet:begin -->` and `<!-- cuesheet:end -->`; text outside those
markers remains untouched. Facts are ordered deterministically, and an
unchanged projection is not rewritten. This byte stability protects both clean
Git diffs and prompt caching. With no facts and no repo map to project, a
context file without a Cuesheet block is left byte-identical rather than given
an empty one; a file that already has a block keeps it, emptied, once its last
fact is removed.

### The repo map

With `[repo_map] mode = "projection"`, the project's generated block also
carries a repo map: every TypeScript, JavaScript and Python file the workspace
holds (`git ls-files`, so `.gitignore` applies), grouped by directory, with what
each file exports — or, for Python, its public top-level definitions. It goes
after the facts, has no line numbers or timestamps, and is ordered by code
unit, so it changes only when the repository's shape does. It is rebuilt when a
run starts rather than when it is queued, re-parsing only files whose size or
modification time changed. Over `max_bytes` (default `24000`), whole
directories are dropped from the end and counted.

The default is `off` because the map is written into context files that are
usually tracked: each change to the repository's shape becomes a changed file
in the next run's diff, and therefore in what a Gate's reviewer reads. Add
`CLAUDE.md` and `AGENTS.md` to a Gate's `never_review` if that churn should not
be reviewed. `GET /projects/:id/repo-map` returns the map, its size and an
estimated token cost whatever the mode, so the cost can be seen before turning
it on.

[Two paired real-Claude fixture tasks](experiments/repo-map-2026-10-05/README.md)
each reached their first edit with two tool calls mapped versus three unmapped.
That small-repository measurement establishes a discovery-call saving, without
claiming a dollar saving or a result across other repositories and vendors.

Parsing uses `web-tree-sitter` (WebAssembly) and grammar `.wasm` files vendored
in `packages/daemon/grammars`; there is no native module. A map that cannot be
built is left out and the reason is reported by that route, without failing a
run.

Implemented today:

- create, read, list, delete, and history routes;
- provenance in fact files and commit messages;
- project/user scoping;
- byte-stable `CLAUDE.md` and `AGENTS.md` projection;
- a persistent approval inbox with edit, approve, discard, and explicit
  per-project auto approval;
- MCP `memory_search` / `memory_write`; and
- pull/push sync through a Git `origin` the operator controls.

Configure sync in the Desk's **Memory inbox** or with
`PUT /api/commons/sync`. Pull uses Git's normal merge machinery. A textual conflict
is left in the Commons working tree, returned as a list of paths, and shown in
the Desk; Cuesheet never chooses one side. Edit those files, then use **continue
after resolution** (or `POST /api/commons/sync/continue`) to record the merge.
Successful pulls and resolutions regenerate projections. HTTPS credentials in
a remote URL are redacted from API responses.

Writing to a context file that has incomplete or duplicated Cuesheet markers is
refused rather than risking damage to hand-written content.

### Context cost audit

From a built checkout, `npx cuesheet context --runs 10`
reads the detailed report; `--project ID` selects a project explicitly. Without
`--runs`, `cuesheet context` prints the priced summary described in
[What your context already costs](#what-your-context-already-costs). The detailed
report resolves files at each Station's workspace; the priced summary reads the
projector's targets at the project root and includes inline Commons. Their totals
can differ when workspaces differ or a harness loads Commons in its brief. Refresh after
editing or regenerating context to see the new cost. The report never starts a
Station, regenerates a projection, or sends file contents to a model.

Each file's current UTF-8 size is estimated at four bytes per token. The Cuesheet
projection block is shown as a subtotal within the file, not added to it. Per-Station
figures include only that harness's declared project/workspace and user context
files. Per-cuesheet figures count each Station cue, including repeats, and ignore
Gate and hook cues. The audit models the default manual workflow using the first configured Station. The total
for every Station once is labelled separately. `runs` multiplies the current
estimate, rather than reconstructing earlier files from history.

Missing files cost zero; unreadable files and unregistered harnesses make totals
partial/unknown. A harness declaring no context files has a known zero for this
audit. Context outside the declared files (ancestor/nested instructions, vendor
system prompts, inline Commons, task briefs, diffs and tool results) is excluded.
Skipped reviews, early stops and cap fallback routing can change actual loads.
These are estimated input tokens, not a dollar bill: caching, model prices and
subscription windows affect what they cost. Named workflow submissions also return a prompt estimate.

## HTTP and WebSocket API

The standalone daemon listens on `127.0.0.1:7373` by default. Routes are
available both at the root and under `/api`; the tables use `/api`, which is
the browser Desk's normal surface through the Vite proxy.

### Global routes

| Method | Route | Purpose |
|---|---|---|
| `GET` | `/api/health` | Process health and daemon version. |
| `GET` | `/api/usage` | Cached usage from every registered harness. |
| `GET` | `/api/updates` | Last release-check result, from memory. `phase` is `available` when a published release is newer than this checkout. |
| `POST` | `/api/updates/check` | Start a release check (`202`), then poll `GET /updates`; `409` when no updater is configured. |
| `POST` | `/api/updates/install` | `{ "confirm": true }` restarts into a downloaded signed installer; `409` unless one is `ready`. |
| `GET` | `/api/hardware` | Local CPU, RAM and NVIDIA GPU telemetry. |
| `GET`/`POST` | `/api/providers/:provider/connect` | Read or start browser sign-in for `claude-code` or `codex`. |
| `GET` | `/api/ollama/library` | Installed Ollama tags and any transfer in progress. |
| `GET` | `/api/ollama/recommendations` | llmfit model recommendations for this machine. |
| `POST`/`DELETE` | `/api/ollama/models` | `{ "name": "tag" }` installs or removes an Ollama model. |
| `GET`/`PUT` | `/api/ollama/gpu-policy` | This device's GPU offload profile. |
| `GET` | `/api/ollama/placement?model=TAG` | GPU layers one installed model would get under the current profile. |
| `GET` | `/api/migrations` | What earlier boots migrated on disk, oldest first. |
| `GET` | `/api/commons` | List Commons facts. |
| `POST` | `/api/commons` | Write a fact and regenerate projections. |
| `GET` | `/api/commons/inbox` | List pending agent-captured memories. |
| `POST` | `/api/commons/inbox/:id/approve` | Approve a pending memory, applying optional edits first. |
| `DELETE` | `/api/commons/inbox/:id` | Discard a pending memory without touching projections. |
| `GET` | `/api/commons/:id` | Read one fact. |
| `DELETE` | `/api/commons/:id` | Remove one fact and regenerate projections. |
| `GET` | `/api/commons/history?limit=50` | Read abbreviated Commons Git history. |
| `GET` | `/api/commons/sync` | Read local remote, branch, merge, and conflict status without network access. |
| `PUT` | `/api/commons/sync` | Add or replace `origin` with `{ "remote": "..." }`. |
| `POST` | `/api/commons/sync/pull` | Fetch and merge, regenerating projections after a clean result. |
| `POST` | `/api/commons/sync/push` | Push the current Commons branch. |
| `POST` | `/api/commons/sync/continue` | Commit a human-resolved merge and regenerate projections. |
| `POST` | `/api/standbys/:id` | Answer a standby with `{ "answer": "go" }` or `{ "answer": "no" }`. |

### Project routes

| Method | Route | Purpose |
|---|---|---|
| `GET` | `/api/projects` | List registered projects. |
| `POST` | `/api/projects` | Open/register a root with `{ "root": "...", "name": "..." }`. |
| `GET` | `/api/projects/:id` | Read one registry entry. |
| `DELETE` | `/api/projects/:id` | Forget the entry; never delete the project or run records. |
| `GET` | `/api/projects/:id/stations` | List configured Stations with probe and confinement information. |
| `POST` | `/api/projects/:id/stations` | Add a Station and reload project configuration. |
| `POST` | `/api/projects/:id/commons/captures` | Capture a run memory under the project's inbox/auto policy. |
| `GET` | `/api/projects/:id/runs?limit=50` | List newest runs. |
| `POST` | `/api/projects/:id/runs` | Queue `{ "prompt": "...", "cuesheet": "optional-name" }`. |
| `GET` | `/api/projects/:id/runs/:runId` | Read run metadata and events, excluding the patch body. |
| `GET` | `/api/projects/:id/runs/:runId/diff` | Read the unified diff as plain text. |
| `POST` | `/api/projects/:id/runs/:runId/stop` | Stop a queued, active, or waiting run. |
| `POST` | `/api/projects/:id/runs/:runId/rewind` | Reverse a finished run's own change; `{ "dryRun": true }` only checks. See [Rewind](#rewind). |
| `GET` | `/api/projects/:id/context-audit?runs=10` | Read current declared context costs; `runs` defaults to 1 and must be 1–1,000,000. |
| `GET` | `/api/projects/:id/repo-map` | Preview the project's repo map, its size and estimated token cost. |
| `GET` | `/api/projects/:id/ledger?since=...&until=...` | Read project spend aggregates. |
| `GET` | `/api/projects/:id/context` | Estimate what always-loaded context costs per run, per file and Station. See [What your context already costs](#what-your-context-already-costs). |
| `WS` | `/api/projects/:id/ws` | Replay buffered project events, then stream live events. |
| `GET` | `/api/projects/:id/git/status` | Branch, upstream, ahead/behind, changed files, origin and last fetch time. |
| `GET` | `/api/projects/:id/git/log?skip=0&limit=60` | Commit history of `HEAD`. |
| `GET` | `/api/projects/:id/git/branches` | Local and remote branches, newest first. |
| `GET` | `/api/projects/:id/git/diff?path=...` | Diff of one changed file against `HEAD`; untracked files included. |
| `GET` | `/api/projects/:id/git/commits/:sha` | One commit's message, stat and patch. |
| `GET` | `/api/projects/:id/git/pulls` | Pull requests via the GitHub CLI; `{ "available": false, "reason": ... }` without `gh`. |
| `POST` | `/api/projects/:id/git/fetch` | `git fetch --all --prune`. |
| `POST` | `/api/projects/:id/git/pull` | Fast-forward-only pull; a diverged branch is refused, never merged. |
| `POST` | `/api/projects/:id/git/push` | Push, or publish with `--set-upstream origin` the first time. Never forced. |
| `POST` | `/api/projects/:id/git/switch` | `{ "branch": "..." }` switches (tracking a remote branch locally); add `"create": true` for a new one. |
| `POST` | `/api/projects/:id/git/commit` | `{ "summary", "description", "paths": [...] }` commits exactly those changed files. |
| `POST` | `/api/projects/:id/git/message` | `{ "paths": [...] }` drafts a summary and description with a local Ollama model. |
| `POST` | `/api/projects/:id/uploads?name=...` | Body is one file's raw bytes (`application/octet-stream`, 25 MB max). Answers `201 { id, name, size, type }`; the path is never returned. |
| `POST` | `/api/projects/:id/chat-turns` | `{ "prompt", "parent"?, "attachments"?: [id, ...] }`. At most 8 ids from `uploads`; the daemon resolves them to files under `.cuesheet/uploads/` and lists their paths in each agent's brief. A turn may be attachments only. |
| `GET` | `/api/projects/:id/chats` | The project's chat threads. |
| `GET` | `/api/projects/:id/chats/:chatId/turns` | One thread's turns. |
| `GET` | `/api/projects/:id/chat-models` | Ready Stations, including the `id` accepted by the chat-turn `model` field. |
| `GET`/`PUT` | `/api/projects/:id/chat-memory` | Read `CUESHEET.md` (with `imported` agent context while it is blank), or save `{ "text", "revision" }`; a stale `revision` is refused with `409`, and more than 32 KiB with `413`. |
| `GET` | `/api/projects/:id/terminals` | List the project's terminal sessions. |
| `POST` | `/api/projects/:id/terminals` | Open a session in the project root (`201`). |
| `POST` | `/api/projects/:id/terminals/:tid/input` | `{ "command": "..." }` runs one command line. Not a PTY: stdin is closed. |
| `POST` | `/api/projects/:id/terminals/:tid/stop` | Stop the running command. |
| `DELETE` | `/api/projects/:id/terminals/:tid` | Close the session. |
| `WS` | `/api/projects/:id/terminals/:tid/ws` | Stream a session's output. |

To run one lead without a model router, helpers, or a separate summarizer, send `"team": false`. The optional `"model"` is the exact Station ID from `chat-models`. A pin preserves that Station’s configured model or CLI default. Omitting `team` permits helpers even with a pinned lead. An unavailable, capped, or incompatible pin returns HTTP 409 before enqueue. Omitting both fields keeps automatic routing.

`POST /api/projects/:id/chat-turns` also accepts `"access": "full"`. That one
turn's lead runs outside the CLI sandbox: Claude Code with
`--permission-mode bypassPermissions` and Codex with `--sandbox
danger-full-access`. Helpers stay read-only. The turn records `access: "full"`,
and the Desk's toggle switches itself off after each send. No config key,
role or default reaches these modes.

Project memory is `CUESHEET.md`. Until it exists, every turn reads the
project's own agent context (`AGENTS.md`, `CLAUDE.md`, `.claude/CLAUDE.md`,
`GEMINI.md`, `.github/copilot-instructions.md`, `.cursorrules`), or the README
if there is none, and `GET /chat-memory` returns it as `imported`. Nothing is
written to the repository for that. A project with no agent context asks its
first cloud lead to end with a `## Project notes` section, which becomes
`CUESHEET.md` only if that file does not exist.

Git writes only touch paths `git status` reported, run one at a time per
repository, and use `--literal-pathspecs`. There is no force push, reset,
rebase or branch delete. The commit-message model is a pulled coder model if
there is one, otherwise the largest model under 10 GB; its draft is a suggestion
the UI labels for review.

Example:

```bash
curl http://127.0.0.1:7373/api/projects

curl -X POST http://127.0.0.1:7373/api/projects/PROJECT_ID/runs \
  -H "content-type: application/json" \
  -d '{"prompt":"add a focused regression test","cuesheet":"ship"}'
```

The terminal client uses these same routes. From a built source checkout, use
`npx cuesheet project add /path/to/project` to register a project and
`npx cuesheet run --project PROJECT_ID "prompt"` to start an auto-routed chat.
Add `--solo` for one agent or `--model ID` to pin the lead. The two flags can be combined. A named
cuesheet is queued through `POST /api/projects/:id/runs`, as in the example
above. `run` prints the run id; `runs`, `show`, `stop` and `rewind` inspect or
control it. `models` lists ready chat models, `stations` lists configured
Stations and cuesheets, `context` prints the context audit, `updates` runs a
release check, and `answer STANDBY_ID go|no` answers a waiting Gate. Running
inside a registered project makes `--project` optional. `statusline` is the
exception: it reads Claude Code's status-line JSON on stdin and needs no daemon.

## Development

See [CONTRIBUTING.md](../CONTRIBUTING.md) for the contributor workflow and
[CHANGELOG.md](../CHANGELOG.md) for user-visible changes.

Install dependencies once, then use the root scripts:

```bash
npm install
npm run build
npm run typecheck
npm run lint
npm run format:check
npm test
```

CI runs the last five commands in that order on macOS and Windows. A green
build is not a substitute for typechecking: the desktop package is bundled by
esbuild, which strips types.

Useful focused commands:

```bash
npx vitest run packages/daemon/src/server.test.ts
npx vitest run packages/daemon -t "keeps a run started in one out of the other's list"
npx vitest
```

Live harness tests require authenticated vendor CLIs and are opt-in:

```bash
CUESHEET_E2E=1 npm test
```

Captured fixtures under `packages/harness/src/fixtures` are the standing CI
verification for real stream shapes. Tests that call `startDaemon` must pass an
isolated environment and should use `port: 0` so parallel workers neither write
the developer's real registry nor contend for port 7373.

Package dependency direction is strict:

```text
core <- harness <- daemon <- ui / cli / desktop
```

The daemon owns product behavior. A feature available only inside Electron is
an architectural bug; clients should use the daemon API.

### Local data layout

The default state root is `~/.cuesheet` (also under the user's home directory
on Windows):

```text
~/.cuesheet/
├── daemon.json
├── migrations.jsonl
├── projects.json
├── commons/
├── commons-inbox/
├── usage/
│   └── claude-code.json   (only with the status-line relay)
└── projects/
    └── <project-id>/
        ├── cuesheet.toml
        └── runs/
            ├── runs.db
            └── <run-id>/          (only from a store written before v0.5)
                ├── run.json
                ├── events.jsonl
                └── diff.patch
```

A repository-local `cuesheet.toml` overrides the private per-project copy. On
restart, runs left non-terminal by a crash are reconciled to `interrupted`.

Each project's runs live in its own store. Two backends are supported and both
are held to the same contract:

| `CUESHEET_RUN_STORE` | Store | Notes |
|---|---|---|
| unset or `sqlite` | `runs/runs.db` | The default. Uses `node:sqlite`, which is built into Node 22.13+ — no native module is installed or compiled. |
| `files` | `runs/<run-id>/` | One directory per run, readable with `cat`. Listing and crash reconciliation walk the directory tree, which is slower as a project's history grows. |

The first time a project opens with the SQLite store, any run directories
already present are imported into `runs.db` and **left on disk** as a backup.
Those directories are not a mirror: subsequent SQLite runs live only in the
database. Selecting `files` over an existing `runs.db` returns a project-scoped
409 and leaves history untouched. Use the SQLite backend to reopen that
project; automatic SQLite-to-files conversion is not supported. Run records
under the file store are written atomically and its event logs are append-only;
under SQLite a run's final state and its diff are committed in one transaction.
On a runtime without `node:sqlite`, new and file-only projects use files;
a project with existing SQLite history refuses with an upgrade instruction.

### Upgrades

Every released build's state opens on the current source with nothing lost.
This is tested rather than promised: CI boots the daemon over a profile
captured from each published release (`packages/daemon/src/fixtures/profiles`,
written by `scripts/capture-profile.mjs`) and compares every project, Station,
run, event, diff and Commons fact with what that release itself reported.

Each piece of state carries its own version, and a build that finds a newer
one refuses to write to it:

| State | Version | Newer than this build |
|---|---|---|
| `projects.json` | `version` field | The daemon cannot read the project list and does not start |
| `runs.db` | SQLite `user_version` | The daemon starts; that project's routes answer `409` with the reason |
| `cuesheet.toml` | optional `version` key | The daemon starts; that project's routes answer `409` with the reason |

Other projects keep working when one of them holds a newer build's files. In
every case the files are left untouched. Downgrading is not supported: install
the newer build again.

Every migration that changes something appends one JSON line to
`~/.cuesheet/migrations.jsonl`, and `GET /api/migrations` serves the same
list: which build did what, when, and to which project. The log is only a
record. Each migration decides whether to run by checking the state itself,
so deleting the log changes nothing.

## Security and privacy

Report vulnerabilities using the private route in [SECURITY.md](../SECURITY.md).

Current, verifiable properties:

- The daemon binds to IPv4 loopback by default.
- The Desk API accepts loopback connections only.
- Cuesheet shells out to CLIs authenticated by the user; it does not proxy or
  store their model API credentials.
- Project registry, run records, and Commons facts are local files.
- The Commons MCP server shares the daemon's loopback-only HTTP listener.
- Commons sync talks directly to the operator's configured Git remote. Cuesheet
  has no hosted relay, account, or telemetry path, and Git owns authentication.
- File-backed IDs are validated before they are used as path segments.
- In-process workspace access resolves containment and symlinks before applying
  leash rules.
- Codex receives role-derived sandbox flags; Claude Code does not provide an
  equivalent role sandbox through this integration.

Important limits:

- The daemon API has no authentication layer. Keep it on loopback and do not
  expose port 7373 to an untrusted network.
- Secret redaction before prompts or diffs leave the machine is planned, not
  present. Vendor CLIs receive the material required for the run under their
  own account and product terms.
- A leash is not a container. External agent CLIs have their own file and
  command tools; enforcement is only as strong as the daemon checks plus the
  sandbox the chosen CLI actually provides.
- Cuesheet has not undergone a security audit.

Treat configured agent CLIs as code-execution tools, keep deny rules around
secrets and infrastructure, review Gate findings, and inspect the durable run
record when something unexpected happens.

## Troubleshooting and FAQ

### The app says no harness is installed

Run the vendor CLI's version command in the same environment that launches
Cuesheet, then authenticate with that CLI. PATH differences are common when an
application is launched from Finder or Explorer instead of a terminal. Claude
Code has no cheap authentication-status command, so its probe confirms the
binary and a run reports an authentication failure if the session is invalid.

### Ollama is installed but unavailable

Start the Ollama service and verify it answers at `127.0.0.1:11434`, or set
`OLLAMA_HOST`. Pull at least one model. The integration intentionally uses
IPv4 loopback because `localhost` can resolve to IPv6 first on Windows while
Ollama is listening only on IPv4.

### A Station cannot write anything

Check all three layers:

1. A `worker` role always has writes refused by the daemon.
2. An empty or absent `paths` list defaults to deny.
3. A matching `deny` glob wins over any allow glob.

For Codex, reviewer and caller roles also receive the CLI's read-only sandbox.

### Cuesheet says my state was written by a newer version

A newer build has written to that file: `projects.json`, a project's `runs.db`,
or a `cuesheet.toml` with a higher `version`. Cuesheet refuses rather than
risk damaging it, and it has changed nothing. Install the newer build again.
Editing the version number down does not make the older build understand the
newer format.

### I switched projects and the run disappeared

It did not stop. Runs belong to projects, and the WebSocket is project-scoped.
Switch back to the original project to see its record and stream.

### The usage strip does not show a percentage

That is usually the honest result, not a probe failure. Local Ollama is
unmetered, and Codex shows unknown when `codex app-server` is missing or does
not answer in time. Claude Code shows a percentage only once the status-line
relay is set up and an interactive Claude Code session on a Pro, Max or Ultra
plan has received its first response. Without the relay it shows the status
overheard in the last run. Only a real measured fraction is drawn and allowed
to block work.

### A Gate held even though one reviewer passed

Inspect all three independent conditions: the `N-of-M` approval count,
blocking finding categories, and distinct vendors among all participants. Any
one can hold the run. An abstention never counts as approval.

### A Commons write succeeded but was not committed

The write response includes `committed` and, when false, a reason. Install Git
and make sure it is executable from Cuesheet's PATH. The store writes facts
even when Git history is unavailable.

### Why did an agent memory not appear in `CLAUDE.md`?

Open the Desk's **inbox** view. Agent captures wait there by default and do not
enter any context file until approved. You can edit the proposed fact before
approving it or discard it. A project only skips this review when its config
explicitly contains `[commons] approval = "auto"`.

### Why are my hand-written `CLAUDE.md` or `AGENTS.md` sections still there?

That is intentional. Cuesheet owns only its marked block. If marker pairs are
damaged or duplicated, fix them manually before the next projection can run.

### Commons sync stopped on a conflict

This is deliberate. Open the paths listed in the Desk under **Cross-machine
sync**, keep the correct parts of both sides, remove Git's conflict markers,
and click **continue after resolution**. Normal Commons writes will not create
new history while a merge remains unresolved.

### Can Cuesheet run fully offline?

Yes with Ollama, but the shipped Ollama harness is worker-only. Hosted CLI
harnesses communicate with their vendors as they normally do. A multi-vendor
Gate therefore requires the relevant external CLIs and connectivity.

### Can I use the documented CLI commands?

Yes, from a built source checkout while `cuesheetd` is running. The workspace
package exposes `npx cuesheet`; it talks to the daemon over HTTP and discovers
its port from `~/.cuesheet/daemon.json`. The released alpha installers predate
this CLI. A named cuesheet must already be configured in the selected project.

### What is next?

[PLAN-STEP.MD](../PLAN-STEP.MD) is the status of record. It distinguishes
completed beta-track work from the beta release bar and from later features;
this reference deliberately does not duplicate that moving sequence.
