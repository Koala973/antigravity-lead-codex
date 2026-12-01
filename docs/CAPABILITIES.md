# Capabilities and Safety Contract

Antigravity-Lead-Codex gives Google Antigravity a visual console for local Codex CLI/Desktop threads and managed `codex exec` worktrees. The Core console works alone; `multi-agent-dispatch`, `codex-auto-router`, and CU Bridge add managed execution, routing policy, and local UI verification.

## 1. Core and optional capabilities

### Core: `plugins/codex-console`

- Aggregate Codex CLI, Desktop, subagent, goal, queue, and managed-dispatch state without writing to Codex databases.
- Show locale-aware progress, recent messages, reasoning, commands, tool calls, web-search items, file changes, and subagent relationships.
- Display the tighter remaining quota window, with live `codex app-server` refresh and a local rollout-cache fallback when live quota is unavailable.
- Pin, hide, or rename threads locally; persist settings and collaboration bindings in `console.sqlite`.
- Inspect registered Git workspaces, expand redacted inline diffs, select review material, and use **Send Review to Chat** when the host exposes `app.sendMessage()`.
- Start ephemeral read-only questions/diagnoses; send through `codex queue --resume`, `codex exec resume`, or `dispatch.py resume`; stop owned background operations.
- For managed tasks, read `events.jsonl` incrementally with a cursor, start read-only review, stop task processes, clean eligible worktrees, and export a redacted diagnostics bundle.
- Open registered workspace files through Antigravity's file-view bridge.

### Optional add-ons

| Add-on | Capabilities added |
| --- | --- |
| `skills/multi-agent-dispatch` | Codex-only `run`, `batch`, `resume`, `review`, `status`, `health`, `cleanup`, `prune`, and `cu-recover`; worktree/inplace isolation; smart/max/balanced model routing; structured JSON reports; bounded execution and retention. |
| `plugins/codex-auto-router` | Four collaboration approval gates and an enabled fail-safe `PreToolUse` hook for dispatcher and worker-branch commands. |
| CU Bridge | Host/Worker-separated local browser/desktop verification bound to a managed worktree and exact Git `HEAD`, sensitive-step handoff, typed evidence provenance, and at most two authorized repair rounds. |

## 2. Complete MCP tool inventory

Visibility below reflects the registered `_meta.ui.visibility` values. **Model + App** means `['model', 'app']`; **App** means `['app']`. The CU Host tools have no explicit visibility override but are registered only on the Console MCP server. CU Worker tools belong to a different stdio MCP server and are not registered on that Console server.

### Console MCP server: orchestration and UI entry point

| Tool | Visibility | Purpose and principal inputs |
| --- | --- | --- |
| `open_codex_console` | UI entry point; no explicit visibility override | Open `aux_pane`/`global` UI and return a snapshot summary. Optional `tab` (`tasks`, `subagents`, `collab`, `settings`), `threadId`, `query`. |
| `list_codex_tasks` | Model + App | Search/filter tasks with `query`, `project`, `status`, `onlyExec`, `includeSubagents`, and `limit` (1–200). |
| `get_codex_task_detail` | Model + App | Read one thread's goal, history, queue, operations, bindings, progress, and Git inspection using `threadId`. |
| `ask_codex_readonly` | Model + App | Start an ephemeral read-only question or blocker diagnosis using `threadId`, optional `prompt`, and `preset` (`diagnose_blocker` or `custom`). |
| `send_codex_message` | Model + App | Send `message` to `threadId` in `queue`, `resume`, `dispatch_resume`, or `readonly` mode. Supports `allowDuplicate`; network on dispatch resume requires `network` plus `networkApproved`. |
| `spawn_codex_worker` | Model + App | Start `dispatch.py run` with `cwd`, `prompt`, optional `model`, `taskId`, `difficulty`, `quality`, `isolation`, `changeKey`, and `goalTitle`. `network` requires `networkApproved`; `approvalPolicy` accepts `on-request`, `on-failure`, or `never`. |
| `console_stop_op` | Model + App | Stop the process group owned by background `opId`, with optional `reason`. |
| `manage_collab_binding` | Model + App | `list`, `upsert`, `delete`, or `log_message` for Change/Goal-to-thread/task bindings. Inputs include `id`, `changeKey`, `goalTitle`, `threadId`, `taskId`, `ownerRole`, `status`, `repoPath`, `branch`, `notes`, `messageContent`, and `author` as required by the action. |
| `console_ui_prefs` | Model + App | `get`, `save`, or `reset` preferences: `locale`, `uiStyle`, `catEnabled`, `catLinkTaskStatus`, `progressCardEnabled`, `traceDisplayMode`, and `autoCheckUpdates`. |

### Console MCP server: app-only polling and local state

