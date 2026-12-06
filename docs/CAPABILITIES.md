# Capabilities and Safety Contract

Antigravity-Lead-Codex gives Google Antigravity a visual console for local Codex CLI/Desktop threads and managed `codex exec` worktrees. The Core console works alone; `multi-agent-dispatch`, `codex-auto-router`, and CU Bridge add managed execution, routing policy, and local UI verification.

## 1. Core and optional capabilities

### Core: `plugins/codex-console`

- Aggregate Codex CLI, Desktop, subagent, goal, queue, and managed-dispatch state without writing to Codex databases; surface per-thread context occupancy, cache-hit rate, cache-drop warnings, and 7-day overview analytics.
- Show locale-aware progress (sticky while scrolling), recent messages, reasoning, commands, tool calls, web-search items, file changes, and subagent relationships.
- Connect directly to the local official `codex app-server --stdio` control channel for real-time mid-turn steering (`Steer / Queue`) and interactive command, file-change, permission, and user-input approvals.
- Display the tighter remaining quota window, plan tier, and free reset credits, with live `codex app-server` refresh and a local rollout-cache fallback when live quota is unavailable.
- Pin, hide, settle, or rename threads locally; persist plugin-isolated execution defaults (`defaultModel`, `defaultEffort`, `fastMode`, `warmupMode`, `idleTimeoutSec`, `autoSortNeedsAttention`, `notifySound`) and collaboration bindings in `console.sqlite` without touching `~/.codex/config.toml`.
- Inspect registered Git workspaces, expand redacted inline diffs, add multi-file line-by-line review comments (send to Chat or back to Codex for rework), revert single files, and merge or open a PR for managed `agy-worker/*` branches behind explicit confirmation gates.
- Start ephemeral read-only questions, blocker diagnoses, adversarial reviews, or rescue plans; send through `codex queue --resume`, `codex exec resume`, `dispatch.py resume`, or live `app-server` steering; stop owned background operations and workspace-scoped orphan listening ports.
- For managed tasks, read `events.jsonl` incrementally with a cursor, run standard or adversarial read-only review, stop task processes, clean eligible worktrees (exempting `warmup.json` entries and safely detaching symlinks), and export a redacted diagnostics bundle.
- Open registered workspace files through Antigravity's file-view bridge, and preview the console offline in any browser via `dist/app.html?demo=1`.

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
| `open_codex_console` | UI entry point; no explicit visibility override | Open `aux_pane`/`global` UI and return a snapshot summary. Optional `tab` (`tasks`, `overview`, `subagents`, `collab`, `settings`), `threadId`, `query`. |
| `list_codex_tasks` | Model + App | Search/filter tasks with `query`, `project`, `status`, `onlyExec`, `includeSubagents`, and `limit` (1–200). |
| `get_codex_task_detail` | Model + App | Read one thread's goal, history, queue, operations, bindings, progress, live `app-server` bridge state, and Git inspection using `threadId`. |
| `ask_codex_readonly` | Model + App | Start an ephemeral read-only question, blocker diagnosis, adversarial review, or rescue plan using `threadId`, optional `prompt`, `preset` (`diagnose_blocker`, `adversarial_review`, `rescue_plan`, `custom`), `model`, `effort`, `serviceTier`, `idleTimeoutSec`, and `waitMs` (up to `25000`). |
| `send_codex_message` | Model + App | Send `message` to `threadId` in `queue`, `steer`, `resume`, `dispatch_resume`, or `readonly` mode. Supports `allowDuplicate`, `model`, `effort`, `serviceTier`, `idleTimeoutSec`, `network` (default `true`), and `waitMs`. |
| `spawn_codex_worker` | Model + App | Start `dispatch.py run` with `cwd`, `prompt`, structured handoff fields (`title`, `context`, `files`, `contract`, `verify`), optional `model`, `effort`, `serviceTier`, `warmupMode`, `warmupPaths`, `idleTimeoutSec`, `preset` (`default` or `rescue`), `taskId`, `difficulty`, `quality`, `isolation`, `network` (default `true`), `changeKey`, `goalTitle`, and `waitMs`. |
| `console_get_op` | Model + App | Inspect one background operation's status and output by `opId` (with optional `waitMs` up to `25000`). |
| `console_respond_approval` | Model + App | Submit `decision` (`accept`, `acceptForSession`, `decline`, `cancel`), `answer` (`ask_brain`), or `answers` (`userInput`) for a pending interaction on `threadId`. |
| `console_stop_op` | Model + App | Stop the process group owned by background `opId`, with optional `reason`. |
| `manage_collab_binding` | Model + App | `list`, `upsert`, `delete`, or `log_message` for Change/Goal-to-thread/task bindings. Inputs include `id`, `changeKey`, `goalTitle`, `threadId`, `taskId`, `ownerRole`, `status`, `repoPath`, `branch`, `notes`, `messageContent`, and `author` as required by the action. |
| `console_ui_prefs` | Model + App | `get`, `save`, or `reset` plugin-local preferences: `locale`, `uiStyle`, `catEnabled`, `catLinkTaskStatus`, `progressCardEnabled`, `traceDisplayMode`, `autoCheckUpdates`, `defaultModel`, `defaultEffort`, `fastMode`, `warmupMode`, `idleTimeoutSec`, `notifySound`, and `autoSortNeedsAttention`. |

