# Install, Doctor, and Troubleshooting

Use the native wrapper for the current OS. Both wrappers run the repository's Node-based implementation; native Windows does not require Bash.

```bash
# macOS / Linux, from the repository root
bash scripts/doctor.sh

# Windows PowerShell, from the repository root
.\scripts\doctor.ps1

# Direct cross-platform entry point (requires a compatible Node on PATH)
node scripts/doctor.mjs
```

Doctor checks the **installed** plugin under `GEMINI_CONFIG_DIR` (default `~/.gemini/config`), not merely the source checkout.

## 1. Installation modes and flags

### Core-only installation

```bash
# macOS / Linux
bash scripts/install.sh --console-only
```

```powershell
# Windows
.\scripts\install.ps1 --console-only
```

This installs only `plugins/codex-console`. It requires Node.js 22.5+ with working `node:sqlite` and npm. Python, Git, `codex-auto-router`, and `multi-agent-dispatch` are not required to install or start the console. Codex CLI and an initialized Codex state database are still needed for useful Codex operations.

### Full installation

```bash
bash scripts/install.sh --all
```

```powershell
.\scripts\install.ps1 --all
```

`--all` is the default and installs `codex-console`, `codex-auto-router`, and `multi-agent-dispatch`. It additionally requires Python 3.10+ and Git. Codex CLI absence is a warning during installation, but dispatch and diagnosis need a working Codex binary and account/session.

### Shared options

| Option | Actual behavior |
| --- | --- |
| `--all` | Install all three components; default. |
| `--console-only` | Install only the console; do not require or install the dispatcher/router. |
| `--no-build` | Reuse an existing prebuilt `dist/app.html` and run `npm ci --omit=dev --no-audit --no-fund`. It **does not make installation offline** and does not vendor production dependencies. If the prebuilt file is absent, installation falls back to the normal dependency install and UI build. |
| `--uninstall` | Remove installed console/router/skill files while preserving persistent plugin SQLite data. |
| `-y`, `--yes` | Accepted for non-interactive automation. |
| `-h`, `--help` | Print the installer options. |

`scripts/install.sh` also accepts `--ref <branch-or-tag>` when downloaded and run remotely. The PowerShell wrapper delegates to local `scripts/install.mjs` and does not implement remote download or `--ref`.

On macOS/Linux, the installer sends an optional Antigravity MCP hot-reload CSRF header through `curl -K -` stdin, not process arguments. On Windows, `install.mjs` uses an in-process HTTP request with the same token in headers. If hot reload is unavailable, reopen the console or restart Antigravity.

## 2. What Doctor checks

`scripts/doctor.mjs` is the shared Windows implementation and direct cross-platform entry point. `scripts/doctor.sh` is the macOS/Linux implementation with equivalent environment, installation, and handshake checks plus standard Unix executable discovery.

| Check | Pass/warning behavior |
| --- | --- |
| OS/architecture | Reports the current platform. |
| Node.js | Requires 22.5+ and executes a real `node:sqlite` import, adding `--experimental-sqlite` for Node 22.5–22.12. Failure is fatal. |
| Python | Finds Python 3.10+ (`python`, `py -3`, or `python3` as appropriate). Missing Python is a warning because console-only installations do not need it. |
| Git | Checks `git -c core.fsmonitor=false --version`. Missing Git is a warning in Doctor but prevents worktree dispatch and causes full installation to fail. |
| Codex CLI | Runs `codex --version` through the native command resolution path. Absence is a warning, not proof that an authenticated Codex session works. |
| Codex state DB | Checks for `${CODEX_HOME}/state_5.sqlite` (default `~/.codex/state_5.sqlite`). Absence is a warning with a remediation hint. |
| Installed files | Requires installed `codex-console/plugin.json`, `dist/app.html`, and `bin/boot.mjs`; missing console files are fatal. Router and dispatcher absence is a warning valid for `--console-only`. |
| Version consistency | The live handshake compares MCP `serverInfo.version` with the installed console `package.json`. For repository-wide version checks, run `node scripts/check-version.mjs` separately. |
| MCP stdio handshake | When the installed launcher and `node_modules` are present, starts `bin/boot.mjs` and performs real JSON-RPC `initialize`, `notifications/initialized`, `tools/list`, and `resources/read`. It verifies tools/resources capabilities, `codex-console` identity, the `open_codex_console` UI resource URI, and a non-trivial `text/html;profile=mcp-app` HTML document. Failure is fatal. |

The summary reports `PASS`, `WARN`, and `FAIL`; any `FAIL` produces a nonzero exit status. A warning does not fail Doctor. If dependencies are absent, reinstall before treating a skipped handshake as validation.

### Schema compatibility is a runtime health check

Doctor checks that `state_5.sqlite` exists; it does **not** claim to validate every Codex table/column. The running Console performs schema probes and exposes `schemaWarning` / `dbError` in snapshots and health details. Use the Console warning banner and redacted diagnostics export to identify an incompatible or unreadable schema. A zero-task result accompanied by either field is not a healthy empty state.

### Standalone MCP handshake

From the repository root, pass an installed or source-tree launcher explicitly:

```bash
node --no-warnings scripts/verify-mcp-handshake.mjs \
  plugins/codex-console/bin/boot.mjs \
  --expected-version 2.1.0
```

```powershell
node --no-warnings scripts/verify-mcp-handshake.mjs `
  plugins/codex-console/bin/boot.mjs `
  --expected-version 2.1.0
```

