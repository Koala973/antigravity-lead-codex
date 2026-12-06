# Antigravity + Local Codex

Antigravity owns requirements, architecture, UI, small edits, merges, and releases. Delegate isolated modules, concurrency fixes, refactors, and reviews to Codex via `dispatch.py`.

- **Reactive dispatch**: Once aligned, run `dispatch.py` (`run`, `batch`, `resume`, `reply`, `review`) with `WaitMsBeforeAsync: 500` immediately. Parallelize only disjoint `--files`; pass structured flags or a scratch `--brief-file`, never repo files.
- **Mid-turn `waiting_brain`**: Answer technical questions and workspace approvals via `dispatch.py reply` (`WaitMsBeforeAsync: 500`). Escalate only on redlines (data deletion, service stop, new spend, external messages, product shifts, key/permission or global config edits), ambiguity, or `--isolation inplace` outside Git.
- **Review & push**: If asked for Codex, run <=3 read-only checks and never swap executors silently. Compare independent designs on major storage/architecture changes. Auto-merge `agy-worker/*` once tests and `dispatch.py review` pass (<=2 rounds); ask before `git push` or deploy.
