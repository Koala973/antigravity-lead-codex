# Architecture

Antigravity-Lead-Codex connects Google Antigravity (planning and acceptance) with local OpenAI Codex CLI execution. The repository has a standalone core and optional execution add-ons; the console does not require the router or dispatcher merely to start.

## 1. Product layers

| Layer | Component | Responsibility |
| --- | --- | --- |
| **Core** | `plugins/codex-console` | Antigravity MCP App, read-only Codex thread/history aggregation, quota display, inline diffs, managed-operation controls, diagnostics, preferences, collaboration bindings, and the CU Host tools. Install independently with `scripts/install.sh --console-only` or `scripts/install.ps1 --console-only`. |
| **Optional execution** | `skills/multi-agent-dispatch/scripts/dispatch.py` | Codex-only Python 3.10+ dispatcher for isolated Git worktrees, resume/review/cleanup, structured run reports, retention, and optional CU worker setup. Git and Python are required for this layer, not for console startup. |
| **Optional policy** | `plugins/codex-auto-router` | English `rules/AGENTS.md` collaboration policy plus the enabled, CWD-independent `PreToolUse` hook in `hooks/run_hook.mjs` and `hooks/allow_dispatch.py`. |
| **Optional verification** | **CU Bridge** | Task-scoped local UI verification and bounded repair. Host code lives in `server/cu-host.mjs`; a separate `server/cu-worker.mjs` stdio proxy exposes only worker-safe tools. The loopback relay and worker grants activate only when `CODEX_CU_CONFIG` and a matching `dispatch.py run --cu` scope are configured. |

See [Capabilities](./CAPABILITIES.md) for the complete MCP surface and [CU Bridge](./CU_BRIDGE.md) for its trust and state model.

## 2. Cross-platform boot and MCP App runtime

`plugins/codex-console/mcp_config.json` starts the server without a shell script:

```text
node ${PLUGIN_ROOT}/bin/boot.mjs --data-dir ${PLUGIN_DATA}
```

`bin/boot.mjs`:

- Requires Node.js **22.5 or newer** and verifies that `node:sqlite` actually loads.
- Re-executes Node **22.5–22.12** with `--no-warnings --experimental-sqlite`; Node 22.13+ and later majors do not need the SQLite flag.
- Can start under an older system Node, then locate a compatible runtime through `CODEX_CONSOLE_NODE_BIN`, `PATH`, and standard nvm/fnm/Volta/asdf/Homebrew/Windows installation locations.
- Runs natively on Windows, macOS, and Linux. The configured path does not invoke `bash`; `bin/run-server.sh` remains only as a Unix compatibility launcher.

`server/index.mjs` exposes the `ui://codex-console/app.html` resource as `text/html;profile=mcp-app`. Vite and `vite-plugin-singlefile` produce the self-contained `dist/app.html`; the UI makes no external script, stylesheet, or CDN request. `open_codex_console` registers both Antigravity `aux_pane` and `global` entry points. Host-gated `app.sendMessage()` returns reviews and summaries to the current chat, while `com.google.antigravity/toggle-aux-pane` opens registered workspace files.

