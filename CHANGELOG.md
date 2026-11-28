# Changelog

All notable changes to **antigravity-lead-codex** will be documented in this file.

## [2.0.0] - Unreleased

### Wave 1 — CI, Release, and Version Integrity
- **Activated GitHub Actions CI and Release:** Moved the executable workflows to `.github/workflows/ci.yml` and `.github/workflows/release.yml` with explicit permissions, concurrency, and timeouts. CI checks versions, privacy/secrets, shell/Python/JavaScript syntax, the built UI bundle, all Node/Python test suites, and real temporary-directory installs on Linux, macOS, and Windows across Node 22/24 and Python 3.10/3.12.
- **Verified real installation and MCP protocol behavior:** Both `--all` and `--console-only` installations run Doctor plus `scripts/verify-mcp-handshake.mjs`, exercising stdio `initialize`, `notifications/initialized`, `tools/list`, and `resources/read` against `bin/boot.mjs`.
- **Made release archives honest and testable:** `scripts/package-release.sh` and the Release workflow verify an unpacked prebuilt-UI tarball with `--no-build`, Doctor, and an MCP handshake before publishing `SHA256SUMS.txt`. `--no-build` skips Vite but still installs production dependencies through npm; the archive is not represented as an air-gapped bundle.
- **Established `plugins/codex-console/package.json` as the canonical version:** Aligned package/plugin manifests, lock metadata, MCP/App runtime versions, the built UI, README release metadata, and this changelog at `2.0.0`. `scripts/check-version.mjs` enforces consistency, including the required `## [2.0.0]` latest heading and release-tag matching.
- **Added open-source project infrastructure:** Added issue and pull-request templates, `CONTRIBUTING.md`, and `SECURITY.md`.
- **Clarified Codex-only dispatch and hardened privacy scanning:** Removed the misleading public multi-backend CLI abstraction while retaining internal legacy-state compatibility. The privacy scanner now uses private temporary files with cleanup and detects common API keys, GitHub/AWS/Slack tokens, and private keys.

### Wave 2 — Security, Controlled Processes, and Native Cross-Platform Runtime
- **Unified approval policy and enabled the hook:** Aligned `plugins/codex-auto-router/rules/AGENTS.md`, `docs/CAPABILITIES.md`, and the enabled `PreToolUse` configuration. `hooks/run_hook.mjs` resolves `allow_dispatch.py` independently of CWD; offline dispatch, network/batch confirmation, worker-branch merge gates, and fail-safe standard-approval fallback now follow one contract.
- **Moved critical enforcement into executors:** `dispatch.py run`, every `batch` item, and `resume`, plus Console worker spawn/dispatch resume, require explicit network approval. Resume never silently inherits network access. Writable `--isolation auto` fails closed without a Git `HEAD` instead of modifying in place. `on-request`, `on-failure`, and explicit `never` approval policies are supported and recorded.
- **Minimized credentials and confined Git/file access:** Child processes receive allowlisted environments rather than unrelated host secrets. Binary/script overrides are validated, persisted operation text is redacted, run/state files use private permissions where supported, and installer hot reload avoids exposing CSRF tokens in process arguments. Console and dispatcher Git calls disable `core.fsmonitor`; diff paths disable external diff/textconv. Physical workspace checks cover symlinks, Windows case aliases, and 8.3 short paths.
- **Made background work stoppable and recoverable:** Added model/app `console_stop_op`, task-level stop controls, process-group/tree termination, finite default timeouts, a default four-operation concurrency limit, graceful shutdown, and explicit restart interruption records. The dispatcher writes `running` state before execution, records full `result.json` reports, supports `--result-file`, bounds Git commands, reports partial cleanup honestly, and persists session/policy state across resume.
- **Removed truncated-output and schema falsehoods:** Worker completion prefers durable structured results over the Console's 250 KB stdout buffer and records parse/unknown states instead of mislabeling them as blocked. Codex schema/query failures now surface as `schemaWarning`/`dbError`. Filtered lookups, direct single-thread resolution, stable timestamp ordering, mtime/TTL caches, batch binding hydration, and transactional deletion reduce I/O and state inconsistencies.
- **Added native Windows and Node 22.5–22.12 support:** `mcp_config.json` now launches `bin/boot.mjs` directly with Node, automatically adding `--experimental-sqlite` where required and discovering compatible runtimes without Bash. Dispatcher locking uses `fcntl` or `msvcrt.locking`, subprocess text is explicitly UTF-8, Windows executable/path handling is native, and `install.ps1`/`doctor.ps1` wrap shared Node implementations. CI covers all three desktop operating systems.