| Tool | Visibility | Purpose and principal inputs |
| --- | --- | --- |
| `console_snapshot` | App | Return tasks, managed agents, bindings, recent operations, health, quota, preferences, cached update status, Codex environment, and runtime state. Optional `limit` is 10–250. |
| `console_refresh_quota` | App | Refresh live Codex quota windows and reset metadata. |
| `console_check_update` | App | Check GitHub Releases for a newer version (cached for 6 hours unless `force: true`; honors `autoCheckUpdates` for silent checks). |
| `console_apply_update` | App | Download the latest GitHub Release archive, verify `SHA256SUMS.txt` and archive paths/symlinks, update installed components (`codex-console` and installed companion router/skill) with rollback, and trigger live MCP hot-reload or guide restarting the plugin service. |
| `console_toggle_pin` | App | Update `threadId` with optional `pinned`, `hidden`, `settled` (stops owned active runs and clears blocked alerts without modifying Codex databases), and `customTitle`. |
| `console_get_op` | App | Poll one background operation by `opId`. |
| `console_git_inspect` | App | Inspect a registered workspace by full `threadId` or matching `cwd`; include redacted inline patches. Optional `maxFiles` is 1–200 and `maxPatchBytes` is 1–131072. |

### Console MCP server: six managed action tools

All six are **App-only** and operate on a full registered thread/task ID unless noted.

| Tool | Purpose |
| --- | --- |
| `console_diff` | Return bounded, redacted per-file patches for the registered managed workspace; accepts `threadId`, optional `maxFiles`, and `maxPatchBytes`. |
| `console_stop` | Stop Console-owned operations matching the selected `threadId`/linked dispatch task. It does not claim ownership of an unrelated process. |
| `console_clean_worktree` | Remove an eligible managed worktree and its `agy-worker/<task-id>` branch after path, branch, active-operation, dirty/ignored-file, and merge checks. `confirmUnmerged: true` is required for an unmerged branch. |
| `console_review` | Start `dispatch.py review --approval-policy never` for the registered workspace and return its background operation. |
| `console_events` | Read a cursor-delimited page from the managed run's `events.jsonl`; accepts `threadId` and optional `cursor` (`offset`, `stamp`, `skipping`), and returns reset/has-more metadata. |
| `console_diagnostics` | Return a redacted JSON diagnostics bundle containing platform/Node/Codex versions, schema health flags, recent failure summaries, UI preferences, and concurrency configuration. No arguments. |

### CU Bridge Host tools (Console MCP server only)

| Tool | Purpose |
| --- | --- |
| `cu_claim_pending` | Host-only `claim`, `start`, `renew`, or `resume_waiting`. Claim uses `leaseSeconds`; start/renew additionally bind `requestId`, `headSha`, and `leaseToken`; resume requires `requestId`, `headSha`, `confirmationReceipt`, and `leaseSeconds`. |
| `cu_submit_evidence` | Submit a leased `waiting_user`, `passed`, or `failed` result bound to `requestId`, `headSha`, and `leaseToken`. Pass/fail submissions require current-phase evidence; passing requires every assertion to be true, failure requires `failedStep` and `summary`, and a wait requires `step` plus a supported `reason`. |

### CU Bridge Worker tools (separate `cu-worker` stdio MCP server)

| Tool | Purpose |
| --- | --- |
| `cu_request_verify` | Request verification for the worker's authorized task using `headSha`, `targetType` (`browser` or `desktop`), optional `baseUrl`/`appId`, 1–20 `steps`, 1–20 `assertions`, and `idempotencyKey`. |
| `cu_get_status` | Read only the assigned task's request by `requestId`; a pending worker may finish as `blocked_waiting_cu`. |
| `cu_cancel_request` | Cancel the assigned task's outstanding request by `requestId`. |

Workers cannot claim requests, submit evidence, mint credentials, or confirm manual handoffs. Host tools cannot be reached through the Worker proxy.

## 3. Approval and execution policy

The normative collaboration rules are `plugins/codex-auto-router/rules/AGENTS.md`; `plugins/codex-auto-router/hooks.json` enables the hook through `node "${PLUGIN_ROOT}/hooks/run_hook.mjs"`. `skills/multi-agent-dispatch/scripts/dispatch.py` and the Console runner enforce the critical checks again at execution time.

| Gate | Required behavior |
| --- | --- |
| **1. Dispatch plan** | Before delegation, state `cwd`, isolation, network, difficulty, quality, and acceptance criteria in 3–6 lines. Wait unless the user explicitly requests direct execution of an offline Tier 1 task. |
| **2. Network and external writes** | Explicit approval is required for network access, package installation, and writes to remote Git, documents, messages, databases, or production services. “Run directly” does not waive this gate. Use `--network --network-approved`, or `network: true` with `networkApproved: true`, only after approval. |
| **3. Explicit delegation** | When asked to delegate to Codex, perform at most three lightweight read-only checks. Report an unavailable route and offer host takeover or Codex integration repair; do not silently substitute another executor. |
| **4. Merge and push** | Obtain explicit approval before merging/cherry-picking an `agy-worker/*` branch or pushing remotely. |

