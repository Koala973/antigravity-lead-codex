---
name: codex-console
description: >-
  Use the Antigravity Lead Codex MCP server and side-pane UI to visualize,
  steer, answer mid-turn questions, and inspect live OpenAI Codex sessions and
  isolated Git worktrees.
---

# Antigravity Lead Codex（侧栏实时驾驶舱与双向控制桥）

`codex-console`（显示名称 **Antigravity Lead Codex**）与共享双向守护进程 `live-daemon.mjs` 协同，打通 **Antigravity（主控大脑）⇄ OpenAI Codex（执行端）** 的实时可视与自动唤醒闭环：
1. **侧栏 / 全局实时驾驶舱**（`open_codex_console`）：
   - 实时聚合 Codex 本地会话库、调度台账与常驻 `codex app-server` 在线会话（上下文占比、缓存命中、实时步骤、结构化交接范围、监听端口与行内差异审查）。
   - 支持在侧栏直接点击或输入回复 `ask_brain` 待答问题、审批红线命令、一键 `Steer` 实时纠偏（人工手动操作随时覆盖自动流转）。
2. **主控可调用的核心工具**：
   - **长耗时派发与自动唤醒（推荐）**：通过 `run_command`（设 `WaitMsBeforeAsync: 500`）调用 `dispatch.py run / batch / reply / resume`，子任务完成或发起 `waiting_brain` 提问时自动唤醒主对话，侧栏同步展示实时流。
   - `open_codex_console` / `list_codex_tasks` / `get_codex_task_detail`：打开面板或按状态检索会话详情、结构化交接信息与实时桥接状态。
   - `console_get_op`：查询后台操作状态与输出（支持 `waitMs` 最长等待 25 秒）。
   - `console_respond_approval`：直接回复挂起的 `ask_brain` 提问、`userInput` 或命令审批。
   - `ask_codex_readonly` / `send_codex_message` / `spawn_codex_worker`：支持 `waitMs` 快速同步等待、实时 `steer` 纠偏以及传入结构化交接字段（`title`、`context`、`files`、`contract`、`verify`）。
   - `manage_collab_binding` / `console_ui_prefs`：管理跨会话目标绑定表与插件级本地隔离偏好设置。
