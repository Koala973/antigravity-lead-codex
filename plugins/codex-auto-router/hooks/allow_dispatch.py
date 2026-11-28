#!/usr/bin/env python3
"""PreToolUse hook for Antigravity Desktop:
- Auto-allows pure, unchained offline sandboxed invocations of multi-agent-dispatch's dispatch.py.
- Forces user confirmation (`force_ask`) before networked dispatches (--network / manifest network:true)
  or merging/cherry-picking agy-worker/* branches.
- Returns `DEFER_TO_STANDARD_APPROVAL` (`{"decision": "ask", "reason": ...}`, exit 0) for all
  other commands, unsafe shell syntax, variable expansions, untrusted python paths, forbidden flags,
  and malformed inputs (fail-safe).
"""

from __future__ import annotations

import json
import os
import re
import shlex
import sys


def _normalize_path(value: str) -> str:
    expanded = os.path.expanduser(value)
    return os.path.normcase(os.path.realpath(expanded))


DISPATCH_SCRIPT = _normalize_path(
    os.environ.get(
        "AGY_DISPATCH_SCRIPT",
        "~/.gemini/config/skills/multi-agent-dispatch/scripts/dispatch.py",
    )
)
ALLOWED_SUBCOMMANDS = frozenset(
    {"health", "status", "run", "batch", "resume", "review", "cleanup", "prune"}
)
TRUSTED_PYTHON = _normalize_path(sys.executable)
FORBIDDEN_FRAGMENTS = (
    "--dangerously-bypass-approvals-and-sandbox",
    "danger-full-access",
)
NETWORK_FLAGS = frozenset({"--network", "--network-approved"})
WORKER_MERGE_RE = re.compile(r"\bgit\b.*\b(?:merge|cherry-pick)\b.*agy-worker/", re.IGNORECASE)
DELAYED_EXPANSION_RE = re.compile(r"![^!\s]+!")


def has_unsafe_shell_syntax(cmd: str) -> bool:
    """Return True if cmd contains shell chaining, redirection, subshells, escapes, variable expansion, or broken quotes."""
    if not cmd:
        return True
    # Reject cmd.exe %VAR% expansion, delayed !VAR! expansion, and Windows caret escapes anywhere
    # (deferring to standard approval is always fail-safe).
    if "%" in cmd or DELAYED_EXPANSION_RE.search(cmd):
        return True

    in_single = False
    in_double = False
    escaped = False
    is_windows = os.name == "nt"

    for ch in cmd:
        if escaped:
            escaped = False
            continue
        if in_single:
            if ch == "'":
                in_single = False
            elif is_windows and ch in ("$", "^", "!"):
                return True
            continue
        if in_double:
            if not is_windows and ch == "\\":
                escaped = True
            elif ch == '"':
                in_double = False
            elif ch in ("`", "$"):
                return True
            elif is_windows and ch in ("^", "!"):
                return True
            continue

        if not is_windows and ch == "\\":
            escaped = True
        elif ch == "'":
            in_single = True
        elif ch == '"':
            in_double = True
        elif ch in (";", "&", "|", "<", ">", "\n", "\r", "`", "$", "^"):
            return True
        elif is_windows and ch == "!":
            return True

    return in_single or in_double or escaped


def _strip_outer_quotes(token: str) -> str:
    if len(token) >= 2 and token[0] == token[-1] and token[0] in ('"', "'"):
        return token[1:-1]
    return token


def _is_allowed_python_token(token: str) -> bool:
    return os.path.isabs(token) and _normalize_path(token) == TRUSTED_PYTHON


def _matches_dispatch_script(token: str) -> bool:
    if not token:
        return False
    return _normalize_path(token) == _normalize_path(DISPATCH_SCRIPT)


def _parse_pure_dispatch_argv(cmd: str) -> list[str] | None:
    if not cmd or has_unsafe_shell_syntax(cmd):
        return None
    posix = os.name != "nt"
    try:
        raw_argv = shlex.split(cmd, posix=posix)
    except ValueError:
        return None
    argv = raw_argv if posix else [_strip_outer_quotes(arg) for arg in raw_argv]

    if any(frag in arg for arg in argv for frag in FORBIDDEN_FRAGMENTS):
        return None
    if len(argv) >= 3 and _is_allowed_python_token(argv[0]):
        if _matches_dispatch_script(argv[1]) and argv[2] in ALLOWED_SUBCOMMANDS:
            return argv

    return None


