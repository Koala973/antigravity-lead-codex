# Antigravity Lead Codex — AI Agent Installation Skill

This document is a standardized installation, environment verification, and MCP handshake contract for AI coding agents (**Google Antigravity**, **OpenAI Codex**, **Claude Code**, etc.). Follow these steps verbatim without modifying unrelated user settings.

## Safety & Scope Contract

1. **Never modify global Codex config** (`~/.codex/config.toml`) or unrelated user plugins, credentials, or shell profiles.
2. **Verify prerequisites before writing files**: check `node >= 22.5` (with `node:sqlite`), `npm`, and `codex` CLI first.
3. **Use the repository's official installers** (`scripts/install.sh` on macOS/Linux or `scripts/install.ps1` / `scripts/install.mjs` on Windows).
4. **Confirm scope with the user** if uncertain:
   - `--console-only` *(recommended default)*: installs only `plugins/codex-console` (visual console, live steering & approvals, inline diff review, telemetry, overview dashboard).
   - `--all`: additionally installs `skills/multi-agent-dispatch` (isolated Git worktrees + CoW/symlink warmup + watchdogs) and `plugins/codex-auto-router` (safety hooks & routing rules). Requires `git` and `python3 >= 3.10`.

---

## Step 1: Pre-Flight Environment Check

Run a read-only check before downloading or installing anything:

```bash
node -v && npm -v
command -v codex && codex --version || echo "MISSING_CODEX"
command -v git && git --version || echo "MISSING_GIT"
command -v python3 && python3 --version || echo "MISSING_PYTHON3"
```

- If **Node.js < 22.5** is installed: stop and inform the user to install Node.js 22.5+ (e.g., via `nvm`, `fnm`, `volta`, or Homebrew).
- If **Codex CLI is missing**: install only after user confirmation:
  - macOS / Linux / Windows (npm): `npm install -g @openai/codex`
  - macOS (Homebrew): `brew install --cask codex`
  - Then ask the user to sign in interactively with `codex login` (never handle credentials on the user's behalf).

---

## Step 2: Install Antigravity Lead Codex

### macOS / Linux

Core console only (recommended):
```bash
curl -fsSL https://raw.githubusercontent.com/Koala973/antigravity-lead-codex/main/scripts/install.sh | bash -s -- --console-only
```

Full suite (console + worktree dispatcher + safety hook router):
```bash
curl -fsSL https://raw.githubusercontent.com/Koala973/antigravity-lead-codex/main/scripts/install.sh | bash -s -- --all
```

### Windows PowerShell

Core console only:
```powershell
& {
  $ErrorActionPreference = 'Stop'
  $src = Join-Path $env:TEMP ([guid]::NewGuid().ToString())
  New-Item -ItemType Directory -Path $src | Out-Null
  $archive = Join-Path $src 'source.tar.gz'
  irm 'https://github.com/Koala973/antigravity-lead-codex/archive/refs/heads/main.tar.gz' -OutFile $archive
  tar.exe -xzf $archive -C $src
  if ($LASTEXITCODE -ne 0) { throw 'Could not extract installer archive.' }
  & (Join-Path $src 'antigravity-lead-codex-main\scripts\install.ps1') --console-only
}
```
*(Replace `--console-only` with `--all` for the full suite.)*

---

## Step 3: Health Check & Live MCP Handshake Verification

From a local checkout or extracted directory, run the cross-platform doctor:

```bash
# macOS / Linux
node scripts/doctor.mjs

# Windows PowerShell
node .\scripts\doctor.mjs
```

Expected passing checks:
- `[PASS] Node.js with node:sqlite`
- `[PASS] Codex CLI` and readable `~/.codex/state_5.sqlite`
- `[PASS] codex-console plugin files intact` (`plugin.json`, `bin/boot.mjs`, `dist/app.html`)
- `[PASS] MCP stdio handshake (initialize + tools/list + resources/read) passed`

---

## Step 4: Final Report to the User

Once `doctor.mjs` exits `0`, tell the user concisely:
1. Which components were installed (`codex-console`, and optionally `multi-agent-dispatch` + `codex-auto-router`).
2. To open **Antigravity Lead Codex** from the right side-pane `+` menu (or global sidebar) in Google Antigravity.
3. If `codex` was not previously logged in, remind them to run `codex login` once and refresh the console.