### Console MCP server: app-only polling, live bridge, and local state

| Tool | Visibility | Purpose and principal inputs |
| --- | --- | --- |
| `console_snapshot` | App | Return tasks (with telemetry and active `liveBridge` state), 7-day `analytics`, managed agents, bindings, recent operations, health, quota, preferences, cached update status, Codex environment, and runtime state. Optional `limit` is 10–250. |
| `console_refresh_quota` | App | Refresh live Codex quota windows, plan tier, and reset credits metadata. |
| `console_check_update` | App | Check GitHub Releases for a newer version (cached for 6 hours unless `force: true`; honors `autoCheckUpdates` for silent checks). |
| `console_apply_update` | App | Download the latest GitHub Release archive, verify `SHA256SUMS.txt` and archive paths/symlinks, update installed components (`codex-console` and installed companion router/skill) with rollback, and trigger live MCP hot-reload (deferred when active managed tasks or live turns are running). |
| `console_toggle_pin` | App | Update `threadId` with optional `pinned`, `hidden`, `settled` (stops owned active runs and clears blocked alerts without modifying Codex databases), and `customTitle`. |
| `console_git_inspect` | App | Inspect a registered workspace by full `threadId` or matching `cwd`; include redacted inline patches. Optional `maxFiles` is 1–200 and `maxPatchBytes` is 1–131072. |
| `console_start_interactive` | App | Start or resume a live bidirectional `codex app-server --stdio` turn with optional `threadId`, `cwd`, `prompt`, `model`, `effort`, `serviceTier`, `approvalPolicy`, and `sandbox`. |
| `console_steer_turn` | App | Inject a mid-turn steering instruction (`input`) into an active `app-server` turn for `threadId` using `expectedTurnId`. |
| `console_interrupt_turn` | App | Interrupt an active bidirectional `app-server` turn for `threadId`. |

### Console MCP server: managed action tools

All managed action tools below are **App-only** and operate on a full registered thread/task ID unless noted.

| Tool | Purpose |
| --- | --- |
| `console_diff` | Return bounded, redacted per-file patches for the registered managed workspace; accepts `threadId`, optional `maxFiles`, `maxPatchBytes`, `summaryOnly`, and `filePath`. |
| `console_stop` | Stop Console-owned operations or interrupt an active `app-server` turn matching the selected `threadId`/linked dispatch task. It does not claim ownership of an unrelated process. |
| `console_clean_worktree` | Remove an eligible managed worktree and its `agy-worker/<task-id>` branch after path, branch, active-operation, dirty/ignored-file (exempting `warmup.json` entries and safely detaching symlinks/junctions), and merge checks. `confirmUnmerged: true` / `confirmDirty: true` required as applicable. |
| `console_review` | Start `dispatch.py review --approval-policy never` (`mode`: `standard` or `adversarial`, plus optional `model`, `effort`, `serviceTier`, `idleTimeoutSec`) for the registered workspace and return its background operation. |
| `console_events` | Read a cursor-delimited page from the managed run's `events.jsonl`; accepts `threadId` and optional `cursor` (`offset`, `stamp`, `skipping`), and returns reset/has-more metadata. |
| `console_diagnostics` | Return a redacted JSON diagnostics bundle containing platform/Node/Codex versions, schema health flags, recent failure summaries, UI preferences, and concurrency configuration. No arguments. |
| `console_revert_file` | Revert a tracked file or safely remove an untracked file strictly inside the registered workspace. Requires `confirmRevert: true` and rejects traversal/symlink escapes. |
| `console_merge_branch` | Merge a managed `agy-worker/<task-id>` branch into the main repository with `git merge --no-ff`. Requires `confirmMerge: true` and a clean main repository. |
| `console_create_pr` | Push a managed `agy-worker/<task-id>` branch to `origin` and open a GitHub PR via local `gh pr create`. Requires `confirmPushPr: true`. |
| `console_list_ports` | Enumerate local TCP listening processes whose working directory or command line belongs strictly to the registered workspace of `threadId`. |
| `console_stop_port` | Terminate a verified workspace-owned listening process by `pid`. Requires `confirmStop: true` and re-verifies workspace ownership before signaling. |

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

