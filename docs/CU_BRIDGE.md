# CU Bridge

CU Bridge lets a managed Codex task request read-only computer-use verification for a specific change and Git `HEAD`. It does not give the task control of a browser or desktop.

## Roles and credentials

- **Host:** The Console MCP server claims verification requests and records results. It owns the SQLite store and, when `CODEX_CU_CONFIG` is set, a loopback relay for the dispatcher, workers, and operator. The configuration binds each task to a change key and either a loopback browser origin with allowed navigation paths or a desktop app ID.
- **Dispatcher:** `dispatch.py` uses a separate relay credential to grant a worker token only after reserving an authorized worktree run. It passes only the relay port and worker token to the Worker MCP server. The token is scoped to that task and run, expires with its granted lifetime, and is revoked when the run ends or the request is cancelled. The Host also rejects tokens whose run is no longer active.
- **Worker:** The stdio MCP proxy can request verification, read its own status, or cancel its own request. It cannot claim work, submit evidence, mint credentials, or confirm a handoff.
- **Operator:** A separate credential opens and confirms a manual handoff. It is never injected into the Worker.

## Persistence and manual handoff

CU Bridge uses two tables in `console.sqlite`:

| Table | Contents |
| --- | --- |
| `cu_requests` | Task, change, session, worktree, Git directory, `HEAD`, target binding, steps, assertions, idempotency, status, lease and capture phase, manual checkpoint, result, and repair bookkeeping. |
| `cu_evidence` | Request and `HEAD` references, evidence kind, capture summary, SHA-256, timestamp, and the path to a JSON file containing capture provenance. Raw pixels, DOM or accessibility text, and console output are not retained as evidence. |

Browser navigation stays within the authorized origin; desktop verification stays within the authorized app. Sensitive steps go to `waiting_user` rather than being automated. Entering that state invalidates the lease and capture phase. After performing the step, the operator issues a short-lived, single-use receipt bound to the request, `HEAD`, and step. The Host consumes it and creates a fresh capture phase when automated verification resumes. A pass or failure requires at least one observation from an allowed step in the current capture phase; evidence from before or during the pause is not accepted.

## Automatic repair

A verification failure can reserve at most two automatic repair rounds per dispatch task. Under the same lock that reserves the run, the dispatcher rechecks that the task is not running and that its session, worktree, Git directory, expected `HEAD`, target, and original permission snapshot still match. Repair runs in the existing worktree and session with `workspace-write`, network disabled, and approval set to `never`.

The Host owns the repair process through its control pipe; closing it cancels the managed process tree. On restart, recovery distinguishes a live repair from an abandoned reservation. A matching structured report must declare `completed` with `verification_passed: true` for success. `blocked` remains blocked even if the process exits successfully. Repair does not change the original verification result.
