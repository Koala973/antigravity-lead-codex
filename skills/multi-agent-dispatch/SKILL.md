---
name: multi-agent-dispatch
description: >-
  Use this skill when delegating coding, refactoring, debugging, parallel module
  execution, or read-only cross-reviews from Google Antigravity (Gemini Brain)
  to local OpenAI Codex CLI (Execution Hand) via live bidirectional app-server
  sessions, isolated Git worktrees, reactive background wakeup, and structured
  JSON handoff packets.
---

# Multi-Agent Dispatch (`Antigravity Brain ⇄ OpenAI Codex Hand`)

Use [dispatch.py](./scripts/dispatch.py) for zero-ceremony **Brain Dispatch → Live Bidirectional Codex Execution → Auto-Wakeup Callback → Brain Review & Merge** orchestration.

## 1. Core Workflow (Swarm-Grade Reactive Loop)

- **Direct Background Dispatch + Auto-Wakeup**: Always launch `dispatch.py` (`run`, `batch`, `resume`, `reply`, `review`) via `run_command` with **`WaitMsBeforeAsync: 500`**, then end the turn. Antigravity's native background-task system automatically wakes up the conversation the instant Codex completes or pauses with a question (`status: "waiting_brain"`).
- **Structured Handoff Brief (No Repo File Pollution)**: Pass `--title`, `--context`, `--files`, `--contract`, and `--verify` (or `--brief-file` in the conversation scratch directory) instead of writing temporary `BLACKBOARD.md` files into the user's repository.
- **Mid-Turn Bidirectional Q&A (`waiting_brain` → `reply`)**: Managed sessions run on the local `codex app-server` daemon with `ask_brain` injected dynamically and workspace-write networking enabled under a secret-stripped environment. When woken with `status: "waiting_brain"`, answer technical/context questions directly via `dispatch.py reply` (`WaitMsBeforeAsync: 500`); escalate to the user ONLY on redlines or genuine product-direction ambiguity.
- **Non-Overlapping Parallelism**: Split multi-module work into parallel `run` calls or a `batch` manifest when `--files` scopes do not overlap; merge verified `agy-worker/*` branches locally once tests and `dispatch.py review` pass with zero blocking issues (`git push` always requires explicit user approval).

## 2. Command Reference

1. **Health & automatic Codex model discovery**:
   ```bash
   python3 ~/.gemini/config/skills/multi-agent-dispatch/scripts/dispatch.py health
   ```
2. **Dispatch one task in an isolated Git worktree (launch with `WaitMsBeforeAsync: 500`)**:
   ```bash
   python3 ~/.gemini/config/skills/multi-agent-dispatch/scripts/dispatch.py run \
     --cwd /path/to/repo \
     --title "Implement single-flight token refresh" \
     --context "Use existing AuthStore error codes; preserve offline retry." \
     --files src/auth/refresh.ts tests/auth.spec.ts \
     --verify "npm test" \
     --prompt "Implement single-flight refresh mutex and unit tests."
   ```
3. **Answer a paused `waiting_brain` question or approval mid-turn (launch with `WaitMsBeforeAsync: 500`)**:
   ```bash
   python3 ~/.gemini/config/skills/multi-agent-dispatch/scripts/dispatch.py reply \
     --task-id <task_id> \
     --answer "Target maxConnections=32 and keep existing backoff."
   ```
4. **Parallel non-overlapping batch fan-out (launch with `WaitMsBeforeAsync: 500`)**:
   ```bash
   python3 ~/.gemini/config/skills/multi-agent-dispatch/scripts/dispatch.py batch \
     --cwd /path/to/repo \
     --manifest /path/to/scratch/batch.json
   ```
5. **Fast read-only heterogeneous cross-review**:
   ```bash
   python3 ~/.gemini/config/skills/multi-agent-dispatch/scripts/dispatch.py review \
     --task-id <task_id>
   ```
6. **Resume an existing managed session for follow-up rework**:
   ```bash
   python3 ~/.gemini/config/skills/multi-agent-dispatch/scripts/dispatch.py resume \
     --task-id <task_id> \
     --prompt "Fix edge case noted in review and re-run tests."
   ```
