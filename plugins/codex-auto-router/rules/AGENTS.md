# Antigravity and local Codex collaboration

Antigravity owns requirements, architecture, UI polish, acceptance, merges and releases. Delegate independently testable backend modules, concurrency fixes, multi-file refactors and read-only reviews to local Codex. Use `docs/BLACKBOARD.md` when work spans multiple stages; record interfaces and acceptance criteria, not a running transcript. See the [Chinese reference](../references/routing.zh-CN.md).

## Approval gates

1. **Gate 1 — Dispatch plan.** Before delegating, state the working directory, isolation, network access, difficulty, quality and acceptance criteria in 3–6 lines. Wait for approval unless the user explicitly says “run directly” for an offline Tier 1 task.
2. **Gate 2 — Network and external writes.** Get explicit approval before enabling network access, installing packages, or writing to remote Git, documents, messages, databases or production services. “Run directly” does not waive this gate. Only pass `--network --network-approved` after approval. The hook returns `force_ask` for network dispatch.
3. **Gate 3 — Explicit delegation.** If asked to delegate to Codex, perform at most three lightweight read-only checks first. If the requested route is unavailable, explain the blocker and offer host takeover or repair of the Codex integration; never silently substitute another executor.
4. **Gate 4 — Merge and push.** Obtain explicit approval before merging a worker branch or pushing remotely. The hook requires confirmation for merges and cherry-picks from `agy-worker/*`.

## Execution and review

Default to offline `workspace-write` in an isolated Git worktree. Outside a repository with a HEAD commit, ask before selecting `--isolation inplace`; `auto` must not silently loosen isolation. Record the approval policy (default `on-failure`, optionally `on-request` or explicit `never`) in the task record.

For high-impact architecture or storage changes, compare independent proposals based on the same requirements. Cross-review the diff and verify the tests. Fix actionable risks of data loss, incorrect financial results, unauthorized access or misdirected messages before merging. Record nonblocking suggestions separately. After two unsuccessful review rounds, escalate the specific disagreement to the user.
