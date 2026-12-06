# Changelog

All notable changes to **antigravity-lead-codex** will be documented in this file.

## [2.2.0] - 2026-12-07

### English

#### What's New
- Added a persistent local live daemon (`live-daemon.mjs`) and dynamic `ask_brain` tool injection so managed Codex workers can ask mid-turn questions (`status: "waiting_brain"`), receive answers via `dispatch.py reply` or the side pane, and wake the parent conversation automatically without polling.
- Added instant zero-blank console hydration: `open_codex_console` embeds the initial snapshot directly, renders the light/dark shell immediately before host handshake completion, and supports proxy-frame window handshakes without auto-resize collapse.

#### Improvements
- Reduced initial and polled snapshot wire payload sizes by trimming redundant fields, capping managed agent summaries, and short-circuiting unchanged `ifVersion` polls.
- Tightened strict schema validation on all Console MCP tools, unified `zh-CN` UI/server localization checks, enforced Python/Node PreToolUse hook decision parity, and preserved `task-*` / `disk-*` identifiers during secret redaction.
- Pruned redundant repository prose and duplicate locale references based on a blinded ablation study, retaining compact root and runtime plugin/skill instructions backed by automated invariant tests.

#### Fixes
- Fixed side-pane blank flashes on open and eliminated redundant startup snapshot round-trips and slow synchronous git/disk scans on cold boot.

### 简体中文

#### 新增
- 新增常驻本地实时守护服务（`live-daemon.mjs`）与动态 `ask_brain` 提问工具注入：受管 Codex 子任务在轮次中途遇到卡点或需要确认时可挂起为 `waiting_brain`，支持通过 `dispatch.py reply` 或侧栏审批卡片直接作答，并在完结或提问时自动唤醒主对话。
- 新增零白屏秒开渲染：`open_codex_console` 直接内嵌首屏初始快照，界面外壳先于宿主握手零毫秒渲染并自适应深浅色主题，兼容代理窗口握手且不塌缩。

#### 优化
- 大幅瘦身首屏与轮询快照体积，裁掉冗余字段并截断长摘要，配合 `ifVersion` 条件短路径减少重复传输。
- 为全部 Console MCP 工具启用严格入参校验，统一双语词条与服务端翻译完整性检查，强化 Python 与 Node 命令拦截守卫一致性，并修正密钥脱敏正则以避免误伤 `task-*` 与 `disk-*` 标识。
- 依据盲法消融实验结论精简仓库冗余说明文档与重复中文参考，将核心约束沉淀为自动化守卫测试，仅保留精简后的根目录规范与运行时插件/技能指令。

#### 修复
- 修复打开侧栏控制台偶发白屏的问题，消除冷启动阶段的重复快照请求与阻塞式同步扫描延迟。

## [2.1.0] - 2026-12-02

### English

#### What's New
- Added real-time bidirectional control over the official local `codex app-server --stdio` channel: toggle **Queue / Steer** mid-turn (`Alt+S`), interrupt active live turns, stream live plan updates into the progress card, and approve or answer command, file-change, permission, and user-input prompts directly in the side pane.
- Added line-by-line inline diff comments in the Changes tab with one-click **Send comments to Chat** and **Rework in Codex**, plus gated single-file revert and managed `agy-worker/*` branch merge / Pull Request actions protected by explicit double-confirmation modals.
- Added an **Overview** analytics dashboard displaying 7-day token and task trends, managed subagent success rate, average duration, cache hit rate, top models, and interactive parent–subagent topology.
- Added per-thread context occupancy bars, cache hit rate badges, cache-drop warnings, and quick controls for **Fast speed tier**, **Adversarial review**, **Rescue**, and workspace-scoped listening port inspection and cleanup.
- Added automatic isolated worktree dependency warmup (preferring macOS copy-on-write clones and Linux reflinks with safe symlink fallback and clean unlinking), 80% soft-timeout warnings, an idle-output watchdog, and plugin-isolated execution defaults in Settings that never modify `~/.codex/config.toml`.
- Added needs-attention task sorting, unread indicators, a `Needs attention` jump button (`Alt+]` / `Ctrl+Shift+]`), optional gentle Web Audio alerts, an upgraded 6-state Starry-Night pixel purple cat and icon set, one-sentence AI installation (`INSTALL_SKILL.md`), and zero-setup offline preview mode (`?demo=1`).