## 3. Orchestration, reactive wakeup, and safety boundaries

The normative collaboration rules are `plugins/codex-auto-router/rules/AGENTS.md`; `plugins/codex-auto-router/hooks.json` enables the hook through `node "${PLUGIN_ROOT}/hooks/run_hook.mjs"`. `skills/multi-agent-dispatch/scripts/dispatch.py` and the Console runner enforce workspace and secret boundaries at execution time.

| Rule | Required behavior |
| --- | --- |
| **1. Direct dispatch & reactive wakeup** | Once user requirements are aligned, launch `dispatch.py` (`run`, `batch`, `resume`, `reply`, `review`) via `run_command` (`WaitMsBeforeAsync: 500`) without pausing for pre-dispatch approval; partition parallel tasks along non-overlapping `--files` boundaries and pass structured handoff fields (`--title`, `--context`, `--files`, `--contract`, `--verify`). |
| **2. Mid-turn `waiting_brain` escalation** | Answer technical/context questions (`ask_brain`, `userInput`) and routine workspace approvals directly via `dispatch.py reply`; escalate to the user ONLY on redlines or genuine product-direction ambiguity. |
| **3. Explicit delegation** | When asked to delegate to Codex, perform at most three lightweight read-only checks. Report an unavailable route and offer host takeover or Codex integration repair; do not silently substitute another executor. |
| **4. Remote push** | Local branch merges may proceed automatically once tests pass and a heterogeneous `dispatch.py review` cross-review succeeds with zero blocking issues; obtain explicit approval before pushing to a remote repository (`git push`, enforced via `force_ask`) or deploying to production. |

Additional invariants:

- Managed `workspace-write` tasks enable networking by default (`--no-network` disables it, e.g. for `read-only` and `cu-recover` repairs). Filesystem isolation is never relaxed to `danger-full-access`.
- Writable `--isolation auto` fails outside a Git repository with a `HEAD`. It never silently changes to inplace modification; the user must explicitly select `--isolation inplace`.
- The approval policy is controlled and recorded: `on-request`, `on-failure` (default), or an explicit `never`.
- Child environments are built from minimal allowlists (`build_exec_env()`). Unrelated host credentials are stripped; additional environment names require `AGY_ALLOWED_ENV_VARS`.
- Console and dispatcher Git invocations disable `core.fsmonitor`; diff paths also disable external diff and textconv handlers. Workspace readers enforce physical path boundaries and redact sensitive content.
- Operations have finite default timeouts and process-group/tree cleanup. The Console defaults to four concurrent managed operations; `console_stop_op` and `console_stop` expose explicit cancellation.

The hook auto-allows pure, unchained dispatcher invocations (`run`, `batch`, `resume`, `reply`, `review`, `status`, `health`, `cleanup`, `prune`, `cu-recover`) through a trusted absolute Python interpreter path and configured script, and forces confirmation (`force_ask`) on remote Git pushes (`git push`); unsafe syntax, unknown commands, forbidden sandbox flags, missing batch manifests, and malformed input defer to standard approval.

## 4. Localization, review, observability, and diagnostics

