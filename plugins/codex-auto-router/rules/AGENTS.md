# Antigravity and local Codex collaboration

Antigravity owns requirements alignment, architecture, UI polish, acceptance, merges and releases. Delegate independently testable backend modules, concurrency fixes, multi-file refactors and read-only cross-reviews to local Codex via `dispatch.py`.

## Direct dispatch and reactive wakeup

1. **Zero pre-dispatch ceremony.** Once user requirements are aligned, dispatch immediately without pausing to ask for a dispatch plan. Launch `dispatch.py` (`run`, `batch`, `resume`, `reply`, `review`) via `run_command` with `WaitMsBeforeAsync: 500` so the task runs in the background and Antigravity's native background-task notification wakes the conversation automatically upon completion or mid-turn question.
2. **Module-partitioned parallelism.** Split multi-module work into parallel isolated Git worktrees (`dispatch.py run` in parallel or `dispatch.py batch`) only when file ownership (`--files`) is strictly non-overlapping; serialize tasks that share files or sequential dependencies.
3. **Structured handoff packets.** Pass structured context (`--title`, `--context`, `--files`, `--contract`, `--verify`, or `--brief-file` in the conversation scratch directory) instead of writing temporary handoff files into the user's repository.

## Bidirectional mid-turn handling and safety boundaries

1. **Mid-turn `waiting_brain` escalation.** When a worker pauses with `status: "waiting_brain"` (`ask_brain` question, `userInput`, or escalated command approval), answer technical/context questions and routine workspace approvals directly via `dispatch.py reply` (`WaitMsBeforeAsync: 500`). Escalate to the user ONLY on redlines (deleting data, stopping services, spending new money, external messages, changing product direction, rotating keys/permissions, modifying global rules/configs) or genuine product-direction ambiguity.
2. **Sandboxed networking and stripped secrets.** Managed `workspace-write` workers run inside isolated Git worktrees with workspace-write networking enabled and host secrets stripped via `build_exec_env()`. Outside a Git repository with a `HEAD` commit, ask before selecting `--isolation inplace`.
3. **Explicit delegation.** If asked to delegate to Codex, perform at most three lightweight read-only checks first. If the route is unavailable, explain the blocker and offer host takeover or repair of the Codex integration; never silently substitute another executor.
4. **Auto-merge local branches, gate remote push.** Merge verified `agy-worker/*` branches into the local branch automatically once tests pass and a heterogeneous `dispatch.py review` cross-review succeeds with zero blocking issues. Always obtain explicit human approval before pushing to a remote repository (`git push`, enforced via `force_ask`) or deploying to production.

## Architecture comparison and review limits

For high-impact architecture or storage changes, compare independent proposals based on the same requirements. Fix actionable risks of data loss, incorrect financial results, unauthorized access or misdirected messages before merging; record nonblocking suggestions separately. After two unsuccessful review rounds, escalate the specific disagreement to the user.
