# Antigravity Lead Codex — Install Skill

Never edit `~/.codex/config.toml`. Need `node>=22.5`, `npm` (`--all`: `git`, `python3>=3.10`).
Scope: `--console-only` (default) or `--all` (adds dispatcher + router).

- Remote: `curl -fsSL https://raw.githubusercontent.com/Koala973/antigravity-lead-codex/main/scripts/install.sh | bash -s -- --console-only`
- Local Unix: `bash scripts/install.sh --console-only`
- Windows: `.\scripts\install.ps1 --console-only`
- Doctor + MCP: `node scripts/doctor.mjs`

Verify `doctor` exits `0` (`node:sqlite` + MCP handshake).
Open **Antigravity Lead Codex** via `+` (`codex login` if needed).
