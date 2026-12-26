# Pilot

**English** | [中文](README.zh-CN.md)

[![CI](https://github.com/yunjianmanbu/pilot/actions/workflows/ci.yml/badge.svg)](https://github.com/yunjianmanbu/pilot/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/yunjianmanbu/pilot?color=blue)](https://github.com/yunjianmanbu/pilot/releases)
[![Discussions](https://img.shields.io/badge/discussions-open-2ea44f.svg)](https://github.com/yunjianmanbu/pilot/discussions)

**Website & installers:** <https://pilot.medpilot.cc/#download> — screenshots, demo video and every download.

> The installers are not code signed yet. Your browser may call the file uncommon and block it once: choose Keep. On Windows the installer shows "Windows protected your PC": choose More info, then Run anyway. On macOS, right-click (or Control-click) the app, choose Open, then Open again. Installation never raises a UAC prompt — Pilot installs into your own user folder. If antivirus deletes the installer, that is the usual false positive on unsigned software; check it against the SHA-256 in the same version's `latest.json`. Step-by-step instructions (keep the download in Edge / Chrome, SmartScreen More info → Run anyway, recovering a file quarantined by antivirus, handling the prompt again on upgrade) are in the [Windows unsigned installer guide](docs/windows-unsigned-install.md).

**Changelog:** [CHANGELOG.md](CHANGELOG.md) — what changed in each release, newest first.

Pilot is a **local-first, self-improving coding agent** for your desktop. It treats a folder on your
machine as its execution environment: it reads files, searches code, runs commands, edits files,
keeps a plan, then reviews what actually happened and turns the lesson into project memory and a
refined behaviour profile.

The UI is Electron + React. **No sign-up, no login, no cloud database** — point it at a DeepSeek API
key (or any OpenAI-compatible endpoint) and it works.

![Pilot in motion: a folder becomes the workspace, every edit is reviewed, the same agent answers on your phone](docs/social/en/demo.gif)

| Change review, per-file undo | A question is answered, a change is verified | A checkpoint before every task |
| --- | --- | --- |
| ![Change review](docs/screenshots/en/change-review.png) | ![Answer vs. change](docs/screenshots/en/answer-changes.png) | ![Checkpoint dialog](docs/screenshots/en/checkpoint-dialog.png) |

| Context budget follows the model window | Drive the same agent from the phone | Todos that became scheduled runs |
| --- | --- | --- |
| ![Context budget](docs/screenshots/en/context-budget.png) | ![Phone link](docs/screenshots/en/mobile-link.png) | ![Scheduled tasks](docs/screenshots/en/scheduled-tasks.png) |

More product screens and the demo video: <https://pilot.medpilot.cc/>

## How the pieces fit

![One folder, one loop, three surfaces](docs/diagrams/en/architecture.png)

The renderer never touches your files — chat, plans and diff review read state over IPC, and the
agent loop in the main process is the only writer. Pilot Link and `pilot serve` are
two extra surfaces onto that same loop, not two separate agents.

## Features

- **Local workspace agent** — read, search and preview files, precise patches, whitelisted commands,
  unified diffs and change confirmation.
- **Complete agent loop** — model → tool call → tool result → model, with multi-step tasks,
  cancellation, step caps and token budgets that shrink to the real context window of the selected
  model (200 steps / 1,000,000 tokens by default).
- **Delivery-contract execution strategy** — the system prompt distinguishes "answer a question" from
  "make a change". Change requests must end with what changed, the verification that actually ran, how
  to use it and what stayed unverified. Read-only tool calls run up to four in parallel; writes and
  commands stay strictly serial. A change without a successful verification command is reported as
  unverified rather than done.
- **Execution modes** — *All auto* (default), *Read-only auto* (writes and commands ask),
  *Approve each call*. All three keep the workspace path jail, protected paths and deny rules.
  Allow/ask/deny rules can be written per tool, e.g. `Bash(npm test:*)` or `Edit(src/**)`.
- **OS sandbox and checkpoints** — bubblewrap on Linux, Seatbelt on macOS (bubblewrap inside WSL2).
  The workspace is writable, the rest of the filesystem read-only, network can be cut. A snapshot is
  taken before each task and can restore files, the conversation, or both.
- **Change review** — every file the agent wrote in a session, diffed against the oldest retained
  snapshot, with per-file undo.
- **Sessions, queue, todos and schedules** — queue a message while a run is in flight, insert it into
  the next step, turn queue items into todos and todos into scheduled runs (once / interval / daily).
  Scheduled work still goes through the queue, approvals and workspace boundaries.
- **Memory and self-evolution** — per-workspace memory, in-run reflection when tools keep failing, a
  post-run review by a separate model, and versioned behaviour profiles (draft / active / retired)
  that need evidence, an independent review and a measured head-to-head benchmark before activation.
  Stable workspace profiles can be promoted to a global candidate, which only you can enable.
- **Source-level evolution (lab)** — development builds (Pilot Dev) ship their own source, copy it to
  `userData/self-src` and register it as a normal workspace; product builds ship no source and sync it
  from the official repository on demand. Pilot can then change its own code, run the gates and build
  a portable experiment next to the installed app. Building or launching that experiment always needs
  your explicit confirmation, even in *All auto*.
- **Workspace extensions** — `.pilot/skills/<name>/SKILL.md` for reusable procedures,
  `.pilot/hooks.json` for `pre_tool` / `post_edit` / `stop` commands, and `PILOT.md` / `AGENTS.md`
  for project instructions. Plugins and apps add new actions as child processes under explicit
  permissions. None of them can relax permissions, approvals or the workspace boundary.
- **Module self-check** — a read-only scan per workspace module (oversized files, TODO backlog, debug
  output, missing tests, hardcoded absolute paths, suspected credentials, duplicate files, missing
  verification script) that produces evidence with file and line numbers. The scan never edits files;
  selected items become the first instruction of an ordinary session.
- **Headless server mode** — `pilot serve` starts an HTTP + WebSocket console, so the same agent runs
  on a server: a desktop browser gets the same renderer build (and therefore the same UI and
  features) as the Electron window, while a phone home-screen app stays the lighter companion panel.
- **Phone connection** — pair your phone by QR code over a self-hosted blind relay or LAN, then read
  sessions, watch runs, approve tool calls, manage the queue and stop runs. End-to-end encrypted
  between phone and desktop; the relay only forwards ciphertext.
- **Security boundaries** — realpath workspace jail, symlink write refusal, argv commands with
  `shell: false`, IPC origin checks, sandboxed renderer, external link blocking, credential
  redaction, and API keys encrypted with the OS keychain via Electron `safeStorage`.

## Quick start

Requirements: Node.js 22.12+, pnpm 11+.

```bash
pnpm install
pnpm dev
```

Then:

1. Click **Select workspace** in the top-left corner and pick a local project folder.
2. Open **Settings** and enter a DeepSeek API key (default base URL `https://api.deepseek.com`,
   default model `deepseek-flash`; `deepseek-v4-pro` is also available in the model list).
   First time: sign up at <https://platform.deepseek.com>, create a key on the API keys page
   (it is shown once, so copy it first) and paste it in.
3. Use **Test connection** to confirm, then save.
4. Describe a task, for example:
   - `Summarise this project's structure, stack and how to run it`
   - `Run the tests, find the failures and fix them`
   - `Add one useful feature, with a plan first`

Environment variables are also supported:

| Variable | Purpose |
| --- | --- |
| `PILOT_API_KEY` | API key used on first launch |
| `PILOT_BASE_URL` | Override the default base URL |
| `PILOT_MODEL` | Override the default model |
| `PILOT_USER_DATA_DIR` | Override the Electron `userData` directory (multiple instances, tests) |

## Phone connection

Pilot ships a mobile PWA and pairs with phones over a self-hosted relay (for cross-network use) or a
direct LAN connection:

1. Click the **phone** icon in the top bar to open the pairing panel, enable the connection and
   generate a QR code.
2. Scan it with a phone camera. Cross-network pairing goes through the relay; otherwise the phone
   falls back to the desktop's LAN address.
3. Scanning does **not** pair by itself — the desktop shows a "phone requests connection" dialog with
   the phone name, platform, source and remaining seconds. Only **Allow** hands out credentials.
4. After approval the phone can read sessions, continue conversations, watch runs, approve tool
   calls, manage the queue and stop runs.

Pairing is E2E encrypted (ECDH P-256 + HKDF-SHA256 + AES-256-GCM); the relay only forwards ciphertext.
The QR code is valid for 5 minutes, the confirmation window is 60 seconds, and a pairing that stays
unused for 7 days expires. The companion PWA lives in `companion/` and is served by the main process
as a static asset; it is packaged into `app.asar`.

**Cross-network use needs a relay.** The project runs one shared relay for trying it out —
`wss://pilot.medpilot.cc/connector`. It forwards end-to-end encrypted frames by room only, never
stores sessions and never sees your API key, but it shares a server with the project website, has
capped capacity and comes **with no stability guarantee**: it may be rate-limited, disconnected or
shut down at any time, and may not be used for anything illegal. For long-term use, deploy the
connector yourself: <https://github.com/yunjianmanbu/pilot-connector>.

## Headless server mode

```bash
pnpm build:server && pnpm build:web
pilot serve --port 8080 --workspace /srv/app --public-url https://pilot.example.com/
```

Open the printed URL in a browser to get the full console (sessions, chat, approvals, files,
settings, balance): a browser on the host machine gets the same renderer build the Electron
window uses (`out/web`), bridged to the main-process IPC table over a `/bridge` WebSocket.
`/pwa/` hosts the phone shell and the identity page for remote browsers (host user / client
user, with approval and per-user data separation); a phone opening a pairing link (`#p=`)
always lands there. Ports already in use fail fast; `--host 127.0.0.1` restricts it to a local
reverse proxy. Model keys are configured with environment variables or the terminal command
(`apikey sk-xxx` / `apikey clear`), not in the browser.

Capabilities differ by host and are declared by whoever starts the server: screenshots are
unavailable without a desktop session, in-app updates work but need a service restart, personal
versions need the official source that ships with the installer.

### Web service in the desktop app

The desktop app can start the same service from Settings → Web service: switch it on, pick a port
(default 46,831), save, then open `http://<host-ip>:<port>/` in a browser. It is the window you are
looking at — the same `CompanionServer`, the same `/bridge`, the same `out/web` build — so sessions,
approvals, settings and balance behave identically. Switching it off stops the listener; a busy port
shows the error in Settings instead of silently moving to another port.

The static files come from `out/web`, so `pnpm build` builds it too (`build:all` and the `package:*`
scripts already did). Running only `electron-vite build` leaves `out/web` at its previous contents:
change the renderer without rebuilding it and the browser will show the old UI.

The phone-connection switch shares that instance: either switch being on starts the listener, and the
port comes from the web-service setting.

## CLI

`bin/pilot.js` exposes the built server (`out/server/main.js`):

```bash
pnpm build:all        # typecheck + electron-vite build + server build + browser build
npm pack              # produces pilot-agent-<version>.tgz (runs prepack)
```

For a script, a cron job or CI, `pilot run` takes one prompt and exits. The exit code is the
result: `0` completed, `1` failed, `2` usage or configuration error, `3` unfinished (step or token
cap, pause, cancel), `4` timeout.

```bash
PILOT_API_KEY=sk-xxx pilot run "run the tests and fix what fails" \
  --workspace /srv/app --approval acceptEdits --max-steps 30 --timeout 900 --json
```

The run goes through the same assembly path as the window and the server console (same sandbox,
checkpoints, approval policy and audit trail), and the key from `PILOT_API_KEY` is sealed with
safeStorage before it is written — the plaintext never reaches the data directory or the logs.

## Repository layout

```text
src/
├─ main/        Electron main process: window, IPC, store, workspace, checkpoints,
│               changes, sandbox, scheduler, updater, module self-check, personal
│               versions, plugins, companion relay (pairing + E2E crypto)
│  └─ agent/    model/tool loop, runner, tools, subagents, prompts, checks
├─ preload/     context bridge
├─ renderer/    React UI (sessions sidebar, chat, panels, settings, theme system)
├─ server/      headless HTTP/WS server (runs the desktop UI in a browser)
├─ core/        shared runtime pieces
└─ shared/      types, capabilities, media helpers used by both sides
companion/      relay client, hosted phone shell and remote-browser identity page (/pwa/)
bin/pilot.js    CLI entry
tests/          vitest suites (agent loop, workspace jail, approvals, theme, ...)
```

## Three release lines: dev / product / open source

One code base publishes three version numbers. The dev build keeps its own counter, the product build is whatever dev build you last tested, and only the open-source build still trails the product build by minors:

| Line | Who uses it | Version | Where it ships |
| --- | --- | --- | --- |
| **Dev** (Pilot Dev) | local self-testing, installed next to the product build | own counter, last number **+ 1**, plus a build stamp: `1.10.10-dev.202612031642` | `pilot/release-dev*` only — never on the site, in a Release, or in auto-update |
| **Product** (Pilot) | regular users | the dev number with `-dev.<stamp>` stripped: `1.10.10` | installers on the [download page](https://pilot.medpilot.cc/#download) and in GitHub / Gitee Releases |
| **Open source** | people reading or building the source | product minor **− 2**, patch follows the product build: `1.8.10` | the source in this repository (`version` in `package.json`) |

Three rules:

1. **The dev build counts on its own.** The counter is `lastDev` in `dev-version.json` (next to `package.json`); each build adds one to the last number and writes it back **only after the package succeeds**, so a failed build never burns a number. `1.10.9` is followed by `1.10.10` — no jumps when the product number moves, and the product build can never catch up to it.
2. **The product build is the dev build you just tested.** `node pilot/scripts/promote-dev-version.mjs --from-dev` strips `-dev.<stamp>` from `lastDev` and writes that number into `package.json`, so "what I tested" and "what I shipped" are the same string and the two lines never need manual alignment.
3. **The open-source build trails the product build by two major versions** (minor − 2), with the patch following the product build. What you can read here is the source and the capabilities of two minors before the current product build; for the newest capabilities, use the installer from the site.

"Major version" and "iteration" here both mean **one generation of product features**, and both land in the middle number (minor); the leading number (major) stays `1`, so this is not a semver-style jump to `2.0.0`. The same commit therefore carries:

| Same code | Version | Reading it |
| --- | --- | --- |
| Dev | `1.10.10-dev.202612031642` | counter increment, unrelated by formula to the product number |
| Product | `1.10.10` | the dev number with `-dev.<stamp>` stripped |
| Open source | `1.8.10` | minor = 8 = product 10 − **2** (open source still trails the product build by two major versions) |

In short: the product build *is* the dev build you last tested; only the open-source line is still derived by subtracting 2.

The rule is code, not just prose: the dev counter and the promotion live in `scripts/lib/open-source-version.mjs` (`pilot/scripts/lib/` in the main workspace) as `DEV_VERSION_FILE_NAME`, `nextDevVersion` and `productVersionFromDev`, with the counter read/write isolated in `dev-version-counter.mjs` so packaging, promotion and verification share one implementation; the open-source gap lives in `MIN_MINOR_GAP_BY_REPO` (2 for the desktop client; 0 for the phone app and the relay, whose source *is* their product). Repo splitting, the GitHub / Gitee pushes and Release publishing all read those rules, so an open-source version that is not two minors behind fails loudly instead of shipping quietly; versions already published (`EXEMPT_OPEN_VERSIONS`) are not retroactively changed.

Commit `dev-version.json` **together with `package.json`**: it is the only source of the next dev number, and without it a fresh clone falls back to the old formula (product minor + 2) and skips numbers.

## Development

```bash
pnpm install
pnpm typecheck
pnpm test        # theme check + vitest
pnpm build
```

All three must pass. `pnpm build` re-runs the typecheck. Packaging:

```bash
pnpm package:win     # also package:mac / package:linux / package:dir
```

`SELF.md` documents how to work on Pilot's own source and the gates a change has to pass.

## Feedback

- Bug reports and feature requests: <https://github.com/yunjianmanbu/pilot/issues> (templates included)
- Usage questions and discussion: <https://github.com/yunjianmanbu/pilot/discussions>
- Windows download blocked or flagged by antivirus: [Windows unsigned installer guide](docs/windows-unsigned-install.md)

## Security

Please report vulnerabilities privately — see [SECURITY.md](SECURITY.md). Do not open a public issue
for a security problem.

## License

[Apache License 2.0](LICENSE), copyright 2026 rigongyizu. Keep the copyright notice and the
[`NOTICE`](NOTICE) file, and state the changes in files you modified.

- Use, modify and deploy it personally or inside a company, including a self-hosted relay.
- Integrate it into your own product or build closed-source derivatives; Apache-2.0 does not require
  you to publish your changes.
- Section 3 grants an explicit patent licence (and terminates it if you sue over patents), and
  Section 6 keeps the "Pilot" name and logo outside the licence — forks must not imply endorsement.

Third-party components (Electron, Chromium, React, @noble, …) are listed in [`NOTICE`](NOTICE);
release installers ship the full licence texts.