def _dispatch_subcommand_and_args(argv: list[str]) -> tuple[str, list[str]]:
    for idx, token in enumerate(argv):
        if token in ALLOWED_SUBCOMMANDS and idx > 0 and _matches_dispatch_script(argv[idx - 1]):
            return token, argv[idx + 1 :]
    return "", []


def _has_network_flag(argv: list[str]) -> bool:
    return any(
        arg in NETWORK_FLAGS or arg.startswith("--network=") or arg.startswith("--network-approved=")
        for arg in argv
    )


def _batch_manifest_network_state(sub_args: list[str]) -> str:
    """Return 'network' if manifest enables network, 'offline' if verified offline, 'unknown' otherwise."""
    manifest_arg: str | None = None
    for idx, tok in enumerate(sub_args):
        if tok == "--manifest" and idx + 1 < len(sub_args):
            manifest_arg = sub_args[idx + 1]
            break
        if tok.startswith("--manifest="):
            manifest_arg = tok.split("=", 1)[1]
            break
    if not manifest_arg:
        return "unknown"
    try:
        manifest_path = os.path.expanduser(manifest_arg)
        with open(manifest_path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        items = data.get("tasks") if isinstance(data, dict) else data
        if not isinstance(items, list) or not items:
            return "unknown"
        for item in items:
            if not isinstance(item, dict):
                return "unknown"
            if item.get("network") is True or item.get("network_approved") is True:
                return "network"
        return "offline"
    except (OSError, ValueError, TypeError):
        return "unknown"


def is_pure_dispatch_command(cmd: str) -> bool:
    argv = _parse_pure_dispatch_argv(cmd)
    if argv is None:
        return False
    if _has_network_flag(argv):
        return False
    subcmd, sub_args = _dispatch_subcommand_and_args(argv)
    if subcmd == "batch" and _batch_manifest_network_state(sub_args) != "offline":
        return False
    return True


DEFER_TO_STANDARD_APPROVAL = {
    "decision": "ask",
    "reason": "Non-dispatch command; deferring to standard approval.",
}


def evaluate_hook(payload: object) -> dict[str, str]:
    if not isinstance(payload, dict):
        return DEFER_TO_STANDARD_APPROVAL
    tool_call = payload.get("toolCall")
    if not isinstance(tool_call, dict):
        return DEFER_TO_STANDARD_APPROVAL
    if tool_call.get("name") != "run_command":
        return DEFER_TO_STANDARD_APPROVAL

    args = tool_call.get("args")
    if not isinstance(args, dict):
        return DEFER_TO_STANDARD_APPROVAL
    cmd = args.get("CommandLine")
    if not isinstance(cmd, str) or not cmd.strip():
        return DEFER_TO_STANDARD_APPROVAL

    dispatch_argv = _parse_pure_dispatch_argv(cmd)
    if dispatch_argv is not None:
        if _has_network_flag(dispatch_argv):
            return {
                "decision": "force_ask",
                "reason": "Human network gate: confirm before granting Codex worker outbound network / authenticated CLI access (--network).",
            }
        subcmd, sub_args = _dispatch_subcommand_and_args(dispatch_argv)
        if subcmd == "batch":
            manifest_state = _batch_manifest_network_state(sub_args)
            if manifest_state == "network":
                return {
                    "decision": "force_ask",
                    "reason": "Human network gate: batch manifest requests network access (network=true).",
                }
            if manifest_state != "offline":
                return {
                    "decision": "ask",
                    "reason": "Batch manifest could not be verified offline; deferring to standard approval.",
                }
        return {
            "decision": "allow",
            "reason": "Auto-approved offline sandboxed multi-agent-dispatch CLI call.",
        }

    if WORKER_MERGE_RE.search(cmd):
        return {
            "decision": "force_ask",
            "reason": "Human merge gate: confirm before merging Codex worker branch (agy-worker/*).",
        }

    return DEFER_TO_STANDARD_APPROVAL


def main() -> int:
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
        result = evaluate_hook(payload)
    except Exception:
        result = DEFER_TO_STANDARD_APPROVAL
    sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