### Wave 3 — English-First UX, Managed Review, and CU Bridge
- **Added built-in `en` / `zh-CN` localization:** English is the default source and runtime locale; Simplified Chinese is an integrated, persistent Settings option. Shared dictionaries and locale-aware server messages cover the UI, dates, progress summaries, quota labels, and pixel cat. The CI i18n guard prevents unlocalized Chinese from returning to governed source files.
- **Added inline code review workflows:** Registered-workspace Git inspection now returns bounded, redacted `-U3` patches with inline addition/removal highlighting and **Send Review to Chat** through host messaging. Six app-only managed actions—`console_diff`, `console_stop`, `console_clean_worktree`, `console_review`, `console_events`, and `console_diagnostics`—cover diffing, cancellation, safe worktree cleanup, read-only review, incremental event reads, and diagnostics export.
- **Improved live observability and UI stability:** Managed `events.jsonl` logs support validated incremental cursors and redacted incremental rendering. Rendering preserves input focus, grouping, and scroll position, with DOM coverage for locale and managed-action interactions. Diagnostics export contains sanitized health, version, configuration, and recent-failure metadata.
- **Introduced privilege-separated CU Bridge:** Host-only `cu_claim_pending`/`cu_submit_evidence` and Worker-only `cu_request_verify`/`cu_get_status`/`cu_cancel_request` implement exact-`HEAD` local browser/desktop verification. Scoped, expiring worker credentials, loopback target restrictions, host leases, capture-phase evidence binding, and separate operator confirmation protect the boundary; raw capture payloads are not retained as evidence.
- **Added safe manual handoff and bounded repair:** Login, 2FA, payment, interaction, and irreversible actions enter `waiting_user`, invalidate the capture phase, and require a short-lived operator receipt before resuming. Failed verification can authorize at most two repairs in the same worktree/session with network disabled, `workspace-write`, approval `never`, durable recovery, and managed-process cancellation.

### Wave 4 — Global Documentation and Release Presentation
- **Rebuilt the project entry points for an English-first release:** `README.md` is now the English landing page and `README_ZH.md` is the Simplified Chinese edition. Cross-language navigation, Core-first installation, optional power-user add-ons, refreshed showcase visuals, and concise value-led sections replace the former overloaded presentation.
- **Synchronized the technical documentation:** [Architecture](docs/ARCHITECTURE.md), [Capabilities](docs/CAPABILITIES.md), and [Doctor](docs/DOCTOR.md) now describe the actual Core/add-on split, shell-free startup, complete MCP visibility boundaries, storage/schema behavior, executor-side security gates, native installation/troubleshooting, and CU Bridge contract.
- **Prepared the v2 release story:** The changelog records the delivered engineering, security, cross-platform, UX, and verification milestones without treating prebuilt-UI installation as fully offline or documentation as a substitute for CI verification.

## [1.0.2] - 2026-11-25