Optional flags are `--data-dir <dir>` and `--timeout-ms <milliseconds>`. Without `--data-dir`, the verifier creates and removes a temporary data directory. The launcher may also be `server/index.mjs` or, on Unix, `bin/run-server.sh`.

## 3. Troubleshooting

### `Node.js >= 22.5 with built-in node:sqlite not found`

Install a current Node 22+ runtime, for example with `nvm install 22`, `fnm install 22`, `brew install node@22`, or `winget install OpenJS.NodeJS.LTS`. Ensure the same runtime supplies npm.

The MCP host must be able to start `node`. `bin/boot.mjs` can discover common nvm/fnm/Volta/asdf/Homebrew/Windows locations; set `CODEX_CONSOLE_NODE_BIN` to a compatible Node executable if discovery fails. Node 22.5–22.12 is supported through the launcher's automatic `--experimental-sqlite` flag. The PowerShell wrappers themselves invoke the first `node` on `PATH`, so fix `PATH` or invoke the scripts with the compatible runtime if that first binary is too old.

### The console is missing from Antigravity's `+` menu

1. Confirm installed `plugins/codex-console/plugin.json`, `mcp_config.json`, `bin/boot.mjs`, `dist/app.html`, and production `node_modules` exist under `GEMINI_CONFIG_DIR`.
2. In Antigravity Customizations/MCP Servers, enable `codex-console` and check the `codex-console_codex_console` process.
3. Run the native Doctor command and inspect any handshake failure.
4. Reopen Antigravity if installation-time hot reload was unavailable.

### The side pane still shows an old UI or asks to restart after updating

Closing and reopening the **Antigravity Lead Codex** side-pane tab only refreshes the loaded frontend HTML (`dist/app.html`); it does **not** restart the background MCP server process (`codex-console_codex_console`). To load a newly installed backend version, restart `codex-console_codex_console` in Antigravity's **MCP Servers** settings, toggle **codex-console** off and back on in **Plugins / Customizations**, or restart Antigravity. For UI-only source development, rebuild with `npm run build:ui` in `plugins/codex-console` and verify that `dist/app.html` changed.

### `Codex state DB not found`, no tasks, or a schema warning

Start Codex Desktop or run Codex CLI once so it initializes local state. If Codex uses a custom state directory, set `CODEX_HOME` before starting the MCP server.

If the DB exists but the Console reports `schemaWarning` or `dbError`, do not clear or edit Codex SQLite files. Export the redacted diagnostics bundle, record the installed Codex/Console versions, and check for a Codex schema change. The Console uses read-only connections; compatibility must be fixed in its queries rather than by modifying the Codex database.

### Codex CLI is unavailable, offline, or quota-limited

- Confirm `codex --version` works in the same OS user/session as Antigravity. On Windows, managed execution expects a native `.exe`; do not point `CODEX_BIN` at an npm `.cmd`/`.bat` wrapper.
- Complete Codex authentication outside the headless worker if interactive login is required. Host credentials are deliberately not forwarded through arbitrary environment variables.
- The quota ring is informational: it uses `codex app-server` when available and recent rollout data as fallback. An unavailable quota display does not itself prove that execution is offline.
- For `usage_limited`, `budget_limited`, or network errors, inspect the task/operation error and quota windows. Resume after access or quota is restored; do not bypass the explicit network approval gate.

### A queued message does not resume an exited CLI task

`codex queue --resume` depends on Codex's local queue/daemon path. For an exited `codex exec` session, select **Resume** (`codex exec resume`). For a linked managed worktree task, select **Dispatch Resume** (`dispatch.py resume`). Dispatch resume requires the stored task/session binding.

### Windows paths or executable overrides fail

Use an absolute native path for `cwd`, `CODEX_BIN`, `PYTHON_BIN`, or `AGY_DISPATCH_SCRIPT`. Avoid relying on Bash-style paths in native PowerShell. Console path checks resolve physical paths, case aliases, and Windows 8.3 short names while rejecting symlink escapes. Dispatcher Windows binary validation accepts native `.exe` files; Console rejects batch wrappers where argument forwarding would be unsafe.

### An operation times out, cannot start, or needs to stop

The Console limits concurrent managed operations (default four) and applies finite default timeouts. Wait for an operation to finish or use **Stop**; model callers can use `console_stop_op` with its operation ID. A stop/timeout terminates the owned process group/tree and records the resulting status. After an MCP server restart, previously running records are marked interrupted rather than left falsely running.

### Worktree cleanup is blocked

Stop the task first. **Clean Worktree** refuses unknown paths, unexpected branches, active operations, dirty/ignored/untracked content, and other unsafe states. An unmerged but otherwise clean branch requires explicit `confirmUnmerged` confirmation in the app action.

For dispatcher-managed state, inspect `dispatch.py status --task-id <task-id>` first. `dispatch.py cleanup --task-id <task-id>` removes the managed worktree; `--delete-branch` also requests branch deletion. If branch deletion fails, the task can be `partial_cleaned`; preserve and inspect that branch instead of using `--force` unless discarding it is intentional.

### CU Bridge is unavailable or waits for a user

CU worker access requires a valid `CODEX_CU_CONFIG`, an authorized task scope, a managed `dispatch.py run --cu` worktree, and a live task/run grant. Browser verification is limited to configured loopback origins/paths; desktop verification is limited to the configured app ID.

`waiting_user` is intentional for login, 2FA, payment, interaction, and irreversible steps. Complete the sensitive action through the operator handoff and use its short-lived confirmation receipt; do not inject operator credentials into the Worker. See [CU Bridge](./CU_BRIDGE.md) for evidence and repair semantics.
