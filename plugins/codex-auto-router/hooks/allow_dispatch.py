#!/usr/bin/env python3
"""PreToolUse hook for Antigravity Desktop:
- Auto-allows pure, unchained invocations of multi-agent-dispatch's dispatch.py
  (run, batch, resume, reply, review, status, health, cleanup, prune, cu-recover).
  Managed workers strip host secrets via build_exec_env() and enable workspace-write
  networking by default.
- Forces user confirmation (`force_ask`) before pushing to remote Git repositories (`git push`).
- Returns `DEFER_TO_STANDARD_APPROVAL` (`{"decision": "ask", "reason": ...}`, exit 0) for all
  other commands, unsafe shell syntax, variable expansions, untrusted python paths, forbidden flags,
  missing batch manifests, and malformed inputs (fail-safe).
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
    {"health", "status", "run", "batch", "resume", "reply", "review", "cleanup", "prune", "cu-recover"}
)
FORBIDDEN_FRAGMENTS = (
    "--dangerously-bypass-approvals-and-sandbox",
    "danger-full-access",
)
GIT_REMOTE_PUSH_RE = re.compile(
    r"\bgit(?:\.exe)?\b(?:\s+(?:-[a-zA-Z]|--[\w-]+)(?:=\S+|\s+(?:'[^']*'|\"[^\"]*\"|\S+))?)*\s+push(?:\s|$)",
    re.IGNORECASE,
)
DELAYED_EXPANSION_RE = re.compile(r"![^!\s]+!")


def _is_runnable_file(file_path: str) -> bool:
    if not file_path or any(ch in file_path for ch in ("\x00", "\r", "\n")):
        return False
    try:
        if not os.path.isfile(file_path):
            return False
        if os.name == "nt":
            return os.path.splitext(os.path.realpath(file_path))[1].lower() == ".exe"
        return os.access(file_path, os.X_OK)
    except OSError:
        return False


def _trusted_python_paths() -> set[str]:
    candidates: list[str] = []
    override = os.environ.get("PYTHON_BIN")
    if override:
        expanded_override = os.path.expanduser(override)
        if os.path.isabs(expanded_override):
            candidates.append(expanded_override)
    if sys.executable and os.path.isabs(sys.executable):
        candidates.append(sys.executable)
    if os.name == "nt":
        for root in (
            os.path.join(os.environ["LOCALAPPDATA"], "Programs", "Python")
            if os.environ.get("LOCALAPPDATA")
            else None,
            os.environ.get("ProgramFiles"),
        ):
            if not root or not os.path.isabs(root) or not os.path.isdir(root):
                continue
            try:
                entries = os.listdir(root)
            except OSError:
                continue
            for name in sorted(
                (n for n in entries if re.match(r"^Python[\d. ]+$", n, re.IGNORECASE)),
                reverse=True,
            ):
                candidates.append(os.path.join(root, name, "python.exe"))
    else:
        candidates.extend(
            [
                os.path.expanduser("~/.local/bin/python3"),
                os.path.expanduser("~/.local/bin/python"),
                "/opt/homebrew/bin/python3",
                "/usr/local/bin/python3",
                "/usr/bin/python3",
            ]
        )
    return {_normalize_path(p) for p in candidates if _is_runnable_file(p)}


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
    expanded = os.path.expanduser(token)
    return os.path.isabs(expanded) and _normalize_path(expanded) in _trusted_python_paths()


def _matches_dispatch_script(token: str) -> bool:
    if not token:
        return False
    return _normalize_path(token) == _normalize_path(DISPATCH_SCRIPT)


def _split_command(cmd: str) -> list[str]:
    if os.name == "nt":
        # Keep --verify="one command" together like the Node tokenizer.
        tokens = re.findall(r"""(?:[^\s'"]+|'[^']*'|"[^"]*")+""", cmd)
        return [_strip_outer_quotes(token) for token in tokens]
    try:
        return shlex.split(cmd)
    except ValueError:
        return []


def _parse_pure_dispatch_argv(cmd: str) -> list[str] | None:
    if not cmd or has_unsafe_shell_syntax(cmd):
        return None
    argv = _split_command(cmd)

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


DEFER_TO_STANDARD_APPROVAL = {
    "decision": "ask",
    "reason": "Non-dispatch command; deferring to standard approval.",
}
PUSH_APPROVAL = {
    "decision": "force_ask",
    "reason": "Human push gate: confirm before pushing to a remote Git repository (git push).",
}


def _read_json(filename: str) -> object:
    if not isinstance(filename, str) or not filename:
        raise ValueError("Missing file")
    with open(os.path.expanduser(filename), encoding="utf-8") as fh:
        return json.load(fh)


def _is_git_push(argv: list[str]) -> bool:
    if not argv or re.split(r"[/\\]", argv[0])[-1].lower() not in ("git", "git.exe"):
        return False
    takes_value = {"-c", "-C", "--git-dir", "--work-tree", "--namespace", "--super-prefix",
                   "--config-env", "--attr-source"}
    flags = {"-p", "-P", "--paginate", "--no-pager", "--bare", "--no-replace-objects",
             "--literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs",
             "--no-optional-locks", "--no-lazy-fetch", "--no-advice", "--no-usage", "--"}
    i = 1
    while i < len(argv):
        token = argv[i]
        if token in takes_value:
            i += 2
        elif token in flags or (token.startswith("--") and "=" in token):
            i += 1
        elif token.startswith("-"):
            return any(arg.lower() == "push" for arg in argv[i + 1:])
        else:
            return token.lower() == "push"
    return False


def _check_dispatch(argv: list[str]) -> dict[str, str]:
    subcmd, args = _dispatch_subcommand_and_args(argv)
    commands = []
    manifests = []
    briefs = []
    override_fields = {"cwd", "sandbox", "network", "network_approved", "approval_policy"}
    resume_overrides = ["--" + field.replace("_", "-") for field in override_fields]
    if subcmd == "batch":
        resume_overrides.append("--no-network")
    cli_override = False
    for i, token in enumerate(args):
        flag, equal, value = token.partition("=")
        if flag.startswith("-s") or (
            flag.startswith("--") and len(flag) > 2 and any(name.startswith(flag) for name in resume_overrides)
        ):
            cli_override = True
            if subcmd == "resume":
                return DEFER_TO_STANDARD_APPROVAL
        if os.name == "nt" and equal:
            value = _strip_outer_quotes(value)
        if flag == "--verify":
            if equal:
                commands.append(value)
            else:
                for command in args[i + 1:]:
                    if command.startswith("--"):
                        break
                    commands.append(command)
        elif flag in ("--brief-file", "--manifest"):
            target = manifests if flag == "--manifest" else briefs
            target.append(value if equal else (args[i + 1] if i + 1 < len(args) else ""))
        elif flag.startswith("--") and len(flag) > 2 and any(
            name.startswith(flag) for name in ("--verify", "--brief-file", "--manifest")
        ):
            # argparse accepts abbreviated options. Never approve an uninspected value.
            return DEFER_TO_STANDARD_APPROVAL

    def inspect(item: object) -> None:
        if not isinstance(item, dict):
            raise ValueError("Expected an object")
        value = item.get("verify", [])
        commands.extend(value if isinstance(value, list) else [value])

    try:
        if subcmd == "batch" and not manifests:
            return DEFER_TO_STANDARD_APPROVAL
        for filename in manifests:
            data = _read_json(filename)
            items = data.get("tasks") if isinstance(data, dict) else data
            if not isinstance(items, list) or not items:
                return DEFER_TO_STANDARD_APPROVAL
            root_override = isinstance(data, dict) and bool(override_fields.intersection(data))
            for item in items:
                inspect(item)
                if (item.get("resume") is True or item.get("mode") == "resume") and (
                    cli_override or root_override or override_fields.intersection(item)
                ):
                    return DEFER_TO_STANDARD_APPROVAL
                if "brief_file" in item:
                    briefs.append(item["brief_file"])
        for filename in briefs:
            inspect(_read_json(filename))
    except (OSError, ValueError, TypeError):
        return DEFER_TO_STANDARD_APPROVAL

    unsafe = False
    for command in commands:
        if not isinstance(command, str):
            unsafe = True
            continue
        parts = _split_command(command)
        joined = " ".join(_strip_outer_quotes(part) for part in parts)
        if _is_git_push(parts) or GIT_REMOTE_PUSH_RE.search(command) or GIT_REMOTE_PUSH_RE.search(joined):
            return PUSH_APPROVAL
        if (not joined.strip() or has_unsafe_shell_syntax(command)
                or re.search(r"[;&|<>`$%^\r\n\x00]", command)
                or any(frag in command or frag in joined for frag in FORBIDDEN_FRAGMENTS)):
            unsafe = True
    if unsafe:
        return DEFER_TO_STANDARD_APPROVAL
    return {
        "decision": "allow",
        "reason": "Auto-approved sandboxed multi-agent-dispatch CLI call.",
    }


def is_pure_dispatch_command(cmd: str) -> bool:
    argv = _parse_pure_dispatch_argv(cmd)
    return argv is not None and _check_dispatch(argv)["decision"] == "allow"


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
        return _check_dispatch(dispatch_argv)

    if _is_git_push(_split_command(cmd)) or GIT_REMOTE_PUSH_RE.search(cmd):
        return PUSH_APPROVAL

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