Tool visibility is explicit: ordinary orchestration tools use `model + app`, polling and managed workspace actions use `app`, and the CU Worker has its own MCP server rather than inheriting Host privileges. The exact inventory is maintained in [Capabilities](./CAPABILITIES.md#2-complete-mcp-tool-inventory).

## 3. Read paths and persistence

### Codex-owned databases: read-only, short-lived

`server/codex-store.mjs` opens `${CODEX_HOME}/state_5.sqlite` (default `~/.codex/state_5.sqlite`) with `readOnly: true`, a 2000 ms `busy_timeout`, and a `finally` close. It never writes to Codex state. Related read-only sources are:

| Source | Data used |
| --- | --- |
| `state_5.sqlite` | `threads`, optional `projects`, `project_roots`, and `thread_spawn_edges` |
| `goals_1.sqlite` | `thread_goals` for loaded thread IDs |
| `queue_1.sqlite` | `queued_items` for loaded thread IDs |
| `thread_history_1.sqlite` | `thread_turns` and `thread_items` for loaded thread IDs |
| Dispatch `state.json` and `runs/` | Managed task records, `events.jsonl`, and full `result.json` reports; default root `~/.local/state/multi-agent-dispatch`, overridable with `AGY_DISPATCH_STATE_DIR` |

The startup/snapshot schema probe checks required tables and columns. Incompatible state and query failures are returned explicitly as `schemaWarning` and `dbError`; they are not converted into a misleading empty task list. Snapshot ordering uses `COALESCE(updated_at_ms, updated_at * 1000)` when the newer column exists. Detail lookup resolves one exact ID or unambiguous prefix directly instead of loading a full snapshot. Model-catalog parsing and rollout quota scans use mtime-based caches; rollout scans also have a 15-second TTL.

### Plugin-owned `console.sqlite`: isolated WAL storage

The console creates `console.sqlite` under the configured `--data-dir` (normally `${PLUGIN_DATA}`), with WAL, a 3000 ms `busy_timeout`, and a private data-directory mode where POSIX permissions are supported. Dispatcher state/run files and CU evidence-provenance files are written with owner-only modes on POSIX. The console owns these tables:

| Table | Purpose |
| --- | --- |
| `ui_prefs` | Persisted `locale` (`en` by default, `zh-CN` optional), appearance, pixel-cat, progress-card, trace-display, and plugin-isolated execution defaults (`defaultModel`, `defaultEffort`, `fastMode`, `warmupMode`, `idleTimeoutSec`, `notifySound`, `autoSortNeedsAttention`) — never mutates `~/.codex/config.toml` |
| `thread_prefs` | Pins, hidden state, and custom titles |
| `console_ops` | Redacted operation audit/results, status, timing, metadata, and 60-second deduplication keys; stale running operations become `interrupted` on server restart |
| `collab_bindings`, `collab_messages` | Change/goal-to-thread/task bindings and handoff notes |
| `cu_requests`, `cu_evidence` | CU request/lease/repair state and typed evidence provenance; raw screenshot pixels, DOM/accessibility text, and console output are not retained |

Binding messages are batch-loaded rather than queried per binding, binding deletion is transactional, and completed `console_ops` rows are pruned by configurable age/count limits.

## 4. Execution, safety, and process ownership

### Policy is enforced below the hook

The auto-router hook (`run_hook.mjs` / `allow_dispatch.py`) auto-allows pure, unchained dispatcher invocations through a trusted absolute Python interpreter and configured script path, and forces human confirmation (`force_ask`) on remote Git pushes (`git push`). Malformed or unrecognized commands defer to standard approval.

`dispatch.py` and the Console runner enforce sandbox and secret boundaries at execution time:

- Managed `workspace-write` runs enable networking by default (`--no-network` disables it, e.g. for `read-only` tasks and `cu-recover` repairs). Filesystem isolation is never relaxed to `danger-full-access`.
- Structured handoff briefs (`title`, `context`, `files`, `contract`, `verify`) are persisted in `runs/<task_id>/brief.json` and `state.json` without writing temporary handoff files into user repositories; `batch` rejects overlapping `files` ownership across concurrent writable tasks.
- A writable `--isolation auto` task outside a Git repository with a `HEAD` fails closed. Direct modification requires explicit `--isolation inplace`; read-only auto tasks may run in place.
- `approval_policy` is restricted to `on-request`, `on-failure`, or `never` (dispatcher default `on-failure`) and is persisted in task records.
- `buildExecEnv()` in `server/runner.mjs` and `build_exec_env()` in `dispatch.py` construct minimal allowlisted environments instead of forwarding host secrets. Additional names require `AGY_ALLOWED_ENV_VARS`; CU credentials are passed only through their intended scoped channel. `CODEX_BIN`, `PYTHON_BIN`, and `AGY_DISPATCH_SCRIPT` overrides are validated.
- Operation text and metadata are redacted before persistence. Workspace diff/event readers restrict access to registered physical workspaces, reject unsafe links/files, redact sensitive content, and bound output sizes.

### Git and path confinement

`server/git-args.mjs` inserts `-c core.fsmonitor=false` for Console Git calls and adds `--no-ext-diff --no-textconv` to `diff`/`show`. `dispatch.py` likewise disables `core.fsmonitor` for Git commands and external diff/textconv for its diff-stat collection. Physical-path comparison in `server/path-utils.mjs` resolves existing aliases, including Windows 8.3 short names, applies Windows case-insensitive comparison, and preserves symlink boundaries.

### Managed lifetime and durable state

The Console runner registers each managed child by operation ID, uses detached process groups on POSIX and tree termination with `taskkill /T /F` on Windows, enforces bounded default timeouts, and admits at most four concurrent managed operations by default (`CODEX_CONSOLE_MAX_CONCURRENT_OPS`). `console_stop_op` stops a specific operation; app-only `console_stop` stops operations associated with a task. Server shutdown terminates owned processes and records interruption.

The dispatcher persists `status: "running"` before launching Codex, uses `fcntl` on POSIX and `msvcrt.locking` on Windows for the state lock, writes UTF-8 with replacement decoding for subprocess output, and terminates the process group/tree on timeout. Full structured results go to `result.json` and optionally `--result-file`, so the Console does not mistake its 250 KB in-memory stdout cap for a blocked task.

## 5. Read-only diagnosis, bidirectional control, and managed review

Read-only questions use an ephemeral Codex fork with `sandbox_mode="read-only"`, `approval_policy="never"`, network disabled, a finite timeout, an idle-output watchdog, and a private temporary output file. The original thread history is not appended to and the diagnostic sandbox cannot edit the workspace.

For live bidirectional sessions, `server/live-daemon.mjs` and `server/app-server-bridge.mjs` connect to the local official `codex app-server --stdio` binary with `buildExecEnv()` (zero credential exposure), enabling `experimentalApi: true` and dynamically injecting `ask_brain`. Both CLI background waiters (`dispatch.py run / batch / resume / reply`) and the Side Pane (`server/live-client.mjs`) share the same live control plane: routine workspace approvals auto-advance, while `ask_brain` questions, `requestUserInput`, and redline commands pause the live turn (`status: "waiting_brain"`) and wake Antigravity Brain immediately while staying visible and overrideable in the Side Pane.

Managed code review is separate: `console_review` invokes `dispatch.py review --approval-policy never` (supporting `--adversarial` and `--service-tier`) in a registered workspace. Inline diffs are assembled from redacted before/after content with three lines of context and per-line numbers for line-level commenting. Mutating workspace actions (`console_revert_file`, `console_merge_branch`, `console_create_pr`, `console_stop_port`) all enforce strict registered-workspace / managed-branch confinement plus explicit confirmation flags (`confirmRevert`, `confirmMerge`, `confirmPushPr`, `confirmStop`).

Worktree runs support fast dependency warmup (`warmup_worktree` in `dispatch.py`, macOS CoW `cp -cR` / Linux `--reflink` / safe symlink or junction), recording warmed paths in `runs/<task_id>/warmup.json` so dirty checks exempt them and cleanup safely unlinks symlinks without ever touching main repository files. `PluginUpdater` defers MCP hot-reload whenever active managed operations or bidirectional turns are running.

## 6. CU Bridge trust and repair flow

1. `dispatch.py run --cu` reserves a configured managed-worktree run, then obtains a short-lived, task/run-scoped worker token from the Host's loopback relay. The worker receives only the relay port and token.
2. The Worker proxy can request verification for an exact committed `HEAD`, query its own request, or cancel it. Browser targets are restricted to configured loopback origins/paths; desktop targets are restricted to the configured app ID.
3. Only the Console Host can claim/start/renew leases, resume a confirmed manual wait, or submit evidence. Evidence is bound to request, `HEAD`, capture phase, timestamp, and allowed step.
4. Login, 2FA, payment, interaction, and irreversible steps enter `waiting_user`; a separate operator credential supplies a short-lived, single-use confirmation receipt. No evidence is accepted for the paused phase.
5. A failed result can reserve at most two automatic repairs. Repair revalidates task/session/worktree/Git/target/permission identity and runs in the same worktree with `workspace-write`, `--no-network`, and `--approval-policy never`. Closing the Host control pipe cancels the repair process tree; durable results and locks distinguish active, completed, blocked, failed, and interrupted recovery.

The normative operational details are in [CU Bridge](./CU_BRIDGE.md).
