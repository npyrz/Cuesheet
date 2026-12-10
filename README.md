<div align="center">

# Cuesheet

**The control room for every AI that writes your code.**

Cuesheet puts Claude Code, Codex, Ollama, and future coding agents behind one local control plane: shared projects, roles, permissions, review gates, usage limits, durable run records, and project memory.

[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Development](https://img.shields.io/badge/development-beta--track-blue.svg)](#project-status)
[![Platform](https://img.shields.io/badge/macOS%20%C2%B7%20Windows-desktop-black.svg)](#quick-start)

</div>

## Project status

> **Development is on the beta track. The latest named milestone is still [`v0.1.0-alpha`](https://github.com/npyrz/Cuesheet/releases/tag/v0.1.0-alpha).**

The current source is building toward `v0.5.0-beta`; it is not a beta release yet. The [2026-10-06 readiness audit](PLAN-STEP.MD#release-readiness-audit--2026-10-06) records incomplete published-release profile coverage and dependency triage before a named beta candidate; its relative-workspace defect is fixed in source ([Step 64](PLAN-STEP.MD#step-64--workspace-semantics-and-clean-first-boot)). The published installers are unsigned alpha and development builds, while the source tree includes the newer multi-project, limits, routing, ledger, and Commons work described below.

| Area | Current source |
|---|---|
| Daemon and Desk | Working: HTTP/WebSocket daemon, Electron app, React UI, queues, live streams, durable run records in a per-project SQLite store |
| Chat workspace | Durable project threads with Solo, Auto team, or Review required mode, optional lead-model selection, image and file attachments, a live routing card that shows the coordinator's roster and then its recorded decision (lead, helpers, each model and effort, and why), per-agent output windows you can minimize, maximize or close, and per-message opt-in full access. Projects new to Cuesheet start from their own `AGENTS.md`/`CLAUDE.md`. Routing remembers each coordinator's speed for 15 minutes and tries a proven-slow one last; if no router answers, the built-in keyword router picks instead of failing the turn. UI work (components, styling, screens, `.tsx`/`.css` files) is led by Claude Code on Opus in both routers unless a lead is explicitly selected, a model is pinned in `cuesheet.toml` or no Claude Code seat can lead, and the routing card says which. A request to build or restyle UI counts as an edit even if the router calls it an answer. The routing tests pass on macOS. A live UI-edit turn remains to be verified. Run live on Windows on 2026-12-01: Claude Code led inspect, edit, stop and attachment turns (Haiku/low, Sonnet/medium and Opus, so Claude's effort flag was exercised); Ollama and Codex routed, and Ollama answered a text-only turn. On 2026-12-05 the packaged Apple Silicon Desk completed a local Ollama text turn with `qwen3:8b`. Codex (`gpt-6-astra`, low effort) and Claude Code (`sonnet`, low effort) each led Solo inspection and edit turns. Stopping either provider after its first write preserved the partial patch. [Packaged Mac verification](PLAN-STEP.MD#packaged-mac-provider-verification--2026-12-05) |
| Terminal and browser | A project terminal drawer (⌘J on Mac, Ctrl+J on Windows) runs commands in the project folder through the daemon, with tabs, history, stop, and `cd` that sticks. It is a command runner, not a PTY: stdin is closed, so password prompts and full-screen programs do not work. A browser panel (⇧⌘B on Mac, Ctrl+Shift+B on Windows) is a real embedded browser in the desktop app (an Electron `<webview>` in its own sandboxed, persistent partition, so Google, GitHub and sign-ins work); in a plain browser tab it falls back to a sandboxed frame that framing-hostile sites refuse. Local dev servers the terminal prints become one-click links. Exercised in the Vite-served Desk on Windows and the packaged Apple Silicon app on macOS, including shell output and a local preview |
| Source control | A git view beside chat: changes with per-file diffs, history, branches, fetch/pull/push, publishing, GitHub pull requests through `gh`, and commit messages drafted by a local Ollama model. No force push or reset |
| Local hardware | Windows CPU/RAM and NVIDIA GPU telemetry, device offload profiles, and llmfit model recommendations |
| Harnesses | Claude Code and Codex run real work; Ollama is supported for the `worker` role, with a fixed context window, thinking off, and a no-false-claims system prompt |
| Safety and review | Roles, path leashes, two-vendor Gates, Holds, and stop/recovery behavior work |
| Projects | One daemon serves multiple isolated projects with independent config, history, queues, and events |
| Limits and cost | Usage reporting, pre-run refusal, role-safe fallback routing, and the project ledger work |
| Context cost | Read-only CLI audit estimates declared context per file, Station, cuesheet and run count, including projection size and observed ledger-based prices |
| Repo map | Optional stable source/export map in generated context; [two paired real-Claude fixture tasks](docs/experiments/repo-map-2026-10-05/README.md) each saved one discovery call before the first edit |
| User profiles and devices | Personal memory and device roles live in a per-user file. A selected Ollama worker serves inference. Hybrid workers use the Windows interactive session’s idle time and overnight window. |
| Cross-device transfer | From a chat, send a folder inside an approved folder to a paired device. Only finalized files are copied, each is checksum-verified on arrival, originals stay, and a retry neither duplicates nor overwrites. A verified batch can run one job the destination pre-approved, at most once, with its report returned to the chat. A destination that is off or outside its hours leaves the transfer queued. Tested over loopback between two isolated profiles on Windows; not yet run between two machines. |
| Commons | Git-backed facts, approval inbox, projections, MCP recall, and operator-owned remote sync work |
| CLI | The `cuesheet` command registers projects and controls runs through the daemon API |
| Upgrades | Five historical published releases have captured profiles, including SQLite/WAL history; ten later published builds still need captures as of 2026-10-06. Config, registry and run store are versioned; incompatible file-backend selection refuses before hiding SQLite history |
| Local diagnostics | Durable crash/run context and a previewable report in the Desk; copy/download stays local until you attach it |
| Source updates | App, browser and CLI check published GitHub releases; `npm run update` fast-forwards and rebuilds a stopped, clean checkout. Signed installers are optional. When a merge to `main` publishes a newer release, the Desk shows an **Update your Cuesheet** notice and the desktop app sends one notification per release. That notice is written but not yet tested or run. Unsigned packaged installers have no update check, so they get no notice |

For exact completion criteria and the next build step, see [PLAN-STEP.MD](PLAN-STEP.MD).

## Desktop chat workspace

Open a project, choose **New thread**, and describe the task. By default, **Auto team** and **Auto lead** let a coordinator choose the lead and up to two read-only helpers. Choose **Solo** to run one agent without a model-router call. Pick a lead from the model menu to keep that Station and its configured model or CLI default. With a pinned lead, Auto team still permits helpers. If the selected lead is unavailable, capped, or lacks the required access, the daemon explains why the turn cannot start.

Auto team handles greetings and single-seat turns locally when their scope is clear. After checking provider availability and usage, the daemon gives all coordinator attempts a shared 10-second budget. Optional scouts and planners run concurrently with a separate shared 5-second budget. The lead receives completed reports. The Desk records why a helper was skipped, time spent routing, and elapsed time from submission to lead dispatch, including queue wait. To tune these budgets per project, set `routing_timeout_ms` and `scout_timeout_ms` under `[limits]` in `cuesheet.toml`.

Choose **Review required** to have one sandboxed writer edit an isolated copy of your Git-visible workspace, including uncommitted files. Optionally select a project hook to test the candidate. The hook runs on its own checkout while the other connected CLI provider independently reviews the same frozen patch. If the reviewer requests changes, the same writer gets one attempt to address the findings. A changed patch goes through a fresh review and the selected check. The Desk shows both attempts. A second rejection or an unchanged draft holds the turn. Apply requires a passing review and a successful result from any selected check. Open **View candidate patch**, inspect the diff, then choose **Apply reviewed patch** to copy it into your working files. Your staged changes are preserved. If the branch, commit, or working tree has changed, start a new reviewed turn. Missing reviewers and failed checks hold the turn. Older in-place reviews retain their recorded behavior.

In the CLI, run `cuesheet run --review --model ID "Fix the bug"`, optionally adding `--review-check NAME`. Use `cuesheet show RUN_ID` for the verdict, `cuesheet patch RUN_ID` for the diff, and `cuesheet apply RUN_ID` to accept it. The isolated checkout starts with the captured files and a local snapshot commit. Ignored dependencies and the original repository's history are outside that checkout.

The sidebar holds **New thread**, **Changes** (the git view), shared memory, this project's threads and your other projects. The centre is the thread and its composer. Three panels open from the header, and each remembers whether it was open:

- **Agents** (⇧⌘A / Ctrl+Shift+A): one output window per agent on the selected turn — its commands, file events and model output.
- **Browser** (⇧⌘B / Ctrl+Shift+B): a preview of any http(s) page, beside the thread.
- **Terminal** (⌘J / Ctrl+J): a drawer under the thread. Each tab is a shell session kept by the daemon, so hiding the drawer or closing the window does not stop a dev server; quitting Cuesheet does. Ctrl+C stops the running command, ↑/↓ recall history, `clear` clears the screen.

**Project settings** shows provider readiness, configuration warnings, updates and diagnostics.

- On macOS the desktop app keeps your inherited PATH first and also checks `~/.local/bin`, `/usr/local/bin`, and on Apple Silicon `/opt/homebrew/bin`. Finder and login launches can discover CLIs installed in those directories.
- Windows can use a dedicated standalone Codex installation via `npm install --prefix "$env:LOCALAPPDATA/Cuesheet/tools" @openai/codex` in PowerShell. Set `CUESHEET_CODEX_BIN` to select a specific executable.
- **Project settings** connects Claude Code and Codex using their browser sign-in. In **Ollama library**, install a tag, remove a model, or find coding models matched to this PC by [llmfit](https://github.com/AlexsJones/llmfit). Windows x64 fetches a checksum-verified copy on first use if llmfit is missing.
- **Shared memory** edits the project's `CUESHEET.md`. Each agent receives these notes, approved Commons facts, and recent chat context. The complete conversation remains available after restart. The editor shows what agents actually receive (the saved file, or the project's own `AGENTS.md`/`CLAUDE.md` while `CUESHEET.md` is blank), a Markdown preview, an outline, and the 32 KiB limit counted in UTF-8 bytes. A save that loses to a newer version keeps your draft and shows both versions side by side, and closing with unsaved edits asks first. Its rules have unit tests that have not yet been run, and the panel has not been rendered in the app.
- **Attachments:** **+ attach**, drag and drop, or paste a screenshot into the composer (up to 8 files, 25 MB each). Files are stored in the project under `.cuesheet/uploads/`, which ignores itself in Git, and each agent's brief lists their paths, so an agent has to read the file itself. Upload storage and validation are unit-tested, and none of it has been run in the app; whether each provider actually reads an attached image or PDF has not been run live, and local Ollama models have no file-reading tool. A seat whose `paths` leash excludes `.cuesheet/uploads/**`, or whose workspace is a subfolder of the project, may be unable to read them. Uploads are not deleted automatically.
- **Plan usage** shows subscription windows and reset information when providers report them. Claude Code's headless runs report only a status ("not blocked", with a reset time), never a percentage. To show its five-hour, seven-day and spend percentages, [relay its status line](#show-claude-code-plan-usage). The relay and its parser have unit tests that have not been run yet, and it has not been run against a live Claude Code session.
- **Device GPU profile** saves a mode for this PC. Balanced and performance estimate offload for each model using free NVIDIA VRAM, model size and layer count. Auto uses Ollama placement, CPU requests zero layers, and Custom accepts a layer count. Utilization varies during inference.

## Your profile and devices

Open **Settings → User profile and devices** from the launch screen or a project. The desktop and standalone daemon create `~/.cuesheet/settings.json` for the current OS user (`%USERPROFILE%\.cuesheet\settings.json` on Windows). It holds the profile name, personal chat memory, device list and preferred Ollama worker. Personal memory goes to chat leads and helpers across projects. Put project-specific conventions in the project's Shared memory editor. Approved Commons facts have their own Git push/pull sync. Chat history, project paths and provider sign-ins live on the installation that owns them.

| Device | Role | How to use it |
|---|---|---|
| Mac laptop | Personal client | Run the Desk and your signed-in provider CLIs. Select the machine that should receive Ollama prompts. |
| Spare Windows laptop | Dedicated compute and storage | Keep it awake on AC, store models locally, and host your private settings folder or Commons Git remote. Its worker accepts inference while running. |
| Windows GPU PC | Hybrid workstation | Run the worker in your interactive Windows session. It accepts requests from 10 p.m. to 7 a.m. local time after 15 minutes without keyboard or mouse input. It rechecks during requests every 15 seconds. |

**Share one profile.** On the storage machine, create a private folder accessible only to your OS accounts, for example through an SMB share on your tailnet. Mount that same folder on the Mac and Windows machines. Set `CUESHEET_PROFILE_DIR` for the app and worker processes to each machine's absolute path to that folder. Move your existing `settings.json` there or start a new profile. Launch Cuesheet after the share is mounted. Every save updates the same file. If two devices edit an older version, the second save asks you to reload. The share must support exclusive file creation and atomic rename. If a machine crashes during a save, check that all writers have stopped before removing a leftover `settings.json.lock`.

**Connect a worker.**

1. Install Ollama and pull the models you want on each compute machine. In Settings, add the three devices, choose their roles, and save. Copy each worker's displayed ID. With separate profile files, the worker machine needs a copy containing the same device ID.
2. On the worker, build this checkout with Node 22 or later using `npm install` and `npm run build`. Start Ollama on its default loopback port 11434. Run `node packages/daemon/dist/ollama-worker.js DEVICE_ID` from the checkout. For unattended Windows startup, use a logon task running as your user. Start the hybrid worker in the session whose input should suspend inference.
3. On each worker, run `tailscale serve --bg http://127.0.0.1:11435`. Restrict access to the worker's HTTPS port to your own clients using tailnet grants. Enter the HTTPS address printed by Serve in that device's **Ollama address** field. The worker forwards model discovery and inference to Ollama over loopback. Install and remove models on the worker itself. [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve) · [Ollama networking](https://docs.ollama.com/faq)
4. On the Mac, select the **Ollama device on next daemon start**, save, and restart the daemon (quit and reopen the app for the embedded daemon). An existing `OLLAMA_HOST` environment setting takes precedence. Settings displays the active address. Pin an installed Ollama model in Solo to run there. Switch to the hybrid PC for overnight GPU work. The worker returns unavailable outside its serving window, and a personal device always declines compute.


## Send a folder to another device

A chat can send a finished folder, such as a recorder batch, to a paired device and record a receipt in that chat. Settings for this live in `~/.cuesheet/transfer.json` on each machine, not in the shared profile: folder paths differ per device, and the pairing codes are secrets for exactly two machines.

1. **On the destination**, open **Settings → Transfers**, set an **Inbox**, and click **Create pairing code**, naming the sending device. The code is shown once. Run `node packages/daemon/dist/transfer-receiver.js` (it listens on `127.0.0.1:11436`) and expose it privately with `tailscale serve --bg --https=8443 http://127.0.0.1:11436`. The receiver refuses browser requests, hosts other than loopback or `*.ts.net`, and any sender without a code minted here.
2. **On the sender**, list the **Approved folders** it may send from, then pair the destination with its Serve address and the code.
3. **In a chat**, click **⇪ Send folder**, choose the destination, browse to a folder inside an approved one, and send.

A file counts as finalized when it has not changed for the quiet period (two minutes by default) and, on Windows, no other process holds it open without sharing write access. Links and junctions are never followed. Temporary names (`.part`, `.tmp`, `.crdownload`, `~$…`, dotfiles) are left behind, and the receipt reports what was left and why. The sender freezes a manifest of paths, sizes and SHA-256 checksums. The receiver stages each upload, rejects any that fail its checksum, and on commit places files into `<inbox>/<folder name>/` with exclusive creates. A file already there with the same checksum counts as present. A different file with the same name fails the transfer and is left untouched. A retry resends the frozen manifest and uploads only what the receiver still lacks. Sending the same folder again after it has grown copies only the new files. Receipts are kept in `<inbox>/.cuesheet-transfers/`. Originals are only ever read.

**Run an approved job on arrival.** Under **Settings → Transfers → Jobs**, the destination approves jobs by name: a program, its arguments (an argument that is exactly `{batch}` becomes the received folder), a time limit, optional local hours (`22` to `7` wraps midnight), and optionally the paired senders that may use it. When sending, pick **Then run** to attach one. A sender can name a job and nothing more. Commands and arguments never cross the wire, and job definitions can only be edited from the destination's own Desk, so pairing never gives a remote shell. The received folder's name does come from the sender, which is why `{batch}` is only accepted as a whole argument and never spliced into a command line. The job runs in the received folder after the batch is verified, with `CUESHEET_BATCH_DIR` and `CUESHEET_BATCH_ID` set, and the last 64 KiB of its output come back to the chat as its report.

A job runs at most once per batch. The destination creates the job's record in `<inbox>/.cuesheet-jobs/` exclusively, so sending the same batch again, or two senders asking at once, returns that one run. A job lost mid-run, for example when the destination restarts, is reported as interrupted and is never re-run automatically. If the destination is unreachable or answers with a server error (Tailscale Serve answers 502 when the receiver is stopped), the transfer or job waits as **queued**. The sending daemon tries again every 30 seconds, including after its own restart. A refusal from the destination, such as an unpaired sender, a job not approved for this sender, or a conflicting file, ends the transfer as failed instead.

## Why Cuesheet

Coding agents are good at doing work, but each vendor brings its own session model, memory, limits, and controls. Cuesheet owns the durable layer around them:

- **One desk:** switch projects and chats, follow each agent’s progress as short updates (raw output one click away) and check provider usage.
- **Replaceable harnesses:** switch models or vendors without rebuilding your workflow.
- **Enforced roles:** engineers, reviewers, and workers get different permissions, not merely different prompts.
- **Independent review:** Gates can require a second vendor before work passes.
- **Local control:** the daemon, repositories, history, and credentials stay on your machine.
- **Shared memory:** Commons facts project into each harness's context and remain searchable through MCP without being pasted into every prompt.

## Quick start

### Requirements

- Node.js 22 or newer and Git.
- macOS 13+ or Windows 10+. Linux support is planned but is not yet a tested,
  packaged target.
- At least one installed and authenticated harness:
  - [Claude Code](https://claude.com/claude-code)
  - [Codex CLI](https://github.com/openai/codex)
  - [Ollama](https://ollama.com)

Cuesheet invokes CLIs you authenticated yourself; it does not store or proxy model credentials.

### Run the current source

```bash
git clone https://github.com/npyrz/Cuesheet.git
cd Cuesheet
npm install
npm run build
npm run dev -w packages/desktop
```

The app opens on the project launcher. Open a project folder and send your first chat. Auto route discovers signed-in providers and locally available Ollama models.

For browser development, run the daemon and UI separately:

```bash
npx cuesheetd
npm run dev -w packages/ui
```

Then open `http://localhost:5173`.

### Use the terminal client

From the built source checkout, start `npx cuesheetd` in one terminal. In
another, register a project and copy the id it prints:

```bash
npx cuesheet project add /path/to/your/project
npx cuesheet context --project PROJECT_ID --runs 10
npx cuesheet models --project PROJECT_ID
npx cuesheet run --project PROJECT_ID "Add a regression test"
npx cuesheet runs --project PROJECT_ID
npx cuesheet show RUN_ID --project PROJECT_ID
```

A prompt starts a chat that also appears in the Desk and prints its run ID. Use `cuesheet models` to list selection IDs. For one specific lead, use `cuesheet run --solo --model ID "your prompt"`. From inside a registered project, including a subdirectory, the
`--project` option is optional. `cuesheet stop RUN_ID` stops a run,
`cuesheet rewind RUN_ID` undoes a finished run's own changes (`--check` only
reports whether it would apply), `cuesheet context` estimates what the
project's always-loaded context files cost each run, and `cuesheet answer STANDBY_ID go|no` answers
a waiting Gate. The terminal client uses the running daemon; it does not start
a second one.

### Show Claude Code plan usage

Claude Code passes its plan usage only to a configured
[status line](https://code.claude.com/docs/en/statusline) (Pro, Max and
Ultra plans, after a session's first response). `cuesheet statusline` reads that
JSON and keeps only the `rate_limits` percentages and reset times, writing them
to `~/.cuesheet/usage/claude-code.json`. It prints a short line such as
`5h 24% · 7d 41%`. The Desk's usage strip and the pre-run limit check then
treat the five-hour and seven-day windows as measured values, so `block_at` and
fallback routing can act on Claude Code. A spend budget, if your plan has one,
is printed but not reported, because it can run past 100%. Add this to
`~/.claude/settings.json`, using your checkout's absolute path:

```json
{
  "statusLine": {
    "type": "command",
    "command": "node /path/to/Cuesheet/packages/cli/dist/main.js statusline"
  }
}
```

This replaces any status line you already have. The command needs no running
daemon. Readings update only while an interactive Claude Code session is open,
so each window shows its age, and a window is dropped once its reset time
passes.

### Install the alpha release

[`v0.1.0-alpha`](https://github.com/npyrz/Cuesheet/releases/tag/v0.1.0-alpha) provides a Windows x64 NSIS installer plus macOS DMG and ZIP builds for Apple Silicon and Intel.

The release workflow builds unsigned convenience installers by default. Signing is an optional configuration for prebuilt installers; it is not required to clone and run Cuesheet. Existing unsigned downloads may need macOS **Open** or Windows SmartScreen's **More info → Run anyway**.

### Update a source checkout

The app and standalone daemon check this repository's published GitHub releases at startup and every four hours. Every merge to `main` publishes a new Latest release. When one is newer than your checkout, the Desk shows **Update your Cuesheet**, and the desktop app also sends a notification while it is in the background. A checkout ahead of or diverged from that release, such as a feature branch, is never told to update. Check from the app menu, the Desk's updates control, or `npx cuesheet updates`. To check without starting Cuesheet:

```bash
npm run update:check
```

Stop the app or daemon and any Vite dev server, then run this from the Cuesheet checkout:

```bash
npm run update
```

The script fetches the exact published release tag, fast-forwards a clean checkout, installs locked dependencies and rebuilds. Restart the app or daemon afterward. It refuses local changes, divergent history and downgrades; projects and run history remain under `~/.cuesheet`. A branch prerelease can be selected explicitly with `npm run update -- --tag RELEASE_TAG`. See [source updates and optional installers](docs/releases.md) for recovery and release details.

> **Windows:** install into the default directory or another empty directory. The alpha uninstaller removes its installation directory wholesale, so do not install it into a folder containing other files.

## Configuration

Chats work with an empty project folder. Existing `cuesheet.toml` provider profiles can restrict a model’s workspace, role and file paths. A relative workspace resolves against the project folder. Configure this computer’s provider connections and GPU profile in **Project settings**. Historical run records remain available through the CLI and daemon.

For example, this profile limits the Codex workspace to a project’s source and tests.

```toml
[[station]]
id = "builder"
harness = "codex"
role = "engineer"
workspace = "."
paths = ["src/**", "tests/**"]
deny = [".git/**", "**/*.env"]
```

## Architecture

The daemon is the product. The desktop shell, browser Desk and terminal client all use the same project-scoped HTTP and WebSocket API. Anything the app can do must be possible through that API.

Dependency direction stays one-way:

```text
core <- harness <- daemon <- ui / cli / desktop
```

| Package | Responsibility |
|---|---|
| `packages/core` | Domain types, config, leashes, Gates, projects, Commons formats |
| `packages/harness` | Harness contract and runtime integrations |
| `packages/daemon` | API, project runtimes, queues, events, run store, Commons |
| `packages/ui` | Shared React Desk |
| `packages/desktop` | Electron host for the Desk and embedded daemon |
| `packages/cli` | Terminal client for projects, Stations, runs, and standbys |

See [System design](docs/system-design/README.md) for diagrams and subsystem walkthroughs. Detailed concepts, configuration, harness notes, security, roadmap, and FAQ material live in the [reference](docs/REFERENCE.md).

## Contributing

Issues and pull requests are welcome, especially focused harness, cross-platform, usage-reporting, and review improvements. Start with [CONTRIBUTING.md](CONTRIBUTING.md) for setup and PR expectations, or [the harness guide](docs/harnesses.md) to add a runtime. [AGENTS.md](AGENTS.md) contains the engineering rules. Run the full validation suite before submitting a change:

```bash
npm run build
npm run typecheck
npm run lint
npm run format:check
npm test
```

Open **local diagnostics** on the launch screen, or **Project settings → Diagnostics** in an open chat, to preview, copy or download a bug report. Add your reproduction steps and review the text before attaching it. Cuesheet does not upload reports.

The log is at `~/.cuesheet/diagnostics/events.jsonl` (`%USERPROFILE%\.cuesheet\diagnostics\events.jsonl` on Windows), with two rotated copies and a session checkpoint beside it. It records runtime versions, timestamps, run IDs, hashed project/Station identifiers, state transitions, error classes, known OS error codes and path-free stack locations. Prompts, tool payloads, source, diffs, credentials and error messages are excluded. This is a separate diagnostic record; ordinary run history still contains the work you asked the harness to do. A forced kill cannot write a final stack trace; the last persisted context and next-start recovery identify what was interrupted. If the app cannot reopen, those diagnostic files can be inspected locally and attached after review. Logs rotate at 512 KiB, keeping the current file and two older files.

Every client can read `GET /diagnostics` (local path and availability) and `GET /diagnostics/report` (downloadable text); the same routes exist under `/api`. With a standalone daemon running, export from a terminal:

```bash
curl --fail http://127.0.0.1:7373/diagnostics/report -o cuesheet-diagnostics.txt
```

CI runs all five checks on macOS and Windows. Use the [bug report form](https://github.com/npyrz/Cuesheet/issues/new?template=bug_report.yml) for reproducible defects. See the [code of conduct](CODE_OF_CONDUCT.md) and [changelog](CHANGELOG.md).

Cuesheet has not been audited. Do not expose the daemon to an untrusted network. Report vulnerabilities through [SECURITY.md](SECURITY.md), which describes the private disclosure route and current boundaries. See [Security and privacy](docs/REFERENCE.md#security-and-privacy) before using it on sensitive repositories.

## License

[Apache-2.0](LICENSE), including an explicit patent grant.
