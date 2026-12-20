<p align="center"><img src="img/logo.svg" alt="Antigravity Lead Codex logo" width="88" /></p>
<h1 align="center">Antigravity Lead Codex</h1>
<p align="center">
  <a href="https://koala973.github.io/antigravity-lead-codex/app.html?demo=1"><strong>Live Demo</strong></a> ·
  <a href="README.md">English</a> ·
  <a href="README_ZH.md">简体中文</a>
</p>
<p align="center">
  <a href="https://github.com/Koala973/antigravity-lead-codex/releases"><img src="https://img.shields.io/badge/release-v2.2.0-7c3aed.svg" alt="Release v2.2.0" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MITNC--1.0-red.svg" alt="MITNC-1.0 License" /></a>
  <a href="https://github.com/Koala973/antigravity-lead-codex/actions/workflows/ci.yml"><img src="https://github.com/Koala973/antigravity-lead-codex/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI: Ubuntu, macOS, and Windows" /></a>
</p>

Run OpenAI Codex CLI inside Google Antigravity with one visual side pane. Watch every active run, steer mid-turn, approve commands, and review line-by-line diffs without hunting terminal logs.

[Open Interactive Browser Demo](https://koala973.github.io/antigravity-lead-codex/app.html?demo=1) — try the real console UI in your browser with zero installation (switch dark mode or overview with `?demo=1&theme=dark&tab=overview`, or open [`plugins/codex-console/dist/app.html`](plugins/codex-console/dist/app.html) locally).

![Before vs. after: scattered Codex terminals versus one Antigravity side pane](img/before-after.png)

## Before and After

| Scenario | Before | After |
| :--- | :--- | :--- |
| Running multiple Codex tasks | Scattered terminals and hidden worktrees; hard to tell which run finished or stalled | All threads sorted in one side pane with blockers and approvals pinned at the top |
| Codex heads in the wrong direction | Wait until the turn ends or kill the process and lose progress | Switch between Steer and Queue live (`Alt+S`) and guide the active turn directly |
| Reviewing generated changes | Run `git diff` manually and paste snippets back into chat | Leave inline comments on changed lines and send them back to Codex or chat in one click |
| Context limits and leftover servers | Notice stalled runs or occupied ports only after errors happen | Live quota ring, context and cache meters, and one-click cleanup for orphan workspace ports |

![Walkthrough: live stream, quota ring, inline diff, one-click diagnose and stop, pixel purple cat, then send to chat](img/demo-walkthrough.gif)

## Interface

![Dark mode live cockpit](img/v21-cockpit-dark.png)

![Light mode overview dashboard](img/v21-overview-light.png)

## Install in 60 Seconds

### Option 1: One-Sentence Install in Antigravity

Send this message to Google Antigravity:

> Read `https://raw.githubusercontent.com/Koala973/antigravity-lead-codex/main/INSTALL_SKILL.md` and install Antigravity Lead Codex for me, then run the doctor check and verify the MCP handshake.

### Option 2: Command Line

Requires Google Antigravity with MCP Apps enabled, Node.js `>= 22.5` with `npm`, and Codex CLI.

**macOS / Linux**

```bash
curl -fsSL https://raw.githubusercontent.com/Koala973/antigravity-lead-codex/main/scripts/install.sh | bash -s -- --console-only
```

**Windows PowerShell**

```powershell
& { $ErrorActionPreference = 'Stop'; $src = Join-Path $env:TEMP ([guid]::NewGuid().ToString()); New-Item -ItemType Directory -Path $src | Out-Null; $archive = Join-Path $src 'source.tar.gz'; irm 'https://github.com/Koala973/antigravity-lead-codex/archive/refs/heads/main.tar.gz' -OutFile $archive; tar.exe -xzf $archive -C $src; if ($LASTEXITCODE -ne 0) { throw 'Could not extract the installer source.' }; & (Join-Path $src 'antigravity-lead-codex-main\scripts\install.ps1') --console-only }
```

After installation, click **`+`** in the Antigravity right side pane and open **Antigravity Lead Codex**.

<details>
<summary>Install from a prebuilt Release archive or enable full multi-agent dispatch</summary>

To install from [GitHub Releases](https://github.com/Koala973/antigravity-lead-codex/releases) with SHA-256 verification:

```bash
shasum -a 256 -c SHA256SUMS.txt
tar -xzf antigravity-lead-codex-v2.2.0.tar.gz
cd antigravity-lead-codex-v2.2.0
bash scripts/install.sh --console-only --no-build
```

On Windows, verify `antigravity-lead-codex-v2.2.0.tar.gz` against `SHA256SUMS.txt` using `Get-FileHash -Algorithm SHA256`, extract with `tar.exe -xzf`, then run `.\scripts\install.ps1 --console-only --no-build`.

To also install `multi-agent-dispatch` (isolated Git worktree runner with parallel conflict checks) and `codex-auto-router` (brain–hand rules and guard hooks), replace `--console-only` with `--all` (requires Git and Python `>= 3.10`). Inspect the [Bash installer](scripts/install.sh) or [Windows installer](scripts/install.ps1) before running.

</details>

## What It Includes

- **Live steering and mid-turn Q&A**: Connects directly to local `codex app-server --stdio`, supports real-time Steer/Queue switching, handles `ask_brain` questions and command approvals in the side pane, and wakes the parent conversation automatically when a task finishes or blocks.
- **Inline diff review and safe finish**: Comment on specific diff lines, send revisions back to Codex, revert single files, or merge and open a PR for managed `agy-worker/*` branches behind explicit confirmation.
- **Narrow cockpit and 7-day overview**: Compact side pane with progress, context occupancy, cache hit alerts, quota ring, and workspace port cleanup; expands on wide panes to a 7-day trend dashboard with model usage and subagent topology.
- **Isolated worktrees and non-invasive defaults**: Warms isolated worktrees without polluting your repo or modifying global `~/.codex/config.toml`, with idle watchdogs, soft-timeout alerts, bilingual English/Chinese UI, and optional CU Bridge verification.

## Verification

Run `bash scripts/doctor.sh` on macOS/Linux or `.\scripts\doctor.ps1` on Windows to verify the local installation and MCP handshake.

[Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)
