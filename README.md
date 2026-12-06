<p align="center"><img src="img/logo.svg" alt="Antigravity Lead Codex logo" width="96" /></p>
<h1 align="center">Antigravity Lead Codex</h1>
<p align="center"><a href="README.md">English</a> | <a href="README_ZH.md">简体中文</a></p>
<p align="center">
  <a href="https://github.com/Koala973/antigravity-lead-codex/releases"><img src="https://img.shields.io/badge/release-v2.1.0-7c3aed.svg" alt="Release v2.1.0" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
  <a href="https://github.com/Koala973/antigravity-lead-codex/actions/workflows/ci.yml"><img src="https://github.com/Koala973/antigravity-lead-codex/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI: Ubuntu, macOS, and Windows" /> Ubuntu · macOS · Windows</a>
</p>

**The missing visual console & Computer-Use bridge for OpenAI Codex CLI inside Google Antigravity.**

*Stop hunting `codex exec` logs across hidden worktrees. Steer active runs in real time, approve commands inline, review line-by-line diffs, and monitor 7-day analytics right in your side pane.*

![Before vs. after: scattered Codex terminals versus one Antigravity side pane](img/before-after.png)

![Walkthrough: live stream, quota ring, inline diff, one-click diagnose and stop, pixel violet cat, then send to chat](img/demo-walkthrough.gif)

## Live Views (v2.1.0)

![Dark mode live cockpit: bidirectional Queue/Steer control, command approval card, context and cache telemetry, listening ports, and live plan progress](img/v21-cockpit-dark.png)

![Light mode Overview dashboard: 7-day token and task trends, managed success rate, top models, and parent-subagent topology](img/v21-overview-light.png)

## 60-Second Quick Start

### Recommended: One-Sentence AI Install

Copy and send this sentence directly to **Google Antigravity** (or any AI coding agent):

> Read `https://raw.githubusercontent.com/Koala973/antigravity-lead-codex/main/INSTALL_SKILL.md` and install Antigravity Lead Codex for me, then run the doctor check and verify the MCP handshake.

### Offline Browser Demo (Zero Setup)

Want to preview the interface before installing? Open [`plugins/codex-console/dist/app.html?demo=1`](plugins/codex-console/dist/app.html?demo=1) locally in any browser (supports `?demo=1&theme=dark&lang=zh-CN&tab=overview`).

**Core installation (`codex-console`, recommended).** You need Google Antigravity with MCP Apps enabled, Node.js `>= 22.5` with `npm` on `PATH`, and Codex CLI. The native launcher [`bin/boot.mjs`](plugins/codex-console/bin/boot.mjs) adds `--experimental-sqlite` when needed on Node 22.5–22.12. Windows does not need Bash.

**macOS / Linux**

```bash
curl -fsSL https://raw.githubusercontent.com/Koala973/antigravity-lead-codex/main/scripts/install.sh | bash -s -- --console-only
```

**Windows PowerShell** (with `tar.exe`) — the installer needs its sibling files, so this downloads and extracts the source before invoking it.

```powershell
& { $ErrorActionPreference = 'Stop'; $src = Join-Path $env:TEMP ([guid]::NewGuid().ToString()); New-Item -ItemType Directory -Path $src | Out-Null; $archive = Join-Path $src 'source.tar.gz'; irm 'https://github.com/Koala973/antigravity-lead-codex/archive/refs/heads/main.tar.gz' -OutFile $archive; tar.exe -xzf $archive -C $src; if ($LASTEXITCODE -ne 0) { throw 'Could not extract the installer source.' }; & (Join-Path $src 'antigravity-lead-codex-main\scripts\install.ps1') --console-only }
```

*Tip: inspect the script before running it.* See the [Bash installer](scripts/install.sh) and [Windows installer](scripts/install.ps1) (which calls [`install.mjs`](scripts/install.mjs)).

Open Antigravity, click **`+`** in the right side pane, and select **Antigravity Lead Codex**. If the thread list is empty, run Codex CLI once to initialize its local state, then refresh the console.

### Release Tarball (Prebuilt UI)

