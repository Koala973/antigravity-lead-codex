---
name: codex-console
description: >-
  Inspect local Codex sessions, manage dispatched workers and track collaboration
  bindings from the Antigravity side pane.
---

# Antigravity Lead Codex

Open `open_codex_console` with an optional `tab`, `threadId` or search `query`. The pane reads local Codex SQLite data and the dispatcher ledger; managed workers and other Codex sessions are grouped separately. For a guided tour in Chinese, see the [Chinese reference](./references/console.zh-CN.md).

- Use `list_codex_tasks` to filter by project or state, and `get_codex_task_detail` to inspect the activity stream, recorded progress steps, goal, worktree changes and previous operations. Progress summaries are computed locally without a model call.
- Use `ask_codex_readonly` for a read-only question or blocker diagnosis. Use `send_codex_message` for an intentional message to the selected thread; inspect the target before delivery.
- Use `spawn_codex_worker` for an approved managed task. Prefer an isolated Git worktree. Never silently switch to in-place editing.
- Use `manage_collab_binding` to associate a change with a thread in `console.sqlite`. Set `ownerRole` to `codex`, `antigravity` or `shared`.
- Use `console_ui_prefs` to read, save or reset appearance, pet, activity display, language and automatic update check settings. English is the default; choose Simplified Chinese in Settings to switch without reloading.
