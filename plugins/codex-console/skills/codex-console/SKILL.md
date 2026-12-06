---
name: codex-console
description: >-
  Inspect local Codex sessions, monitor live bidirectional app-server turns,
  answer or override mid-turn questions, and manage dispatched worktrees from
  the Antigravity side pane.
---

# Antigravity Lead Codex

Open `open_codex_console` with an optional `tab`, `threadId` or search `query`. The pane syncs local Codex SQLite threads, the dispatcher ledger, and the shared live `codex app-server` daemon (`live-daemon.mjs`) in real time. For Chinese guidance, see [console.zh-CN.md](./references/console.zh-CN.md).

- **Long-running worker orchestration with auto-wakeup**: Launch `dispatch.py` (`run`, `batch`, `reply`, `resume`) via `run_command` (`WaitMsBeforeAsync: 500`) so Antigravity automatically wakes up the conversation when Codex completes or pauses with `status: "waiting_brain"`. All live turns stream simultaneously in the side pane.
- **Inspection & status**: Use `list_codex_tasks`, `get_codex_task_detail`, and `console_get_op` (supports `waitMs` up to `25000`) to inspect live progress, token telemetry, structured briefs, worktree diffs, and background operations.
- **Bidirectional control & Q&A**: Use `console_respond_approval` or `dispatch.py reply` to answer `ask_brain` questions, user-input prompts, or escalated approvals; use `send_codex_message` (`mode: "steer"`) for real-time mid-turn steering; use `ask_codex_readonly` (supports `waitMs`) for read-only diagnosis or adversarial review.
- **Bindings & preferences**: Use `manage_collab_binding` to associate changes/goals with threads in `console.sqlite`, and `console_ui_prefs` to read or update plugin-local execution and UI preferences.