#### Improvements
- Deferred plugin hot-reloads automatically whenever managed tasks or interactive turns are running so updates never interrupt active work.
- Rendered Codex inline file citation directives (`:codex-file-citation{...}`) as clickable file chips in messages and clean basenames in task list previews.
- Kept long multi-subagent threads comfortable to read in both narrow side panes and wide desktop layouts by placing child subagents in a single scrollable rail and keeping completed progress cards collapsed by default.
- Extended rollout telemetry scanning with a progressive tail fallback so long threads ending with large command outputs still report accurate context occupancy and cache hit rates.

#### Fixes
- Mapped legacy `execCommandApproval` and `applyPatchApproval` responses to their protocol-compliant decision values alongside v2 approval requests.
- Displayed explicit timeout error messages for timed-out managed runs instead of mislabeling the worker's last normal progress summary as a failure reason.
- Added a Linux `ss` fallback alongside `lsof` for workspace listening port detection, and tightened narrow side-pane spacing so all navigation tabs and bottom composer controls stay visible without clipping.

### 简体中文

#### 新增
- 新增直连本机官方 `codex app-server --stdio` 协议的双向实时控制：运行中可随时一键切换「排队唤醒 / 实时纠偏」（快捷键 `Alt+S`）、中断当前实时轮次、在进度卡中实时同步执行计划，并在侧栏顶部直接处理命令执行、文件改动、权限申请与提问确认卡片。
- 变更页新增逐行行内批注能力，支持一键「批注发回对话」或「打回 Codex 返工」，并新增单文件撤回以及仅限受管 `agy-worker/*` 工作树分支的「合并分支」与「创建 PR」操作（全部受显式二次确认弹窗与服务端校验保护）。
- 新增「总览」仪表盘视图，展示近 7 天消耗与任务趋势柱状图、受管成功率、平均耗时、全局缓存命中率、主力模型分布及可点击跳转的主次子代理协作拓扑。
- 任务详情新增上下文占用进度条、缓存命中率与缓存骤降提示，以及「极速档 / 对抗审查 / 卡壳救援 / 端口」快捷控制栏；支持扫描并安全停止当前工作区遗留的监听端口进程。
- 新增隔离工作树依赖自动预热（优先写时复制，降级安全软链且清理时只解绑链接、不碰主仓真实文件）、80% 软超时预警与无输出空闲超时看门狗，并在设置页提供插件级独立默认模型与策略配置（绝不修改全局 `~/.codex/config.toml`）。
- 新增「待我处理」置顶排序、未读圆点与快捷跳转（`Alt+]` / `Ctrl+Shift+]`）、可选柔和提示音、全新星夜紫猫图标与六态像素猫动画、AI 一句话自动安装指引（`INSTALL_SKILL.md`）以及零环境离线演示模式（`?demo=1`）。

#### 优化
- 插件内自动更新检测到存在运行中受管任务或实时轮次时自动推迟热重载，避免半路打断活任务。
- 将 Codex 回复中的原始文件引用标记（`:codex-file-citation{...}`）渲染为可一键打开的文件胶囊，并在左侧任务摘要中自动提炼为简洁文件名。
- 优化多子代理长线程在窄侧栏与宽屏下的阅读空间：子代理条改为单行横向滚动，已完成任务的进度卡片默认收起且不再常驻遮挡阅读区。
- 遥测读取增加渐进尾部回退扫描，即使长线程末尾包含超大命令输出也能准确解析上下文占比与缓存命中率。

#### 修复
- 兼容旧版 `execCommandApproval` 与 `applyPatchApproval` 审批响应字段映射，确保不同版本协议下审批回执均有效。
- 超时结束的受管任务改为展示明确的超时或无输出超时原因，不再把执行过程中最后一条正常进展当作失败报错显示。
- 为 Linux 工作区端口扫描补齐 `ss` 回退路径，并优化窄侧栏顶部导航与底部输入栏排版，消除裁切与溢出。

## [2.0.1] - 2026-12-01

### English

