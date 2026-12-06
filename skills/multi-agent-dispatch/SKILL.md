---
name: multi-agent-dispatch
description: >-
  Delegate coding, refactoring, debugging, parallel worktree tasks, and
  read-only cross-reviews from Antigravity to local OpenAI Codex CLI via
  dispatch.py with reactive background wakeup and mid-turn Q&A.
---

# Multi-Agent Dispatch

Script: `python3 ~/.gemini/config/skills/multi-agent-dispatch/scripts/dispatch.py` (`<cmd> --help` for full flags).

- **Reactive wakeup**: Launch `run`, `batch`, `resume`, `reply`, or `review` via `run_command` (`WaitMsBeforeAsync: 500`) with an absolute `python3` path and end the turn; Antigravity wakes automatically on completion or `status: "waiting_brain"`.
- **Handoffs**: Pass `--title`, `--context`, `--files`, `--contract`, `--verify` (or scratch `--brief-file` / `--manifest`); never write temporary repo files. Parallelize only disjoint `--files`.
- **Subcommands**: `health`, `run --cwd <repo> --files ... --verify ... --prompt ...`, `reply --task-id <id> --answer ...`, `batch --cwd <repo> --manifest <scratch.json>`, `review --task-id <id>`, `resume --task-id <id> --prompt ...`.