Additional invariants:

- `dispatch.py run`, every `batch` manifest item, and `resume` enforce network approval. Resume defaults to offline even if the original task used the network.
- Network requires `workspace-write`; filesystem isolation is not relaxed to `danger-full-access` by the dispatcher.
- Writable `--isolation auto` fails outside a Git repository with a `HEAD`. It never silently changes to inplace modification; the user must explicitly select `--isolation inplace`.
- The approval policy is controlled and recorded: `on-request`, `on-failure` (default), or an explicit `never`.
- Child environments are built from minimal allowlists. Unrelated host credentials are not inherited; additional environment names require `AGY_ALLOWED_ENV_VARS`.
- Console and dispatcher Git invocations disable `core.fsmonitor`; diff paths also disable external diff and textconv handlers. Workspace readers enforce physical path boundaries and redact sensitive content.
- Operations have finite default timeouts and process-group/tree cleanup. The Console defaults to four concurrent managed operations; `console_stop_op` and `console_stop` expose explicit cancellation.

The hook auto-allows only an unchained offline dispatcher invocation through the current Python interpreter and configured script. Network flags/manifests and worker-branch merges force confirmation; unsafe syntax, unknown commands, forbidden sandbox flags, and malformed input defer to standard approval.

## 4. Localization, review, observability, and diagnostics

- **English-first, hot-switchable Chinese:** `shared/i18n.mjs` defines `en` as the default and provides the built-in `zh-CN` catalog. `console_ui_prefs` persists `locale` in `ui_prefs`; the Settings selector updates UI text, dates, progress summaries, quota labels, and pixel-cat text without a plugin reinstall. `tests/test-wave3-i18n-guard.mjs` rejects unlocalized Chinese in the governed source surface.
- **Inline Diff and Send Review to Chat:** `console_git_inspect`/`console_diff` return bounded, redacted `-U3` patches for registered workspaces. The Changes view highlights additions/removals and can send selected review content to the current chat when host messaging is available.
- **Incremental managed events:** `console_events` reads new `events.jsonl` records using a validated cursor, detects truncation/replacement, limits page/event sizes, and redacts event text. The UI polls this endpoint for running managed tasks; it is not a Codex `app-server` steering channel.
- **Redacted diagnostics:** the Settings export uses `console_diagnostics` and host file download when supported, otherwise an in-app JSON copy view. It reports health/failure metadata rather than prompts, operation output, CU evidence payloads, or credentials.
- **Verified release updates:** the top Settings card checks GitHub Releases automatically at most once every 6 hours (controlled by `autoCheckUpdates`, persisted in `console.sqlite`), illuminates a badge on the Settings tab when a newer release exists, and installs verified updates only on explicit user action via `console_apply_update` (SHA-256 check, archive traversal/symlink audit, staged rollback, and MCP service reload prompt).

## 5. Dispatcher command surface

`dispatch.py` targets Codex only. The public commands and execution-affecting options are:

| Command | Options relevant to safe use |
| --- | --- |
| `run` | `--cwd`, required `--prompt`, `--difficulty`, `--quality`, `--model`, `--effort`, `--sandbox`, `--network`, `--network-approved`, `--approval-policy`, `--isolation`, `--timeout`, `--task-id`, `--result-file`, `--cu`, `--dry-run` (plus routing flags shown by `--help`). |
| `batch` | `--manifest`, `--cwd`, `--quality`, `--network`, `--network-approved`, `--approval-policy`, `--max-concurrency`, `--timeout`, `--dry-run`. Each manifest item is validated independently. |
| `resume` | `--task-id`/`--session-id`, `--cwd`, required `--prompt`, routing/sandbox options, `--network` or `--no-network`, `--network-approved`, `--approval-policy`, `--timeout`, `--result-file`, `--cu-repair`, `--dry-run`. |
| `review` | `--task-id`, `--cwd`, routing options, `--approval-policy`, `--base`, `--uncommitted`, `--prompt`, `--timeout`, `--dry-run`. |
| `status` | Optional `--task-id`. |
| `health` | Check local Codex CLI, Git, Node, model cache, and report-schema readiness. |
| `cleanup` | Required `--task-id`; optional `--delete-branch` and `--force`. |
| `prune` | Optional `--max-tasks` and `--retention-days`. |
| `cu-recover` | Positional `task_id` and `repair_id`; used by CU Host recovery. |

From a source checkout, use `python skills/multi-agent-dispatch/scripts/dispatch.py <command> --help` (or the corresponding installed script path/Python launcher) for the complete parser-generated option list. Architecture and storage details are in [Architecture](./ARCHITECTURE.md); CU trust boundaries are in [CU Bridge](./CU_BRIDGE.md).
