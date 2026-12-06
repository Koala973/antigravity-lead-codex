---
name: codex-console
description: >-
  Inspect local Codex sessions, monitor live bidirectional app-server turns,
  steer or answer mid-turn prompts, and manage worktrees in the side pane.
---

# Antigravity Lead Codex

- **Open & inspect**: Call `open_codex_console` to focus the pane; use `list_codex_tasks`, `get_codex_task_detail`, and `console_get_op` (`waitMs <= 25000`) to inspect progress, diffs, telemetry, and ops.
- **Steer & answer**: Use `send_codex_message` (`mode: "steer"`) for mid-turn guidance, `console_respond_approval` for `ask_brain`/approval prompts, and `ask_codex_readonly` for read-only diagnosis or review.
- **Auto-wakeup workers**: Prefer `dispatch.py` via `run_command` (`WaitMsBeforeAsync: 500`) over `spawn_codex_worker` for long-running tasks.