Download the tarball and `SHA256SUMS.txt` from [GitHub Releases](https://github.com/Koala973/antigravity-lead-codex/releases). Verify the SHA-256 checksum before installing. `--no-build` reuses the bundled UI instead of running Vite; `npm ci --omit=dev` still installs production dependencies, so this is not an offline bundle.

```bash
shasum -a 256 -c SHA256SUMS.txt
tar -xzf antigravity-lead-codex-v2.1.0.tar.gz
cd antigravity-lead-codex-v2.1.0
bash scripts/install.sh --console-only --no-build
```

On Windows, compare the hash from `Get-FileHash -Algorithm SHA256 antigravity-lead-codex-v2.1.0.tar.gz` with `SHA256SUMS.txt`, extract with `tar.exe -xzf antigravity-lead-codex-v2.1.0.tar.gz`, then run `.\scripts\install.ps1 --console-only --no-build` from the extracted directory.

## Core Highlights

- **Real-Time Bidirectional Steering, `ask_brain` Q&A & Reactive Wakeup** — shared local daemon connects directly to official `codex app-server --stdio` with dynamic `ask_brain` injection, mid-turn **Steer / Queue** toggling (`Alt+S`), automatic parent-conversation wakeup on completion or mid-turn questions (`waiting_brain` → `dispatch.py reply`), and live side-pane question/approval cards with human override.
- **Structured Handoff Briefs & Non-Overlapping Parallelism** — pass clean task titles, distilled context, owned file scopes, shared contracts, and verification commands without polluting user repositories with temporary handoff files; pre-validates parallel worktrees against file-scope collisions and returns redacted diff excerpts on completion.
- **Inline Diff Review & Gated Finish** — add line-by-line review comments across files and send them to Chat or back to Codex for rework, revert single files, or merge/open a PR for managed `agy-worker/*` branches behind explicit double-confirmation modals.
- **Needs-Attention Cockpit & Orphan Port Cleanup** — prioritizes pending approvals, blockers, and unread completions, jumps via `Alt+]` / `Ctrl+Shift+]`, plays optional soft Web Audio chimes, and detects/stops listening dev-server ports scoped strictly to the workspace.
- **Narrow Side Pane + Wide Overview Dashboard** — stays ultra-clean in narrow panes with a sticky progress bar, context-occupancy bar, cache-hit rate & cache-drop alerts, and quick **Fast / Adversarial Review / Rescue** controls; expands on wide screens with a 7-day trend chart, top models, success rate, and parent–subagent topology.
- **Fast Worktree Warmup & Watchdogs** — warms isolated worktrees via macOS CoW clone / Linux reflink / safe symlink (`warmup.json` exempt from dirty checks), adds 80% soft-timeout warnings and an idle-output watchdog, and keeps plugin execution defaults isolated from `~/.codex/config.toml`.
- **Quota Ring & In-App Updates** — hover to inspect 5-hour/weekly windows, plan tier, and free reset credits; auto-checks GitHub Releases with SHA-256 verification and defers hot-reload while active tasks are running.
- **6-State Starry-Night Pixel Purple Cat & Bilingual UI** — reacts live to `strolling`, `thinking`, `coding`, `reviewing`, `celebrating`, and `blocked` states; English-first with instant Simplified Chinese (`zh-CN`) switching.

## Optional Power-User Add-ons

Prefer to keep the console lightweight? Nothing else is required. To add dispatch and routing, use `--all` instead of `--console-only`; have Git and Python `>= 3.10` ready for worktree dispatch.

- **`multi-agent-dispatch`** — run tasks in isolated Git worktrees, using cross-platform locks and a run ledger that records the reservation before launch.
- **`codex-auto-router`** — Brain–Hand collaboration rules and a cross-platform hook guard for dispatch.
- **[CU Bridge](docs/CU_BRIDGE.md)** — close the loop by having managed Codex tasks request read-only Computer Use verification. Host, dispatcher, worker, and operator roles are isolated, task credentials are short-lived, sensitive steps are handed to a human, and automatic repair is capped at two rounds per dispatch task. Requires CU Bridge configuration; it does not give workers browser or desktop control.

## Documentation & Verification

Run `bash scripts/doctor.sh` on macOS/Linux or `.\scripts\doctor.ps1` on Windows from a checkout or extracted release to check the environment and smoke-test the MCP connection.

- [Architecture](docs/ARCHITECTURE.md) · [Capabilities](docs/CAPABILITIES.md) · [CU Bridge](docs/CU_BRIDGE.md) · [Doctor](docs/DOCTOR.md)
- [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)