#### What's New
- Added an in-app update card in Settings that checks GitHub Releases automatically (at most once every 6 hours, toggleable), highlights a badge on Settings when a newer release is available, previews bilingual release notes, verifies `SHA256SUMS.txt` before installing (using native `System32\tar.exe` and relative paths on Windows), and triggers MCP hot-reload when available or guides restarting the plugin service.
- Added a task action menu in both the task list and detail header for settling or reopening tasks, renaming aliases, and copying full session IDs.
- Added a subagent navigation bar inside task details displaying each child subagent's name, role, live status, and token usage, with one-click navigation into child sessions and back to the parent task.
- Added two-step confirmation for force-cleaning worktrees that contain uncommitted or untracked files, and collapsible run logs for inspecting completed managed runs.
- Added parallel batch resume support (`resume: true`) with live progress heartbeats in the local dispatcher.

#### Improvements
- Switched workspaces with more than 20 changed files to fast on-demand per-file diff loading with automatic binary skipping and concurrent diff generation, eliminating timeouts on large workspaces.
- Streamed managed run logs to disk in real time while immediately recording process IDs and session IDs, enabling live event viewing and verified stopping of CLI-launched workers from the console.
- Rendered local file paths and web links inside Codex replies as clickable buttons while keeping HTML safely escaped, and removed raw link targets from task list reply previews.
- Preserved system proxy environment variables for Codex workers and Git commands while redacting proxy credentials from logs and error messages.