- **English-first, hot-switchable Chinese:** `shared/i18n.mjs` defines `en` as the default and provides the built-in `zh-CN` catalog. `console_ui_prefs` persists `locale` in `ui_prefs`; the Settings selector updates UI text, dates, progress summaries, quota labels, and pixel-cat text without a plugin reinstall. `tests/test-wave3-i18n-guard.mjs` rejects unlocalized Chinese in the governed source surface.
- **Inline Diff, Line Comments & Gated Finish:** `console_git_inspect`/`console_diff` return bounded, redacted `-U3` patches for registered workspaces. Users can add line-by-line review comments and send them to Chat or directly back to Codex for rework, revert single files (`confirmRevert: true`), and merge (`confirmMerge: true`) or create a PR (`confirmPushPr: true`) for managed `agy-worker/*` branches behind explicit confirmation dialogs.
- **Live Bidirectional Control & Incremental Events:** `server/app-server-bridge.mjs` connects lazily to the local official `codex app-server --stdio` channel (using the allowlisted `buildExecEnv()` with zero proxy or credential handling) to power mid-turn `turn/steer`, interactive approvals/user-input responses, live plan updates, and real-time token telemetry. For batch/worktree `dispatch.py` runs, `console_events` reads `events.jsonl` incrementally with a validated cursor.
- **Redacted diagnostics:** the Settings export uses `console_diagnostics` and host file download when supported, otherwise an in-app JSON copy view. It reports health/failure metadata rather than prompts, operation output, CU evidence payloads, or credentials.
- **Verified release updates:** the top Settings card checks GitHub Releases automatically at most once every 6 hours (controlled by `autoCheckUpdates`, persisted in `console.sqlite`), illuminates a badge on the Settings tab when a newer release exists, installs verified updates only on explicit user action via `console_apply_update` (SHA-256 check, archive traversal/symlink audit, staged rollback), and defers MCP hot-reload whenever active managed operations or live turns are in progress.

## 5. Dispatcher command surface

`dispatch.py` targets Codex only. The public commands and execution-affecting options are:

| Command | Options relevant to safe use |
| --- | --- |
| `run` | `--cwd`, `--prompt` (or `--brief-file`), structured handoff options (`--title`, `--context`, `--files`, `--contract`, `--verify`), `--difficulty`, `--quality`, `--model`, `--effort`, `--service-tier` (`auto`, `standard`, `fast`, `priority`, `flex`), `--sandbox`, `--network` / `--no-network`, `--approval-policy`, `--isolation`, `--warmup-mode` (`auto`, `copy`, `symlink`, `off`), `--warmup-paths`, `--timeout`, `--idle-timeout`, `--task-id`, `--result-file`, `--cu`, `--dry-run`. |
| `batch` | `--manifest`, `--cwd`, `--quality`, `--network` / `--no-network`, `--approval-policy`, `--max-concurrency`, `--timeout`, `--dry-run`. Validates non-overlapping `files` ownership across parallel writable items. |
| `resume` | `--task-id`/`--session-id`, `--cwd`, required `--prompt`, routing/sandbox options, `--service-tier`, `--network` or `--no-network`, `--approval-policy`, `--timeout`, `--idle-timeout`, `--result-file`, `--cu-repair`, `--dry-run`. |
| `reply` | `--task-id`/`--session-id`, `--request-id`, `--answer`, `--decision` (`accept`, `acceptForSession`, `decline`, `cancel`), `--steer`, `--timeout`, `--idle-timeout`, `--result-file`. |
| `review` | `--task-id`, `--cwd`, routing options, `--service-tier`, `--adversarial`, `--approval-policy`, `--base`, `--uncommitted`, `--prompt`, `--timeout`, `--idle-timeout`, `--dry-run`. |
| `status` | Optional `--task-id`. |
| `health` | Check local Codex CLI, Git, Node, model cache, and report-schema readiness. |
| `cleanup` | Required `--task-id`; optional `--delete-branch` and `--force`. |
| `prune` | Optional `--max-tasks` and `--retention-days`. |
| `cu-recover` | Positional `task_id` and `repair_id`; used by CU Host recovery. |

From a source checkout, use `python skills/multi-agent-dispatch/scripts/dispatch.py <command> --help` (or the corresponding installed script path/Python launcher) for the complete parser-generated option list. Architecture and storage details are in [Architecture](./ARCHITECTURE.md); CU trust boundaries are in [CU Bridge](./CU_BRIDGE.md).