### Added / 新增
- **Explicit Dispatch Gates & 4 Confirmation Checkpoints / 显式派发硬门禁与四大确认点**：更新 `codex-auto-router/rules/AGENTS.md`，在用户显式指派 Codex 时强制限制 Antigravity 最多执行 ≤3 步轻量只读预检，禁止静默越俎代庖；补齐派发计划、联网/外部写操作、阻塞上报、分支合并与远端推送四道确认门禁。
- **Opt-In `--network` Sandbox Flag / 受控 `--network` 联网沙箱开关**：`dispatch.py`（`run` / `batch` / `resume`）与 `codex-console` `spawn_codex_worker` 支持按需启用 `sandbox_workspace_write.network_access=true`，解锁外网请求与本机鉴权 CLI，同时继续锁死工作目录外文件写入隔离（绝不降级至 `danger-full-access`）；`allow_dispatch.py` Hook 对 `--network` 强制返回 `force_ask`。
- **Capability Matrix & Hand Extension Guide / 适配场景与扩展手册**：新增 [docs/CAPABILITIES.md](docs/CAPABILITIES.md)，给出三层适配场景矩阵及 `codex mcp add`（如无头 `chrome-devtools-mcp` / Playwright MCP）、`codex plugin add`、`~/.codex/skills/` 实测扩展配方，并补齐单元测试（5/5 通过）。

## [1.0.1] - 2026-11-25

### Improved / 优化
- **Pixel Purple Cat In-Place Meow / 像素紫猫原地停步喵叫**：点击右上角像素紫猫时改为捕获当前实时跑道坐标与朝向原地停步跳跃并冒出 `喵~`，消除回到默认位置的生硬瞬移。
- **Unified Dual-Pane Showcase / 双图实机展示升级**：README 升级为双 2× Retina 零马赛克展示图（`任务` 全景视图 + `子代理` 统一双栏审计视图）。

## [1.0.0] - 2026-11-24

### Added
- **Codex Console (`plugins/codex-console`)**: Native Antigravity MCP App rendering in both the right auxiliary side pane (`aux_pane`) and left sidebar full-page view (`global`).
  - Dual-DB architecture: strictly read-only short-lived queries against `~/.codex/{state_5,goals_1,queue_1,thread_history_1}.sqlite` plus `~/.local/state/multi-agent-dispatch/state.json`, with local persistence (pins, aliases, diagnostic logs, cross-session bindings) isolated in `${PLUGIN_DATA}/console.sqlite`.
  - Apple Notes × Linear minimalist light/dark UI with full-frame violet gradient glow, unified dual-pane layout across all 3 tabs, soft-hide drawer (`已隐藏`), instant hover tooltips, and an original MIT-licensed pixel purple cat status pet (`working` / `strolling` / `sleeping zZz` / `blocked` / click `喵~`).
  - Live Codex Quota Ring in the top bar displaying the tightest bottleneck (`min(5h remaining, weekly remaining)`), with hover popover (per-window progress bars, exact reset countdown, plan tier, reset credits) powered by official `codex app-server` live RPC + instant local rollout fallback.
  - Antigravity-first task prioritization (`零重力拉起 / CLI 派发` pinned above collapsible Codex Desktop sessions).
  - Live auto-refreshing conversation feed (4s when running / 12s when idle), newest-first ordering by default, scroll-position preservation, and clean Markdown rendering.
  - Non-destructive read-only diagnosis (`一键诊断卡点` / `只读提问`) via `codex exec fork --ephemeral -c sandbox_mode="read-only"`.
  - Message dispatch bar supporting `codex queue --resume`, `codex exec resume`, `dispatch.py resume`, and 60s duplicate-send protection.
  - One-click **`发回当前对话`** (`app.sendMessage`) and workspace file open (`com.google.antigravity/toggle-aux-pane`).
  - Cross-session Change ↔ Codex Thread SQLite binding ledger (`跨会话协作` tab + `manage_collab_binding` MCP tool).
- **Codex Auto Router (`plugins/codex-auto-router`)**: Brain ↔ Hand collaboration rules (`rules/AGENTS.md`) and fail-safe PreToolUse merge-gate hook (`hooks/allow_dispatch.py`).
- **Multi-Agent Dispatch (`skills/multi-agent-dispatch`)**: Zero-dependency Python 3.10+ isolated Git Worktree dispatcher with dynamic frontier model discovery and `--quality smart|max|balanced` routing.
- **Tooling & CI**: Portable `bin/run-server.sh` Node 22+ resolver, `scripts/install.sh`, `scripts/doctor.sh`, `scripts/package-release.sh`, `scripts/privacy-check.sh`, and macOS/Ubuntu GitHub Actions CI + Release workflows.