#### Fixes
- Returned full unique session IDs in task listings and automatically redirected dispatch task IDs to their live Codex sessions, fixing ambiguous 8-character prefix errors.
- Merged running unlinked dispatch tasks with their matching worktree session to prevent duplicate cards, hid stale Turn 1 failure summaries while a resume turn is running, and aligned the running task counter with main tasks.
- Recognized quota exhaustion turns as Quota limited, displayed clear failure banners at the top of the Activity view, and stopped recording normal CLI exit-0 output as an error.
- Resolved stale running task statuses using writer locks, rollout tail inspection, and dead-PID detection; normalized Windows extended paths (`\\?\`) and file URIs; isolated per-tab search queries and per-thread composer drafts; and supported closing modals with Escape.
- Stopped misparsing numbered rules in user prompts as execution plans, excluded root and sibling entries from subagent progress cards, showed completed desktop and subagent threads as Completed instead of Ready, and completed all missing Simplified Chinese server messages.

### 简体中文

#### 新增
- 设置页新增内置版本检测与一键更新卡片，支持每 6 小时静默检查一次（可随时开关）、有新版本时在设置标签显示提醒角标、预览双语更新说明，并在校验完整性后同步更新已安装的配套组件（兼容 Windows 原生 `tar` 解压路径），安装后支持自动尝试热重载或指引重启插件服务使新版本生效。
- 任务列表与详情顶栏新增更多操作菜单，支持快速收尾/取消收尾、重命名任务别名以及一键复制完整会话 ID。
- 任务详情页新增子代理导航条，直观展示每个子代理的名称、角色、实时状态和令牌用量，点击可进入子代理详情并一键返回主任务。
- 支持对包含未提交改动或未跟踪文件的工作树进行二次确认强制清理，并支持在受管任务结束后折叠回看运行日志。
- 本地派发脚本批量清单新增并行续跑支持（`resume: true`），并在终端实时输出执行进度心跳。

#### 优化
- 改动文件超过 20 个的大工作区自动切换为按需展开单文件差异，自动跳过二进制文件并支持并发生成补丁，解决大工作区查看变更超时的问题。
- 派发任务改为实时逐行落盘事件与错误日志，并在启动后立即回写进程号与会话号，控制台可实时观看日志并在核验任务归属后安全停止命令行拉起的任务。
- 消息中的本地文件路径与外部链接渲染为可点击按钮并保持 HTML 安全转义，左侧列表摘要自动去除冗长的原始链接路径。
- 放行系统代理环境变量给 Codex 任务与 Git 命令，同时自动脱敏日志和报错中的代理账号密码。

#### 修复
- 任务列表改用完整唯一会话 ID，并用派发任务号查询详情时自动跳转至对应真实会话，彻底消除 8 位短前缀冲突报错。
- 运行中尚未绑定会话号的派发任务自动按工作树与分支合并消除重影卡，续跑期间隐藏上一轮遗留的旧失败摘要与风险提示，顶部运行数统计与主任务列表保持一致。
- 额度耗尽错误准确识别为「额度受限」并在动态页顶部展示醒目的失败原因横幅，正常退出的命令行操作不再把普通日志误标为错误。
- 通过写入锁、日志尾部核验与失效进程检测自动修正卡死在「执行中」的陈旧任务状态；统一兼容 Windows 扩展路径（`\\?\`）与文件打开链接；按标签页隔离搜索词、按会话保存输入草稿，并支持按 Escape 快捷关闭弹窗。
- 修复进度卡片将用户提示里的编号规则误判为执行计划、子代理进度混入根路径与同级条目、已完成桌面与子代理会话错误显示为「就绪」以及服务端 15 条中文文案缺失的问题。

## [2.0.0] - 2026-11-28

### English

#### What's New
- Added built-in English and Simplified Chinese language switching in Settings, taking effect immediately without restarting the plugin.
- Added inline code change previews in the Changes tab, letting you select specific files or code hunks and send review feedback straight to chat.
- Added task-level controls to stop running background operations, start read-only code reviews, clean up finished worktrees safely, follow live run logs, and export redacted diagnostic bundles.
- Added native Windows support alongside macOS and Linux, removing the need for Bash when launching the console.
- Added optional local browser and desktop verification handoff for managed subagents, pausing automatically for manual confirmation on sensitive steps such as sign-in or payment.

#### Improvements
- Reorganized the English and Chinese guides to separate basic console installation from optional add-ons for faster setup.
- Preserved composer focus, scroll position, and expanded panels while tasks refresh in the background.
- Strengthened workspace and network boundaries so background tasks remain confined to the selected project and ask before enabling network access.

#### Fixes
- Fixed output truncation on long subagent runs and surfaced session database read errors directly instead of showing a misleading empty list.
- Fixed leftover background processes after restarts and marked interrupted tasks accurately instead of leaving them stuck as running.

### 简体中文

#### 新增
- 设置页新增简体中文与英文即时切换，无需重启插件即可生效。
- 变更页新增内联代码差异查看，支持勾选指定文件或代码片段，一键将审查意见发回当前对话。
- 新增任务级控制操作，支持随时停止后台任务、发起只读代码审查、安全清理已结束的工作树、查看实时运行日志以及导出脱敏诊断包。
- 新增原生 Windows 支持，与 macOS、Linux 体验一致，无需依赖 Bash 即可启动控制台。
- 新增受管子代理的本地页面回验联动，遇到登录、支付等敏感步骤会自动暂停并交由人工确认。

#### 优化
- 调整中英文说明文档结构，将基础控制台安装与可选进阶组件分开介绍，上手更清晰。
- 后台自动刷新任务时保持输入框焦点、滚动位置和已展开记录不跳动。
- 加强工作目录与联网边界保护，后台任务仅在指定项目内执行，开启联网前需明确确认。

#### 修复
- 修复长时间运行的子代理输出被截断的问题，会话数据库读取异常时改为直接提示原因，不再误显示为空列表。
- 修复服务重启后残留后台进程的问题，被中断的任务会准确标记为已中断，不再一直停留在运行中。

## [1.0.2] - 2026-11-25

### Added / 新增
- **Explicit Dispatch Gates & 4 Confirmation Checkpoints / 显式派发硬门禁与四大确认点**：更新 `codex-auto-router/rules/AGENTS.md`，在用户显式指派 Codex 时强制限制 Antigravity 最多执行 ≤3 步轻量只读预检，禁止静默越俎代庖；补齐派发计划、联网/外部写操作、阻塞上报、分支合并与远端推送四道确认门禁。
- **Opt-In `--network` Sandbox Flag / 受控 `--network` 联网沙箱开关**：`dispatch.py`（`run` / `batch` / `resume`）与 `codex-console` `spawn_codex_worker` 支持按需启用 `sandbox_workspace_write.network_access=true`，解锁外网请求与本机鉴权 CLI，同时继续锁死工作目录外文件写入隔离（绝不降级至 `danger-full-access`）；`allow_dispatch.py` Hook 对 `--network` 强制返回 `force_ask`。
- **Capability Matrix & Hand Extension Guide / 适配场景与扩展手册**：新增 `docs/CAPABILITIES.md`，给出三层适配场景矩阵及 `codex mcp add`（如无头 `chrome-devtools-mcp` / Playwright MCP）、`codex plugin add`、`~/.codex/skills/` 实测扩展配方，并补齐单元测试（5/5 通过）。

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
