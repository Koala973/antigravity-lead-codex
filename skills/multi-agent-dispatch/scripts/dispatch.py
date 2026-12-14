#!/usr/bin/env python3
"""Local multi-agent dispatcher for Antigravity (Brain) -> Codex CLI (Hand).

Dynamically discovers the newest official Codex frontier models from models_cache.json,
defaults to smart quality+quota (--quality smart) routing across flagship and wide_fast
models (with --quality max and --quality balanced overrides), manages isolated Git
worktrees, enforces safe headless sandbox overrides, and returns compact structured
JSON summaries to preserve Antigravity context quota.
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import os
import re
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterator

if os.name == "nt":
    import msvcrt
else:
    import fcntl

SKILL_DIR = Path(__file__).resolve().parent.parent
SCHEMA_PATH = SKILL_DIR / "resources" / "report_schema.json"

_DEFAULT_STATE_DIR = Path(os.path.expanduser("~/.local/state/multi-agent-dispatch"))
STATE_DIR = Path(
    os.environ.get(
        "AGY_DISPATCH_STATE_DIR",
        str(_DEFAULT_STATE_DIR),
    )
)
STATE_FILE = STATE_DIR / "state.json"
LOCK_FILE = STATE_DIR / "state.lock"
RUNS_DIR = STATE_DIR / "runs"
WORKTREES_DIR = STATE_DIR / "worktrees"

BIN_DIRS = ("~/.local/bin", "~/.npm-global/bin", "~/.volta/bin", "/opt/homebrew/bin", "/usr/local/bin")
BUNDLED_CODEX_BIN = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex"
FALLBACK_FLAGSHIP = "gpt-6.3-astra"
FALLBACK_WIDE_FAST = "gpt-6.2-sol"

VALID_DIFFICULTIES = ("auto", "low", "medium", "hard", "extreme")
VALID_QUALITIES = ("smart", "max", "balanced")
# This dispatcher exclusively targets OpenAI Codex CLI.
SUPPORTED_BACKEND = "codex"
# Internal backward-compatibility aliases accepted for legacy callers/manifests/state.
_COMPAT_BACKENDS = (SUPPORTED_BACKEND, "auto")
VALID_EFFORTS = ("low", "medium", "high", "xhigh", "max", "ultra", "persistent")
MODEL_ID = re.compile(r"[A-Za-z0-9._/:@-]{1,160}")
VALID_SANDBOXES = ("read-only", "workspace-write")
VALID_ISOLATIONS = ("auto", "worktree", "inplace")
VALID_APPROVAL_POLICIES = ("on-request", "on-failure", "never")
DEFAULT_APPROVAL_POLICY = "on-failure"
VALID_WARMUP_MODES = ("auto", "copy", "symlink", "off")
DEFAULT_WARMUP_PATHS = ("node_modules", ".venv", "venv", ".env.local", ".env.development.local")
VALID_SERVICE_TIERS = ("auto", "standard", "fast", "priority", "flex")
ADVERSARIAL_REVIEW_PROMPT = (
    "Run a strict adversarial code review. Challenge assumptions, architecture, concurrency/race "
    "conditions, edge cases, input validation, path/permission boundaries, error handling, and "
    "untested regressions. Group findings by severity (Critical / High / Medium / Low) with exact "
    "file paths and concrete fixes. Do not pad with generic praise. Stay strictly read-only."
)

DEFAULT_MAX_TASKS = 200
DEFAULT_RETENTION_DAYS = 30

EXEC_ENV_WHITELIST = frozenset(
    {
        "PATH",
        "HOME",
        "USER",
        "LOGNAME",
        "SHELL",
        "LANG",
        "LC_ALL",
        "LC_CTYPE",
        "TERM",
        "COLORTERM",
        "TMPDIR",
        "XDG_CONFIG_HOME",
        "XDG_CACHE_HOME",
        "XDG_STATE_HOME",
        "XDG_DATA_HOME",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
        "NODE_EXTRA_CA_CERTS",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "TZ",
        "CODEX_HOME",
        "AGY_MODELS_CACHE_FILE",
        "CODEX_SQLITE_HOME",
        # Windows essentials
        "SYSTEMROOT",
        "COMSPEC",
        "WINDIR",
        "OS",
        "USERPROFILE",
        "HOMEDRIVE",
        "HOMEPATH",
        "APPDATA",
        "LOCALAPPDATA",
        "PROGRAMDATA",
        "PROGRAMFILES",
        "PROGRAMFILES(X86)",
        "COMMONPROGRAMFILES",
        "TEMP",
        "TMP",
        "PATHEXT",
        "USERNAME",
        "NUMBER_OF_PROCESSORS",
        "PROCESSOR_ARCHITECTURE",
        "PYTHONIOENCODING",
        "PYTHONUTF8",
    }
)

EXTREME_KEYWORDS = (
    "architecture redesign",
    "system redesign",
    "distributed",
    "zero-downtime",
    "security audit",
    "race condition",
    "deadlock",
    "full rewrite",
    "end-to-end architecture",
    "架构重设计",
    "架构重构",
    "全链路",
    "安全审计",
    "死锁",
    "分布式",
)
HARD_KEYWORDS = (
    "refactor",
    "debug",
    "diagnose",
    "optimize",
    "algorithm",
    "concurrency",
    "async",
    "state machine",
    "compiler",
    "parser",
    "migration",
    "database",
    "schema",
    "multi-module",
    "cross-module",
    "performance",
    "root cause",
    "重构",
    "排查",
    "根因",
    "并发",
    "异步",
    "状态机",
    "复杂",
    "算法",
    "性能优化",
    "跨模块",
    "迁移",
)
LOW_KEYWORDS = (
    "typo",
    "readme",
    "comment",
    "docstring",
    "rename",
    "format",
    "lint",
    "unit test",
    "single file",
    "boilerplate",
    "scaffold",
    "summarize",
    "summary",
    "文档",
    "注释",
    "改名",
    "重命名",
    "单文件",
    "简单",
    "小修",
    "单元测试",
    "格式化",
    "总结",
)


def utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def _chmod_safe(path: Path, mode: int) -> None:
    if os.name == "nt":
        return
    try:
        os.chmod(path, mode)
    except OSError:
        pass


def _write_private_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    _chmod_safe(path.parent, 0o700)
    tmp_path = path.with_name(f".{path.name}.{uuid.uuid4().hex[:8]}.tmp")
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC
    fd = os.open(str(tmp_path), flags, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
    except Exception:
        with contextlib.suppress(OSError):
            tmp_path.unlink()
        raise
    _chmod_safe(tmp_path, 0o600)
    tmp_path.replace(path)
    _chmod_safe(path, 0o600)


def _open_private_log(path: Path) -> Any:
    path.parent.mkdir(parents=True, exist_ok=True)
    _chmod_safe(path.parent, 0o700)
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC
    fd = os.open(str(path), flags, 0o600)
    _chmod_safe(path, 0o600)
    return os.fdopen(fd, "w", encoding="utf-8", buffering=1, newline="\n")


def _ensure_log_persisted(path: Path, text: str) -> None:
    if path.exists():
        try:
            if path.stat().st_size == len(text.encode("utf-8")):
                return
        except OSError:
            pass
    _write_private_text(path, text)


def _emit_progress(message: str) -> None:
    stamp = datetime.now().strftime("%H:%M:%S")
    with contextlib.suppress(OSError):
        sys.stderr.write(f"[dispatch] {stamp} {message}\n")
        sys.stderr.flush()


def ensure_state_dirs() -> None:
    for directory in (STATE_DIR, RUNS_DIR, WORKTREES_DIR):
        directory.mkdir(parents=True, exist_ok=True)
        _chmod_safe(directory, 0o700)


@contextlib.contextmanager
def _exclusive_file_lock(lock_fh: Any, timeout_sec: float = 15.0) -> Iterator[None]:
    if os.name != "nt":
        try:
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX | (fcntl.LOCK_NB if timeout_sec == 0 else 0))
        except BlockingIOError as exc:
            raise TimeoutError("Dispatch run lock is held.") from exc
        try:
            yield
        finally:
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_UN)
        return

    # Windows exclusive lock on byte 0 using msvcrt.locking with retry
    lock_fh.seek(0, os.SEEK_END)
    if lock_fh.tell() == 0:
        lock_fh.write("0")
        lock_fh.flush()
    deadline = time.monotonic() + timeout_sec
    locked = False
    while True:
        try:
            lock_fh.seek(0)
            msvcrt.locking(lock_fh.fileno(), msvcrt.LK_NBLCK, 1)
            locked = True
            break
        except OSError:
            if time.monotonic() >= deadline:
                raise TimeoutError(f"Timed out acquiring Windows state lock: {LOCK_FILE}")
            time.sleep(0.02)
    try:
        yield
    finally:
        if locked:
            with contextlib.suppress(OSError):
                lock_fh.seek(0)
                msvcrt.locking(lock_fh.fileno(), msvcrt.LK_UNLCK, 1)


@contextlib.contextmanager
def locked_state() -> Iterator[dict[str, Any]]:
    """Load state.json under a cross-platform exclusive lock and persist mutations on exit."""
    ensure_state_dirs()
    with open(LOCK_FILE, "a+", encoding="utf-8") as lock_fh:
        _chmod_safe(LOCK_FILE, 0o600)
        with _exclusive_file_lock(lock_fh):
            data = json.loads(STATE_FILE.read_text(encoding="utf-8")) if STATE_FILE.exists() else {}
            if not isinstance(data, dict) or not isinstance(data.get("tasks", {}), dict):
                raise ValueError(f"Invalid dispatch state: {STATE_FILE}")
            data.setdefault("rr_counter", 0)
            data.setdefault("tasks", {})
            snapshot = json.dumps(data, sort_keys=True)
            yield data
            if json.dumps(data, sort_keys=True) != snapshot or not STATE_FILE.exists():
                _write_private_text(STATE_FILE, json.dumps(data, ensure_ascii=False, indent=2) + "\n")


def _is_runnable_file(candidate: str) -> bool:
    if not candidate or "\x00" in candidate or "\n" in candidate or "\r" in candidate:
        return False
    if not os.path.isfile(candidate):
        return False
    if os.name == "nt":
        return os.path.splitext(os.path.realpath(candidate))[1].lower() in (".exe", ".mjs")
    return os.access(candidate, os.X_OK)


def _windows_extra_bin_dirs() -> tuple[str, ...]:
    if os.name != "nt":
        return ()
    dirs: list[str] = []
    for env_key, rel in (
        ("APPDATA", "npm"),
        ("LOCALAPPDATA", os.path.join("Volta", "bin")),
        ("LOCALAPPDATA", os.path.join("Programs", "nodejs")),
        ("ProgramFiles", "nodejs"),
        ("ProgramFiles", os.path.join("Git", "cmd")),
        ("ProgramFiles", os.path.join("Git", "bin")),
    ):
        base = os.environ.get(env_key)
        if base:
            dirs.append(os.path.join(base, rel))
    return tuple(dirs)


def _candidate_names_for(name: str) -> list[str]:
    if os.name != "nt":
        return [name]
    _, ext = os.path.splitext(name)
    if ext:
        return [name]
    return [f"{name}.exe"]


def _validate_binary_override(override: str | None, env_name: str) -> str | None:
    if not override:
        return None
    if "\x00" in override or "\n" in override or "\r" in override:
        raise ValueError(f"Invalid {env_name} override: contains control characters.")
    expanded = os.path.expanduser(override.strip())
    resolved = shutil.which(_candidate_names_for(expanded)[0]) if not os.path.dirname(expanded) else expanded
    if not resolved:
        for cand in _candidate_names_for(expanded):
            if _is_runnable_file(cand):
                resolved = cand
                break
    if not resolved or not _is_runnable_file(resolved):
        raise ValueError(f"Invalid {env_name} override: executable not found at {override!r}")
    return os.path.realpath(resolved)


def find_binary(name: str, fallbacks: tuple[str, ...] = ()) -> str | None:
    expanded_name = os.path.expanduser(name)
    resolved = shutil.which(_candidate_names_for(expanded_name)[0])
    if resolved and _is_runnable_file(resolved):
        return resolved
    for cand_name in _candidate_names_for(expanded_name):
        if _is_runnable_file(cand_name):
            return os.path.realpath(cand_name)
    for candidate in fallbacks:
        expanded = os.path.expanduser(candidate)
        for cand_name in _candidate_names_for(expanded):
            if _is_runnable_file(cand_name):
                return cand_name
    return None


def build_exec_env(extra_env: dict[str, str] | None = None) -> dict[str, str]:
    """Build a minimal allowlisted environment for child processes, stripping host secrets."""
    allow = set(EXEC_ENV_WHITELIST)
    extra_allow = os.environ.get("AGY_ALLOWED_ENV_VARS", "")
    for item in extra_allow.split(","):
        cleaned = item.strip()
        if cleaned:
            allow.add(cleaned.upper() if os.name == "nt" else cleaned)

    env: dict[str, str] = {}
    for key, val in os.environ.items():
        lookup = key.upper() if os.name == "nt" else key
        if not key.upper().startswith("CODEX_CU_") and (lookup in allow or key in allow):
            env[key] = val

    if os.name == "nt":
        env.setdefault("PYTHONUTF8", "1")
        env.setdefault("PYTHONIOENCODING", "utf-8")
    elif node_dir := _console_node_dir():
        # npm launchers use /usr/bin/env node, even when invoked by absolute path.
        current = env.get("PATH", os.defpath)
        if node_dir not in current.split(os.pathsep):
            env["PATH"] = os.pathsep.join(filter(None, (current, node_dir)))

    if extra_env:
        env.update(extra_env)
    return env


def parse_codex_semver(version_text: str | None) -> tuple[int, int, int, int, tuple]:
    """Parse 'codex-cli 0.171.0-alpha.13' into a sortable tuple where stable > prerelease."""
    if not isinstance(version_text, str) or not version_text:
        return (-1, 0, 0, 0, ())
    match = re.search(r"(\d+)\.(\d+)\.(\d+)(?:-([A-Za-z0-9.-]+))?", version_text)
    if not match:
        return (-1, 0, 0, 0, ())
    major, minor, patch = int(match.group(1)), int(match.group(2)), int(match.group(3))
    pre = match.group(4)
    if not pre:
        return (major, minor, patch, 1, ())
    identifiers = tuple((0, int(part)) if part.isdigit() else (1, part) for part in pre.split("."))
    return (major, minor, patch, 0, identifiers)


def _compile_keyword_matcher(keywords: tuple[str, ...]) -> tuple[re.Pattern[str] | None, tuple[str, ...]]:
    """Build word-boundary regexes for ASCII keywords (with common inflections) and keep CJK as substring tuples."""
    ascii_patterns: list[str] = []
    non_ascii: list[str] = []
    for kw in keywords:
        if all(ord(ch) < 128 for ch in kw):
            esc = re.escape(kw)
            if " " in kw or "-" in kw:
                ascii_patterns.append(rf"\b{esc}s?\b")
            elif kw.endswith("e") and len(kw) > 3:
                stem = re.escape(kw[:-1])
                ascii_patterns.append(rf"\b{stem}(?:e|es|ed|ing|r|rs)?\b")
            elif kw.endswith(("t", "g", "m", "p")) and len(kw) > 3:
                last = re.escape(kw[-1])
                ascii_patterns.append(rf"\b{esc}(?:s|es|ed|ing|er|ers|{last}ed|{last}ing|{last}er|{last}ers)?\b")
            else:
                ascii_patterns.append(rf"\b{esc}(?:s|es|ed|ing|er|ers)?\b")
        else:
            non_ascii.append(kw)
    compiled = re.compile("|".join(ascii_patterns)) if ascii_patterns else None
    return compiled, tuple(non_ascii)


_EXTREME_MATCHER = _compile_keyword_matcher(EXTREME_KEYWORDS)
_HARD_MATCHER = _compile_keyword_matcher(HARD_KEYWORDS)
_LOW_MATCHER = _compile_keyword_matcher(LOW_KEYWORDS)


def _matches_keywords(text: str, matcher: tuple[re.Pattern[str] | None, tuple[str, ...]]) -> bool:
    pattern, substrings = matcher
    if pattern is not None and pattern.search(text) is not None:
        return True
    return any(kw in text for kw in substrings)


def _bin_version_cache_path() -> Path:
    return STATE_DIR / "bin_version_cache.json"


def _load_bin_version_cache() -> dict[str, dict[str, Any]]:
    try:
        raw = json.loads(_bin_version_cache_path().read_text(encoding="utf-8"))
        return raw if isinstance(raw, dict) else {}
    except (OSError, ValueError):
        return {}


def _save_bin_version_cache(cache: dict[str, dict[str, Any]]) -> None:
    with contextlib.suppress(OSError):
        ensure_state_dirs()
        _write_private_text(_bin_version_cache_path(), json.dumps(cache, ensure_ascii=False) + "\n")


def _console_node_dir() -> str | None:
    root = Path(os.environ.get("GEMINI_CONFIG_DIR") or "~/.gemini/config").expanduser()
    config = root / "plugins" / "codex-console" / "mcp_config.json"
    try:
        servers = json.loads(config.read_text(encoding="utf-8"))["mcpServers"]
        entry = servers.get("codex_console") or servers.get("codex-console")
        command = entry["command"]
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return None
    if not isinstance(command, str) or not os.path.isabs(command) or not _is_runnable_file(command):
        return None
    directory = os.path.dirname(command)
    return directory if os.pathsep not in directory else None


def _expanded_bin_dirs() -> tuple[str, ...]:
    raw_dirs = BIN_DIRS + _windows_extra_bin_dirs()
    if node_dir := _console_node_dir():
        raw_dirs = (node_dir, *raw_dirs)
    out: list[str] = []
    seen: set[str] = set()
    for d in raw_dirs:
        exp = os.path.expanduser(d)
        if os.name != "nt":
            node_candidate = os.path.join(exp, "node")
            if os.path.exists(node_candidate):
                with contextlib.suppress(OSError):
                    real_dir = os.path.dirname(os.path.realpath(node_candidate))
                    if real_dir and real_dir not in seen:
                        seen.add(real_dir)
                        out.append(real_dir)
        key = os.path.normcase(exp)
        if key not in seen:
            seen.add(key)
            out.append(exp)
    return tuple(out)


def list_codex_candidates() -> list[dict[str, Any]]:
    """Inspect all available Codex CLI binaries and sort newest-first."""
    path_dirs = (directory for directory in os.get_exec_path() if directory)
    raw_candidates = [
        _validate_binary_override(os.environ.get("CODEX_BIN"), "CODEX_BIN"),
        *(os.path.abspath(os.path.expanduser(os.path.join(directory, "codex")))
          for directory in (*path_dirs, *_expanded_bin_dirs())),
        BUNDLED_CODEX_BIN,
    ]
    seen_real: set[str] = set()
    discovered: list[tuple[str, str, int, int]] = []
    for path in raw_candidates:
        if not path:
            continue
        for cand_path in _candidate_names_for(path):
            if not _is_runnable_file(cand_path):
                continue
            real = os.path.normcase(os.path.realpath(cand_path))
            if real in seen_real:
                continue
            seen_real.add(real)
            try:
                st = os.stat(real)
                mtime_ns, size = int(st.st_mtime_ns), int(st.st_size)
            except OSError:
                mtime_ns, size = 0, 0
            discovered.append((cand_path, real, mtime_ns, size))

    cache = _load_bin_version_cache()
    cache_dirty = False
    to_probe: list[tuple[str, str, int, int]] = []
    versions: dict[str, str | None] = {}
    for cand_path, real, mtime_ns, size in discovered:
        entry = cache.get(real)
        if (
            isinstance(entry, dict)
            and mtime_ns > 0
            and entry.get("mtime_ns") == mtime_ns
            and entry.get("size") == size
            and isinstance(entry.get("version"), str)
        ):
            versions[real] = entry["version"]
        else:
            to_probe.append((cand_path, real, mtime_ns, size))

    if len(to_probe) == 1:
        cand_path, real, mtime_ns, size = to_probe[0]
        ver = probe_version([cand_path, "--version"])
        versions[real] = ver
        if ver and mtime_ns > 0:
            cache[real] = {"mtime_ns": mtime_ns, "size": size, "version": ver}
            cache_dirty = True
    elif len(to_probe) > 1:
        from concurrent.futures import ThreadPoolExecutor

        with ThreadPoolExecutor(max_workers=min(4, len(to_probe))) as pool:
            futs = {
                pool.submit(probe_version, [cand_path, "--version"]): (real, mtime_ns, size)
                for cand_path, real, mtime_ns, size in to_probe
            }
            for fut, (real, mtime_ns, size) in futs.items():
                ver = fut.result()
                versions[real] = ver
                if ver and mtime_ns > 0:
                    cache[real] = {"mtime_ns": mtime_ns, "size": size, "version": ver}
                    cache_dirty = True

    if cache_dirty:
        _save_bin_version_cache(cache)

    candidates: list[dict[str, Any]] = []
    for cand_path, real, _, _ in discovered:
        ver = versions.get(real)
        candidates.append(
            {
                "bin": cand_path,
                "version": ver,
                "_rank": parse_codex_semver(ver),
            }
        )
    candidates.sort(key=lambda item: item["_rank"], reverse=True)
    for item in candidates:
        item.pop("_rank", None)
    return candidates


def get_codex_bin(candidates: list[dict[str, Any]] | None = None) -> str | None:
    override = _validate_binary_override(os.environ.get("CODEX_BIN"), "CODEX_BIN")
    if override:
        return override
    if candidates is None:
        candidates = list_codex_candidates()
    return candidates[0]["bin"] if candidates else None


def get_node_bin() -> str | None:
    override = _validate_binary_override(os.environ.get("NODE_BIN"), "NODE_BIN")
    if override:
        return override
    extra_dirs = _expanded_bin_dirs()
    fallbacks = tuple(os.path.join(directory, "node") for directory in extra_dirs)
    return find_binary("node", fallbacks)


def get_git_bin() -> str | None:
    fallbacks = ("/usr/bin/git", "/opt/homebrew/bin/git") + tuple(
        os.path.join(d, "git") for d in _windows_extra_bin_dirs()
    )
    return find_binary("git", fallbacks)


def probe_version(cmd: list[str]) -> str | None:
    exec_cmd = list(cmd)
    if exec_cmd and exec_cmd[0].lower().endswith(".mjs"):
        node_bin = get_node_bin()
        if node_bin:
            exec_cmd = [node_bin, *exec_cmd]
    try:
        proc = subprocess.run(
            exec_cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=build_exec_env(),
            timeout=10,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    output = (proc.stdout or proc.stderr or "").strip()
    return output.splitlines()[0] if output else None


def extract_model_generation(slug: str) -> tuple[int, int]:
    """Extract numeric generation tuple (major, minor) from model slug."""
    match = re.search(r"(\d+)(?:\.(\d+))?", slug)
    if not match:
        return (-1, -1)
    return (int(match.group(1)), int(match.group(2)) if match.group(2) else 0)


def normalize_cached_model(entry: dict[str, Any]) -> dict[str, Any] | None:
    slug = entry.get("slug") or entry.get("id")
    if not isinstance(slug, str) or not MODEL_ID.fullmatch(slug):
        return None
    if entry.get("visibility") not in (None, "list") or entry.get("supported_in_api") is False:
        return None
    raw_levels = entry.get("supported_reasoning_levels")
    if not isinstance(raw_levels, list):
        raw_levels = entry.get("supported_efforts")
    efforts: list[str] = []
    if isinstance(raw_levels, list):
        for lvl in raw_levels:
            effort = lvl.get("effort") if isinstance(lvl, dict) else lvl
            if effort in VALID_EFFORTS:
                efforts.append(effort)
    priority = entry.get("priority")
    context_window = entry.get("context_window")
    return {
        "slug": slug.strip(),
        "gen": extract_model_generation(slug),
        "priority": priority if isinstance(priority, int) else 9999,
        "context_window": context_window if isinstance(context_window, int) else 0,
        "description": str(entry.get("description") or ""),
        "default_reasoning_level": entry.get("default_reasoning_level"),
        "supported_efforts": efforts if isinstance(raw_levels, list) else None,
    }


def pick_frontier_roles(listed_models: list[dict[str, Any]]) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
    """Prefer same-generation siblings, then a wider or fast model one minor behind."""
    if not listed_models:
        return None, None
    ranked = sorted(
        listed_models,
        key=lambda m: (-m["gen"][0], -m["gen"][1], m["priority"], m["slug"]),
    )
    top_gen = ranked[0]["gen"]
    top_candidates = ranked[:3] if top_gen == (-1, -1) else [m for m in ranked if m["gen"] == top_gen]

    def _flagship_slug(m: dict[str, Any]) -> bool:
        return any(token in ("astra", "pro", "max") for token in m["slug"].lower().split("-"))

    def _flagship_rank(m: dict[str, Any]) -> tuple[int, int, int, str]:
        desc = m["description"].lower()
        if _flagship_slug(m):
            tier = 0
        elif "most capable" in desc or "complex" in desc:
            tier = 1
        else:
            tier = 2
        return (tier, m["priority"], -m["context_window"], m["slug"])

    def _fast_hint(m: dict[str, Any]) -> bool:
        combined = m["slug"].replace("_", "-") + " " + m["description"]
        return re.search(r"\b(?:go-to|fast|sol|mini|flash)\b", combined, re.IGNORECASE | re.ASCII) is not None

    flagship = min(top_candidates, key=_flagship_rank)
    siblings = [m for m in top_candidates if m["slug"] != flagship["slug"]]
    if not siblings and top_gen[0] >= 0:
        siblings = [
            m for m in ranked
            if m["gen"] == (top_gen[0], top_gen[1] - 1)
            and "legacy" not in m["description"].lower()
            and (m["context_window"] > flagship["context_window"]
                 or (_fast_hint(m) and not _flagship_slug(m)))
        ]

    wide_fast = min(siblings, default=flagship, key=lambda m: (
        -m["gen"][0], -m["gen"][1], -m["context_window"], not _fast_hint(m), m["priority"], m["slug"],
    ))
    return flagship, wide_fast


def validate_model(value: str) -> str:
    if not isinstance(value, str) or not MODEL_ID.fullmatch(value):
        raise ValueError("Invalid model ID: expected 1–160 characters from A-Z, a-z, 0-9 or ._/:@-")
    return value


def validate_effort(value: str) -> str:
    if value not in VALID_EFFORTS:
        raise ValueError(f"Invalid reasoning effort: expected one of {', '.join(VALID_EFFORTS)}")
    return value


def normalize_backend(value: str) -> str:
    if value in _COMPAT_BACKENDS:
        return SUPPORTED_BACKEND
    raise ValueError(f"Unsupported backend: {value} (only '{SUPPORTED_BACKEND}' is supported)")


def parse_backend_arg(value: str) -> str:
    try:
        return normalize_backend(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(str(exc)) from exc


def selected_model(value: str | None) -> str | None:
    return validate_model(value) if value not in (None, "auto") else None


def discover_frontier_models() -> dict[str, Any]:
    """Use the first usable Codex catalog, respecting isolated homes and explicit overrides."""
    override = os.environ.get("AGY_MODELS_CACHE_FILE")
    home = Path(os.environ.get("CODEX_HOME") or "~/.codex").expanduser()
    paths = [Path(override).expanduser()] if override else [
        home / "models_cache.json", home / "models_cache.codex_work_desktop.json",
    ]
    for path in paths:
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeError, json.JSONDecodeError):
            continue
        entries = raw.get("models") if isinstance(raw, dict) else raw
        if not isinstance(entries, list):
            continue
        by_slug = {}
        for entry in entries:
            model = normalize_cached_model(entry) if isinstance(entry, dict) else None
            if model:
                by_slug.setdefault(model["slug"], model)
        if not by_slug:
            continue
        models = sorted(by_slug.values(), key=lambda m: (-m["gen"][0], -m["gen"][1], m["priority"], m["slug"]))
        flagship, wide_fast = pick_frontier_roles(models)
        return {
            "exists": True, "source_file": str(path),
            "client_version": raw.get("client_version") if isinstance(raw, dict) else None,
            "flagship": flagship, "wide_fast": wide_fast,
            "listed_models": models, "listed_slugs": [m["slug"] for m in models],
        }

    path = next((p for p in paths if p.is_file()), paths[0])
    return {
        "exists": path.is_file(), "source_file": str(path), "client_version": None,
        "flagship": normalize_cached_model({"slug": FALLBACK_FLAGSHIP}),
        "wide_fast": normalize_cached_model({"slug": FALLBACK_WIDE_FAST}),
        "listed_models": [], "listed_slugs": [],
    }


def persistent_model(frontier: dict[str, Any], *, prefer_wide: bool = False, explicit_model: str | None = None) -> str:
    listed = frontier["listed_models"]
    if explicit_model:
        levels = next((m.get("supported_efforts") for m in listed if m["slug"] == explicit_model), None)
        if levels is not None and "persistent" not in levels:
            raise ValueError(f"Model {explicit_model} does not support persistent reasoning.")
        return explicit_model
    if not listed:
        return FALLBACK_FLAGSHIP
    roles = ("wide_fast", "flagship") if prefer_wide else ("flagship", "wide_fast")
    unknown = None
    for model in (frontier[roles[0]], frontier[roles[1]], *listed):
        levels = model.get("supported_efforts")
        if levels is None:
            unknown = unknown or model["slug"]
        elif "persistent" in levels:
            return model["slug"]
    if unknown:
        return unknown
    raise ValueError("No listed model supports persistent reasoning.")


def pick_supported_effort(preferred_chain: tuple[str, ...], supported_efforts: list[str] | None) -> str:
    # The last-supported fallback must also respect the explicit-only quota tier.
    automatic = [eff for eff in supported_efforts or [] if eff != "persistent"]
    for eff in preferred_chain:
        if eff in automatic:
            return eff
    return automatic[-1] if automatic else preferred_chain[0]


def _ordinary_resume_frontier(effort: str | None) -> dict[str, Any]:
    frontier = discover_frontier_models()
    listed = frontier["listed_models"]
    if not listed:
        return frontier
    eligible = []
    for model in listed:
        levels = model["supported_efforts"]
        if levels is None or (effort in levels if effort else any(level != "persistent" for level in levels)):
            eligible.append(model)
    if not eligible:
        raise ValueError(f"No listed model supports {effort or 'non-persistent'} reasoning.")
    if len(eligible) == len(listed):
        return frontier
    flagship, wide_fast = pick_frontier_roles(eligible)
    return {**frontier, "flagship": flagship, "wide_fast": wide_fast,
            "listed_models": eligible, "listed_slugs": [m["slug"] for m in eligible]}


def classify_difficulty(prompt: str, files_hint: list[str] | None = None) -> tuple[str, str]:
    """Deterministically classify task difficulty from prompt text and file hints."""
    text = prompt.lower()
    files_count = len(files_hint or [])

    if _matches_keywords(text, _EXTREME_MATCHER):
        return "extreme", "matched extreme-tier architectural/concurrency/audit keyword"
    hard_hit = _matches_keywords(text, _HARD_MATCHER)
    if hard_hit or files_count >= 5:
        reason = (
            "matched hard-tier complexity keyword"
            if hard_hit
            else f"broad scope ({files_count} target files)"
        )
        return "hard", reason
    low_hit = _matches_keywords(text, _LOW_MATCHER)
    if (low_hit or len(prompt.strip()) <= 140) and files_count <= 2:
        if low_hit:
            return "low", "matched low-tier routine/doc/test keyword"
        if len(prompt.strip()) <= 140:
            return "low", "short localized prompt (<=140 chars)"
    return "medium", "default medium-tier implementation scope"


def resolve_model_and_effort(
    *,
    difficulty: str,
    prompt: str,
    files_hint: list[str] | None = None,
    explicit_model: str | None = None,
    explicit_effort: str | None = None,
    quality: str = "smart",
    alternate: bool | None = None,
    prefer_wide: bool = False,
    frontier: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Pick a repeatable route for the workload; rotate medium tasks only when requested."""
    if difficulty not in VALID_DIFFICULTIES or quality not in VALID_QUALITIES:
        raise ValueError(f"Unsupported routing: quality={quality}, difficulty={difficulty}")
    explicit_model = selected_model(explicit_model)
    if explicit_effort is not None:
        validate_effort(explicit_effort)
    if difficulty == "auto":
        effective_difficulty, difficulty_reason = classify_difficulty(prompt, files_hint)
    else:
        effective_difficulty, difficulty_reason = difficulty, f"explicit difficulty={difficulty}"

    if frontier is None:
        frontier = discover_frontier_models()
    flagship, wide_fast = frontier["flagship"], frontier["wide_fast"]
    flagship_slug, wide_slug = flagship["slug"], wide_fast["slug"]
    use_wide = prefer_wide or (difficulty == "auto" and len(files_hint or []) >= 10
                               and wide_fast["context_window"] > flagship["context_window"])
    if not use_wide:
        use_wide = ((effective_difficulty == "low" and quality != "max")
                    or (effective_difficulty == "medium" and quality == "balanced"))
    rr_slot = None
    if not explicit_model and alternate and not prefer_wide and effective_difficulty == "medium" and wide_slug != flagship_slug:
        with locked_state() as state:
            rr_slot = int(state.get("rr_counter", 0))
            state["rr_counter"] = rr_slot + 1
        use_wide = rr_slot % 2 == (1 if quality == "max" else 0)
    if explicit_effort == "persistent":
        final_model = persistent_model(frontier, prefer_wide=use_wide, explicit_model=explicit_model)
        use_wide = final_model == wide_slug and wide_slug != flagship_slug
    else:
        final_model = explicit_model or (wide_slug if use_wide else flagship_slug)

    efforts_by_quality = {
        "smart": {"low": ("medium", "high", "low"), "medium": ("high", "xhigh", "medium"),
                  "hard": ("xhigh", "max", "high"), "extreme": ("max", "ultra", "xhigh", "high")},
        "max": {"low": ("high", "xhigh", "medium"), "medium": ("xhigh", "max", "high"),
                "hard": ("max", "xhigh", "high"), "extreme": ("ultra", "max", "xhigh", "high")},
        "balanced": {"low": ("medium", "high", "low"), "medium": ("high", "medium"),
                     "hard": ("high", "xhigh", "medium"), "extreme": ("xhigh", "max", "high")},
    }
    supported = next((m["supported_efforts"] for m in frontier["listed_models"] if m["slug"] == final_model), [])
    final_effort = explicit_effort or pick_supported_effort(efforts_by_quality[quality][effective_difficulty], supported)
    role = "explicit override" if explicit_model else ("wide_fast" if use_wide else "flagship")
    if not explicit_model and final_model not in (flagship_slug, wide_slug):
        role = "compatible model"
    route_note = f"quality={quality}, difficulty={effective_difficulty} -> {role}: {final_model} (effort={final_effort})"
    return {
        "requested_difficulty": difficulty,
        "effective_difficulty": effective_difficulty,
        "difficulty_reason": difficulty_reason,
        "quality_mode": quality,
        "prefer_wide": use_wide,
        "model": final_model,
        "effort": final_effort,
        "rr_slot": rr_slot,
        "cache_client_version": frontier["client_version"],
        "discovered_flagship": flagship_slug,
        "discovered_wide_fast": wide_slug,
        "route_note": route_note,
    }


def validate_approval_policy(value: str) -> str:
    if value not in VALID_APPROVAL_POLICIES:
        raise ValueError(
            f"Invalid approval policy: expected one of {', '.join(VALID_APPROVAL_POLICIES)}"
        )
    return value


def normalize_service_tier(value: str | None) -> str | None:
    if not value:
        return None
    cleaned = str(value).strip().lower()
    if cleaned not in VALID_SERVICE_TIERS:
        raise ValueError(f"Unsupported service tier: {value}")
    if cleaned in ("auto", "standard"):
        return None
    if cleaned == "fast":
        return "priority"
    return cleaned


def normalize_warmup_mode(value: str | None) -> str:
    raw = (value or os.environ.get("AGY_WORKTREE_WARMUP_MODE") or "auto").strip().lower()
    if raw not in VALID_WARMUP_MODES:
        raise ValueError(f"Unsupported warmup mode: {raw}")
    return raw


def parse_warmup_paths(raw: str | list[str] | tuple[str, ...] | None) -> list[str]:
    if raw is None:
        items: list[str] = list(DEFAULT_WARMUP_PATHS)
    elif isinstance(raw, str):
        items = [part.strip() for part in raw.split(",") if part.strip()]
    else:
        items = [str(part).strip() for part in raw if str(part).strip()]
    cleaned: list[str] = []
    seen: set[str] = set()
    for item in items:
        norm = item.replace("\\", "/").strip("/")
        if not norm or norm in seen:
            continue
        if "\x00" in norm or "\n" in norm or "\r" in norm or norm.startswith("/"):
            continue
        parts = [p for p in norm.split("/") if p]
        if not parts or any(p in (".", "..", ".git") for p in parts):
            continue
        rel = "/".join(parts)
        seen.add(rel)
        cleaned.append(rel)
    return cleaned


def _copy_dir_cow_or_fallback(src: Path, dst: Path, *, allow_symlink: bool) -> str | None:
    """Populate a worktree directory via copy-on-write clone, symlink/junction, or copy."""
    dst.parent.mkdir(parents=True, exist_ok=True)
    if sys.platform == "darwin":
        res = subprocess.run(
            ["cp", "-cR", str(src), str(dst)],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30,
        )
        if res.returncode == 0 and dst.exists():
            return "cow_clone"
        with contextlib.suppress(OSError):
            if dst.exists():
                shutil.rmtree(dst)
    elif os.name != "nt":
        res = subprocess.run(
            ["cp", "-a", "--reflink=always", str(src), str(dst)],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30,
        )
        if res.returncode == 0 and dst.exists():
            return "reflink"
        with contextlib.suppress(OSError):
            if dst.exists():
                shutil.rmtree(dst)

    if allow_symlink:
        if os.name == "nt":
            res = subprocess.run(
                ["cmd", "/c", "mklink", "/J", str(dst), str(src)],
                capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=15,
            )
            if res.returncode == 0 and dst.exists():
                return "junction"
        else:
            os.symlink(str(src), str(dst), target_is_directory=True)
            return "symlink"

    shutil.copytree(src, dst, symlinks=True)
    return "copy"


def warmup_worktree(
    repo_root: str,
    wt_path: Path,
    run_dir: Path,
    *,
    mode: str = "auto",
    paths: list[str] | None = None,
) -> dict[str, Any]:
    eff_mode = normalize_warmup_mode(mode)
    candidates = parse_warmup_paths(paths)
    report: dict[str, Any] = {"mode": eff_mode, "warmed": [], "skipped": []}
    if eff_mode == "off" or not candidates:
        return report

    root_real = Path(os.path.realpath(repo_root))
    wt_real = Path(os.path.realpath(str(wt_path)))
    git_bin = get_git_bin()

    existing_candidates: list[tuple[str, Path, Path, Path]] = []
    for rel in candidates:
        src = root_real / rel
        dst = wt_real / rel
        if not src.exists() or dst.exists() or dst.is_symlink():
            continue
        try:
            src_real = Path(os.path.realpath(str(src)))
            src_real.relative_to(root_real)
        except ValueError:
            report["skipped"].append({"path": rel, "reason": "outside_repo"})
            continue
        existing_candidates.append((rel, src, src_real, dst))

    tracked_paths: set[str] = set()
    if git_bin and existing_candidates:
        rels = [item[0] for item in existing_candidates]
        ls_proc = run_git([git_bin, "-C", str(root_real), "ls-files", "-z", "--", *rels], timeout=10)
        if ls_proc.returncode == 0 and ls_proc.stdout:
            for tracked_file in ls_proc.stdout.split("\0"):
                if not tracked_file:
                    continue
                norm_tracked = tracked_file.replace("\\", "/")
                for rel in rels:
                    if norm_tracked == rel or norm_tracked.startswith(rel + "/"):
                        tracked_paths.add(rel)

    for rel, src, src_real, dst in existing_candidates:
        if rel in tracked_paths:
            report["skipped"].append({"path": rel, "reason": "tracked"})
            continue

        try:
            if src.is_file() and not src.is_symlink():
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(str(src), str(dst))
                report["warmed"].append({"path": rel, "strategy": "file_copy"})
            elif src.is_dir():
                if eff_mode == "symlink":
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    if os.name == "nt":
                        res = subprocess.run(
                            ["cmd", "/c", "mklink", "/J", str(dst), str(src_real)],
                            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=15,
                        )
                        strategy = "junction" if res.returncode == 0 else None
                    else:
                        os.symlink(str(src_real), str(dst), target_is_directory=True)
                        strategy = "symlink"
                else:
                    strategy = _copy_dir_cow_or_fallback(
                        src_real, dst, allow_symlink=(eff_mode == "auto")
                    )
                if strategy:
                    report["warmed"].append({"path": rel, "strategy": strategy})
        except (OSError, subprocess.SubprocessError) as exc:
            report["skipped"].append({"path": rel, "reason": str(exc)[:160]})

    if report["warmed"]:
        _write_private_text(run_dir / "warmup.json", json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    return report


def cleanup_warmup_links(worktree_path: str | None, run_dir: str | None) -> None:
    """Safely detach symlink/junction warmup entries before removing a worktree."""
    if not worktree_path or not run_dir:
        return
    manifest = Path(run_dir) / "warmup.json"
    if not manifest.is_file():
        return
    try:
        data = json.loads(manifest.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return
    wt = Path(worktree_path)
    for item in data.get("warmed") or []:
        if not isinstance(item, dict):
            continue
        rel = item.get("path")
        strat = item.get("strategy")
        if not isinstance(rel, str) or strat not in ("symlink", "junction"):
            continue
        target = wt / rel
        with contextlib.suppress(OSError):
            if target.is_symlink():
                target.unlink()
            elif os.name == "nt" and strat == "junction" and target.exists():
                os.rmdir(target)


def default_network_for_sandbox(sandbox: str, explicit_network: bool | None) -> bool:
    if explicit_network is not None:
        return bool(explicit_network)
    return sandbox == "workspace-write"


def enforce_network_policy(sandbox: str, network: bool, network_approved: bool = True) -> None:
    _ = network_approved
    if not network:
        return
    if sandbox != "workspace-write":
        raise ValueError("--network requires --sandbox workspace-write.")


def safe_git_command(cmd: list[str]) -> list[str]:
    return [cmd[0], "-c", "core.fsmonitor=false", *cmd[1:]]


def run_git(cmd: list[str], *, timeout: int = 20) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        safe_git_command(cmd),
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=build_exec_env(),
        timeout=timeout,
    )


def inspect_git(workdir: Path) -> dict[str, Any]:
    git_bin = get_git_bin()
    if not git_bin:
        return {"is_git_repo": False, "repo_root": None, "head_sha": None, "branch": None}

    try:
        # Single git call gets toplevel, HEAD SHA, and branch name on repos with commits.
        combined = run_git(
            [git_bin, "-C", str(workdir), "rev-parse", "--show-toplevel", "HEAD^{commit}", "--abbrev-ref", "HEAD"],
            timeout=15,
        )
    except (OSError, subprocess.TimeoutExpired):
        return {"is_git_repo": False, "repo_root": None, "head_sha": None, "branch": None}

    if combined.returncode == 0:
        lines = [ln.strip() for ln in combined.stdout.splitlines() if ln.strip()]
        if len(lines) >= 3 and re.fullmatch(r"[0-9a-f]{40,64}", lines[1]):
            return {
                "is_git_repo": True,
                "repo_root": str(Path(lines[0]).resolve()),
                "head_sha": lines[1],
                "branch": lines[2],
            }

    # Unborn repository (valid Git repo without HEAD commit) or non-Git directory.
    try:
        top = run_git([git_bin, "-C", str(workdir), "rev-parse", "--show-toplevel"], timeout=15)
    except (OSError, subprocess.TimeoutExpired):
        return {"is_git_repo": False, "repo_root": None, "head_sha": None, "branch": None}
    if top.returncode != 0:
        return {"is_git_repo": False, "repo_root": None, "head_sha": None, "branch": None}

    repo_root = Path(top.stdout.strip()).resolve()
    branch: str | None = None
    try:
        sym = run_git([git_bin, "-C", str(repo_root), "symbolic-ref", "--short", "HEAD"], timeout=15)
        if sym.returncode == 0:
            branch = sym.stdout.strip() or None
    except (OSError, subprocess.TimeoutExpired):
        branch = None

    return {
        "is_git_repo": True,
        "repo_root": str(repo_root),
        "head_sha": None,
        "branch": branch,
    }


def resolve_isolation(
    requested_isolation: str,
    sandbox: str,
    git_info: dict[str, Any],
) -> tuple[str, str]:
    """Determine effective isolation ('worktree' vs 'inplace') without unsafe silent fallbacks."""
    is_git = git_info["is_git_repo"]
    has_head = bool(git_info["head_sha"])

    if requested_isolation == "inplace":
        return "inplace", "explicitly requested inplace execution"

    if requested_isolation == "worktree":
        if not is_git or not has_head:
            raise ValueError(
                "worktree isolation requires a Git repository with at least one commit (HEAD)."
            )
        return "worktree", "explicitly requested isolated Git worktree"

    if sandbox == "read-only":
        return "inplace", "auto isolation uses inplace for read-only sandbox"
    if not is_git or not has_head:
        raise ValueError(
            "Cannot isolate workspace-write task with --isolation auto: target directory is not a "
            "Git repository with a HEAD commit. Pass --isolation inplace explicitly to modify this directory directly."
        )
    return "worktree", "auto isolation selected isolated Git worktree for workspace-write"


def worktree_path_for(repo_root: str, task_id: str) -> Path:
    repo_slug = re.sub(r"[^A-Za-z0-9._-]+", "-", Path(repo_root).name).strip("-") or "repo"
    return WORKTREES_DIR / repo_slug / task_id


def create_worktree(repo_root: str, task_id: str, base_sha: str) -> tuple[Path, str]:
    git_bin = get_git_bin()
    if not git_bin:
        raise RuntimeError("git executable not found")
    wt_path = worktree_path_for(repo_root, task_id)
    wt_path.parent.mkdir(parents=True, exist_ok=True)
    _chmod_safe(wt_path.parent, 0o700)
    branch_name = f"agy-worker/{task_id}"
    try:
        proc = run_git(
            [git_bin, "-C", repo_root, "worktree", "add", "-b", branch_name, str(wt_path), base_sha],
            timeout=30,
        )
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError(f"git worktree add timed out after {exc.timeout}s") from exc
    if proc.returncode != 0:
        raise RuntimeError(
            f"git worktree add failed: {(proc.stderr or proc.stdout).strip()}"
        )
    return wt_path, branch_name


def remove_worktree(
    repo_root: str,
    worktree_path: str | None,
    branch_name: str | None,
    *,
    delete_branch: bool = False,
    force: bool = False,
    run_dir: str | None = None,
) -> dict[str, Any]:
    git_bin = get_git_bin()
    if not git_bin:
        raise RuntimeError("git executable not found")
    cleanup_warmup_links(worktree_path, run_dir)
    details: dict[str, Any] = {
        "worktree_removed": False,
        "branch_deleted": False,
        "branch_delete_requested": bool(delete_branch and branch_name),
        "messages": [],
    }

    if worktree_path and Path(worktree_path).exists():
        cmd = [git_bin, "-C", repo_root, "worktree", "remove"]
        if force:
            cmd.append("--force")
        cmd.append(worktree_path)
        try:
            proc = run_git(cmd, timeout=30)
        except subprocess.TimeoutExpired as exc:
            raise RuntimeError(f"git worktree remove timed out after {exc.timeout}s") from exc
        if proc.returncode != 0:
            raise RuntimeError(
                f"git worktree remove failed: {(proc.stderr or proc.stdout).strip()}"
            )
        details["worktree_removed"] = True
        details["messages"].append(f"Removed worktree {worktree_path}")
    else:
        with contextlib.suppress(OSError, subprocess.TimeoutExpired):
            run_git([git_bin, "-C", repo_root, "worktree", "prune"], timeout=20)
        details["messages"].append("Worktree directory already absent; ran git worktree prune")

    if delete_branch and branch_name:
        flag = "-D" if force else "-d"
        try:
            proc = run_git([git_bin, "-C", repo_root, "branch", flag, branch_name], timeout=20)
        except subprocess.TimeoutExpired as exc:
            details["messages"].append(f"Branch {branch_name} delete timed out after {exc.timeout}s")
            return details
        if proc.returncode != 0:
            details["messages"].append(
                f"Branch {branch_name} not deleted: {(proc.stderr or proc.stdout).strip()}"
            )
        else:
            details["branch_deleted"] = True
            details["messages"].append(f"Deleted branch {branch_name}")

    return details


def cap_lines(text: str, max_lines: int = 40) -> str:
    lines = [ln for ln in text.splitlines() if ln.strip() != ""]
    if len(lines) <= max_lines:
        return "\n".join(lines)
    kept = lines[:max_lines]
    kept.append(f"... ({len(lines) - max_lines} more lines truncated)")
    return "\n".join(kept)


_SECRET_REDACT_PATTERNS = (
    re.compile(r"\bsk-(?:proj-|svcacct-|admin-|ant-)?[A-Za-z0-9_-]{16,}\b"),
    re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{24,}\b"),
    re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b"),
    re.compile(r"\bAIza[0-9A-Za-z_-]{30,}\b"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----"),
)


def _redact_diff_excerpt(text: str, max_chars: int = 6000) -> str:
    if not text:
        return ""
    cleaned = text
    for pat in _SECRET_REDACT_PATTERNS:
        cleaned = pat.sub("[REDACTED]", cleaned)
    if len(cleaned) > max_chars:
        return cleaned[:max_chars] + f"\n... ({len(cleaned) - max_chars} more chars truncated)"
    return cleaned


FORBIDDEN_FRAGMENTS = (
    "--dangerously-bypass-approvals-and-sandbox",
    "danger-full-access",
)
GIT_REMOTE_PUSH_RE = re.compile(
    r"\bgit(?:\.exe)?\b(?:\s+(?:-[a-zA-Z]|--[\w-]+)(?:=\S+|\s+(?:'[^']*'|\"[^\"]*\"|\S+))?)*\s+push(?:\s|$)",
    re.IGNORECASE,
)
DELAYED_EXPANSION_RE = re.compile(r"![^!\s]+!")


VERIFY_META = re.compile(r"[;&|<>`$%^\r\n\x00]")


def _scope_path(path: str) -> str:
    if os.name == "nt":
        path = path.replace("\\", "/")
    if path.rstrip("/") == ".":
        return "."
    while path.startswith("./"):
        path = path[2:]
    return path.rstrip("/")


def _valid_scope_path(path: str) -> bool:
    return bool(path) and not path.startswith("/") and ".." not in path.split("/")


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


def _verify_argv(command: str, workdir: Path, env: dict[str, str]) -> list[str]:
    if VERIFY_META.search(command) or DELAYED_EXPANSION_RE.search(command):
        return []
    try:
        argv = shlex.split(command, posix=os.name != "nt")
    except ValueError:
        return []
    if os.name == "nt":
        argv = [a[1:-1] if len(a) >= 2 and a[0] == a[-1] and a[0] in "'\"" else a for a in argv]
    if not argv or not argv[0] or _is_git_push(argv):
        return []
    # Check again after removing quotes and escapes (e.g. git "push").
    for text in (command, " ".join(argv)):
        if GIT_REMOTE_PUSH_RE.search(text) or any(f in text for f in FORBIDDEN_FRAGMENTS):
            return []
    binary = argv[0]
    if os.path.dirname(binary):
        binary = str(workdir / binary)
    resolved = binary if os.path.isabs(binary) and os.path.isfile(binary) else (
        shutil.which(binary, path=env.get("PATH")) or binary
    )
    argv[0] = resolved
    if os.name == "nt" and resolved.lower().endswith((".cmd", ".bat")):
        if any(VERIFY_META.search(a) or re.search(r'[!"()]', a) for a in argv):
            return []
        return [os.environ.get("COMSPEC", "cmd.exe"), "/d", "/s", "/c", *argv]
    return argv


def validate_verify_commands(commands: list[str], cwd: Path, repo_root: str | None) -> None:
    """Reject --verify commands the sandboxed verifier would refuse or that miss the worktree."""
    root = Path(repo_root or cwd).resolve()
    env = build_exec_env()
    for command in commands:
        if not _verify_argv(command, root, env):
            raise ValueError(
                f"Verify command will be refused by the sandboxed verifier: {command!r}. "
                "Pass one plain command per --verify item without pipes, &&, redirects, $(...), "
                "backticks or VAR=value prefixes; wrap complex steps in a repo script such as "
                "'npm run test:unit' or 'node scripts/run-tests.mjs run test/x.test.ts'."
            )
        for token in shlex.split(command, posix=os.name != "nt")[1:]:
            value = token.split("=", 1)[1] if token.startswith("-") and "=" in token else token
            if not os.path.isabs(value):
                continue
            try:
                relative = Path(value).resolve().relative_to(root)
            except ValueError:
                continue
            raise ValueError(
                f"Verify command {command!r} hard-codes {value}, which points into the original checkout "
                f"instead of the isolated worktree. Use the repo-relative path '{relative.as_posix() or '.'}'."
            )


def _sandbox_exec(codex_bin: str, argv: list[str], workdir: Path, env: dict[str, str],
                  network: bool, timeout: float) -> dict[str, Any]:
    """Use a fresh app-server connection so a worker cannot supply the command result."""
    launch = [codex_bin, "app-server"]
    if codex_bin.lower().endswith(".mjs"):
        node = get_node_bin()
        if not node:
            raise OSError("Node unavailable")
        launch.insert(0, node)
    real_workdir = os.path.realpath(workdir)
    exec_env = dict(env)
    exec_env.setdefault("PYTHONDONTWRITEBYTECODE", "1")
    exec_env.setdefault("PYTHONPYCACHEPREFIX", os.path.join(os.path.realpath(tempfile.gettempdir()), "agy-verify-pycache"))
    params = {
        "command": argv, "cwd": real_workdir, "timeoutMs": int(timeout * 1000),
        "env": {
            "PYTHONDONTWRITEBYTECODE": exec_env["PYTHONDONTWRITEBYTECODE"],
            "PYTHONPYCACHEPREFIX": exec_env["PYTHONPYCACHEPREFIX"],
        },
        "sandboxPolicy": {"type": "workspaceWrite", "writableRoots": [real_workdir],
                          "networkAccess": bool(network)},
    }
    deadline = time.monotonic() + timeout
    with subprocess.Popen(
        launch, cwd=real_workdir, env=exec_env, shell=False, start_new_session=os.name != "nt",
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        text=True, encoding="utf-8",
    ) as proc:
        result = {}

        def send(**message: Any) -> None:
            proc.stdin.write(json.dumps({"jsonrpc": "2.0", **message}) + "\n")
            proc.stdin.flush()

        def exchange() -> None:
            try:
                send(id=1, method="initialize", params={
                    "clientInfo": {"name": "dispatch-verifier", "version": "1.0"},
                    "capabilities": {"experimentalApi": True},
                })
                expected = 1
                for line in proc.stdout:
                    message = json.loads(line)
                    if not isinstance(message, dict) or "error" in message:
                        return
                    if message.get("id") != expected or "method" in message:
                        continue
                    if not isinstance(message.get("result"), dict):
                        return
                    if expected == 1:
                        send(method="initialized")
                        send(id=2, method="command/exec", params=params)
                        expected = 2
                    else:
                        result.update(message["result"])
                        return
            except (OSError, ValueError):
                return

        # A stalled handshake or incomplete JSON line must also respect the deadline.
        rpc = threading.Thread(target=exchange, daemon=True)
        rpc.start()
        rpc.join(max(0, deadline - time.monotonic()))
        if rpc.is_alive():
            _terminate_process_tree(proc)
            rpc.join(2)
            raise subprocess.TimeoutExpired(launch, timeout)
        proc.stdin.close()
        try:
            proc.wait(timeout=0.25)
        except subprocess.TimeoutExpired:
            _terminate_process_tree(proc)
        return result


def run_verify_command(command: str, workdir: Path, timeout: float, *,
                       codex_bin: str | None, network: bool) -> dict[str, Any]:
    start = time.monotonic()
    env = build_exec_env()
    argv = _verify_argv(command, workdir, env)
    entry = {"command": command, "argv": argv, "exit_code": 2, "timed_out": False,
             "duration_ms": 0, "output_excerpt": ""}
    if not argv:
        entry["error"] = "unsafe_or_forbidden_verify_command"
        return entry
    try:
        if not codex_bin:
            raise OSError("Missing sandbox executor")
        result = _sandbox_exec(codex_bin, argv, workdir, env, network, timeout)
        code = result.get("exitCode")
        if type(code) is not int:
            raise ValueError("Missing sandbox exit code")
        entry.update(exit_code=code, timed_out=code == 124 or bool(result.get("timedOut")))
        output = "\n".join(filter(None, (result.get("stdout"), result.get("stderr"))))
        entry["output_excerpt"] = _redact_diff_excerpt(output, max_chars=4000)
    except subprocess.TimeoutExpired:
        entry.update(timed_out=True, exit_code=124)
    except (OSError, ValueError, TypeError):
        entry.update(exit_code=126, error="sandbox_executor_unavailable")
    entry["duration_ms"] = int((time.monotonic() - start) * 1000)
    return entry


def _verification_context(record: dict[str, Any]) -> dict[str, Any]:
    context = {key: record.get(key) for key in ("sandbox", "network", "approval_policy")}
    context["workdir"] = os.path.realpath(record["workdir"]) if record.get("workdir") else None
    return context


def _context_changed(original: dict[str, Any], workdir: Path, sandbox: str, network: bool, policy: str) -> bool:
    return (not original.get("workdir")
            or os.path.normcase(os.path.realpath(workdir)) != os.path.normcase(original["workdir"])
            or sandbox != original.get("sandbox")
            or (network and not original.get("network"))
            or (original.get("approval_policy") == "on-request" and policy != "on-request"))


def _check_scope(files: list[str], truth: dict[str, Any], verification: dict[str, Any]) -> str | None:
    if not files:
        return None
    if not truth.get("is_git") or truth.get("scope_error") or not isinstance(truth.get("changed_files"), list):
        verification["reason"] = "git_scope_unavailable"
        return "Could not verify Git file scope."
    owned = {_scope_path(path) for path in files}
    owned = {path for path in owned if _valid_scope_path(path)}
    outside = [path for path in truth["changed_files"]
               if not _valid_scope_path(path) or
               not any(root == "." or path == root or path.startswith(root + "/") for root in owned)]
    verification["out_of_scope_files"] = outside
    if outside:
        verification["reason"] = "out_of_scope_files"
        return "Out-of-scope files: " + ", ".join(outside)
    return None


def run_verification_gate(
    brief: dict[str, Any] | None, git_truth: dict[str, Any], report: dict[str, Any],
    status: str, rc: int, *, workdir: Path, run_dir: Path, sandbox: str, policy: str,
    deadline: float, codex_bin: str | None, network: bool, task: dict[str, Any] | None = None,
) -> tuple[str, int, dict[str, Any]]:
    """Check scope before and after running any project code."""
    if not brief or not (brief.get("files") or brief.get("verify")):
        return status, rc, {}
    files = brief.get("files") or []
    commands = brief.get("verify") or []
    if isinstance(commands, str):
        commands = [commands]
    if isinstance(files, str):
        files = [files]
    verification = {"executed": False, "passed": None if commands else bool(report.get("verification_passed")),
                    "out_of_scope_files": [], "commands": []}
    failure = _check_scope(files, git_truth, verification)
    original = (task or {}).get("verification_context")
    if commands and original and _context_changed(original, workdir, sandbox, network, policy):
        verification["reason"] = "resume_context_changed"
        failure = "Verification skipped because the original workspace or permissions changed."
    if not failure:
        if status != "completed" or rc != 0:
            verification["skipped_reason"] = "worker_not_completed"
        elif sandbox == "read-only":
            verification["skipped_reason"] = "read_only_sandbox"
        elif policy == "on-request":
            verification["skipped_reason"] = "approval_policy_on_request"
        elif not commands:
            verification["passed"] = True

    if commands and not failure and "skipped_reason" not in verification:
        for command in commands:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                entry = {"command": command, "argv": [], "exit_code": 124, "timed_out": True,
                         "duration_ms": 0, "output_excerpt": ""}
            else:
                entry = run_verify_command(command, workdir, min(120.0, remaining),
                                           codex_bin=codex_bin, network=network)
                if "error" not in entry:
                    verification["executed"] = True
                    refreshed = _task_git_truth(workdir, git_truth.get("base_sha"), task or {})
                    git_truth.clear()
                    git_truth.update(refreshed)
                    failure = _check_scope(files, git_truth, verification)
            verification["commands"].append(entry)
            if entry["exit_code"] or entry["timed_out"]:
                verification["reason"] = entry.get("error") or (
                    "verify_command_timed_out" if entry["timed_out"] else "verify_command_failed"
                )
                diagnostic = f"Verification failed (exit {entry['exit_code']}): {command}"
                failure = f"{diagnostic}. {failure}" if failure else diagnostic
            if failure:
                break
        if not failure:
            verification["passed"] = report["verification_passed"] = True
    if failure:
        verification["passed"] = report["verification_passed"] = False
        if not isinstance(report.get("risks_or_followups"), list):
            report["risks_or_followups"] = []
        report["risks_or_followups"].append(failure)
        rc = rc or 1
        if status == "completed":
            status = "failed"
    _write_private_text(run_dir / "verify.json", json.dumps(verification, ensure_ascii=False, indent=2) + "\n")
    return status, rc, {"verification": verification}


def _dirty_paths(prefix: list[str]) -> dict[str, str]:
    proc = run_git([*prefix, "status", "--porcelain", "-z", "-uall", "--no-renames"])
    if proc.returncode:
        raise ValueError("Git status unavailable")
    paths = {}
    for entry in proc.stdout.split("\0"):
        if not entry:
            continue
        name = entry[3:]
        if not _valid_scope_path(name) or "\ufffd" in name:
            raise ValueError("Invalid Git path")
        paths[name] = entry[:2]
    return paths


def _index_entries(prefix: list[str], paths: set[str]) -> dict[str, str]:
    """Keep all stages for conflicted paths, including mode and object ID."""
    if not paths:
        return {}
    proc = run_git([*prefix, "ls-files", "--stage", "-z", "--full-name", "--", ":/"])
    if proc.returncode:
        raise ValueError("Git index unavailable")
    entries = {}
    for record in proc.stdout.split("\0"):
        if record:
            stage, name = record.split("\t", 1)
            if name in paths:
                entries[name] = entries.get(name, "") + ":" + stage
    return entries


def _dirty_fingerprint(root: Path, name: str, status: str, index: str) -> str:
    status += index
    path = root / name
    path.parent.resolve().relative_to(root)
    try:
        info = path.lstat()
    except FileNotFoundError:
        return status + ":missing"
    digest = hashlib.sha256()
    if stat.S_ISLNK(info.st_mode):
        digest.update(os.fsencode(os.readlink(path)))
    elif stat.S_ISREG(info.st_mode):
        with path.open("rb") as source:
            for block in iter(lambda: source.read(1024 * 1024), b""):
                digest.update(block)
    else:
        digest.update(f"{info.st_size}:{info.st_mtime_ns}".encode())
    return f"{status}:{info.st_mode}:{digest.hexdigest()}"


def _snapshot_scope(workdir: Path) -> dict[str, Any]:
    """Snapshot after warmup. A warmed path is exempt only while unchanged."""
    try:
        git_bin = get_git_bin()
        if not git_bin:
            raise ValueError("Git unavailable")
        prefix = [git_bin, "-C", str(workdir)]
        top = run_git([*prefix, "rev-parse", "--show-toplevel"])
        if top.returncode or not top.stdout.strip():
            raise ValueError("Unknown Git root")
        root = Path(top.stdout.rstrip("\n")).resolve()
        dirty = _dirty_paths(prefix)
        index = _index_entries(prefix, set(dirty))
        return {"root": str(root), "paths": {
            name: _dirty_fingerprint(root, name, status, index.get(name, "")) for name, status in dirty.items()
        }}
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return {"error": "git_scope_unavailable"}


def _task_git_truth(workdir: Path, base_sha: str | None, task: dict[str, Any]) -> dict[str, Any]:
    return collect_git_truth(workdir, base_sha, expect_git=bool(task.get("is_git_repo")),
                             baseline=task.get("scope_baseline"))


def collect_git_truth(workdir: Path, base_sha: str | None, *, expect_git: bool = False,
                      baseline: dict[str, Any] | None = None) -> dict[str, Any]:
    unavailable = {"is_git": False}
    if expect_git:
        unavailable["scope_error"] = "git_scope_unavailable"
    git_bin = get_git_bin()
    if not git_bin or not workdir.exists():
        return unavailable
    prefix = [git_bin, "-C", str(workdir)]
    try:
        top = run_git([*prefix, "rev-parse", "--show-toplevel"], timeout=15)
        if top.returncode or not top.stdout.strip():
            return unavailable
        root = Path(top.stdout.rstrip("\n")).resolve()
        head = run_git([*prefix, "rev-parse", "--verify", "HEAD"], timeout=15)
        current_sha = head.stdout.strip() if head.returncode == 0 else None
    except (OSError, subprocess.TimeoutExpired):
        return unavailable

    has_new_commits = bool(current_sha and current_sha != base_sha and (base_sha or baseline is not None))
    changed = set()
    status_out = ""
    paths_complete = False
    try:
        dirty = _dirty_paths(prefix)
        status_out = "\n".join(f"{status} {name}" for name, status in dirty.items())
        if baseline is not None and baseline.get("root") != str(root):
            raise ValueError("Git baseline unavailable or workspace changed")
        before = (baseline or {}).get("paths", {})
        # A disappeared entry also matters: the worker deleted an untracked file
        # or restored a previously dirty file to its committed contents.
        changed.update(before.keys() ^ dirty.keys())
        common = before.keys() & dirty.keys()
        index = _index_entries(prefix, common)
        for name in common:
            if before[name] != _dirty_fingerprint(root, name, dirty[name], index.get(name, "")):
                changed.add(name)
        if base_sha:
            diff = [*prefix, "diff", "--no-ext-diff", "--no-textconv", "--no-renames",
                    "--name-only", "-z", base_sha]
            names = run_git([*diff, "--"])
            if names.returncode:
                raise ValueError("Working tree diff unavailable")
            changed.update(name for name in names.stdout.split("\0") if name and name not in before)
        if has_new_commits:
            # Compare commits separately so a dirty baseline cannot mask a commit.
            if base_sha:
                names = run_git([*diff, current_sha, "--"])
            else:
                names = run_git([*prefix, "ls-tree", "-r", "-z", "--name-only", "--full-tree", current_sha])
            if names.returncode:
                raise ValueError("Committed paths unavailable")
            changed.update(filter(None, names.stdout.split("\0")))
        paths_complete = not base_sha or bool(current_sha)
    except (OSError, ValueError, subprocess.TimeoutExpired):
        paths_complete = False
    changed_files = sorted(changed)

    has_tracked_dirty = any(
        line and not line.startswith("?? ") for line in status_out.splitlines()
    )
    diff_out = ""
    diff_excerpt = ""
    if has_new_commits or has_tracked_dirty:
        diff_cmd = [git_bin, "-C", str(workdir), "diff", "--no-ext-diff", "--no-textconv", "--stat"]
        if base_sha:
            diff_cmd.append(base_sha)
        try:
            diff_proc = run_git(diff_cmd, timeout=20)
            diff_out = diff_proc.stdout
        except (OSError, subprocess.TimeoutExpired):
            diff_out = ""

        patch_cmd = [
            git_bin, "-C", str(workdir), "diff", "--no-ext-diff", "--no-textconv", "-U2",
            *(base_sha and [base_sha] or []),
            "--", ".", ":(exclude)node_modules", ":(exclude)dist", ":(exclude)package-lock.json", ":(exclude)pnpm-lock.yaml",
        ]
        try:
            patch_proc = run_git(patch_cmd, timeout=20)
            if patch_proc.returncode == 0 and patch_proc.stdout:
                diff_excerpt = _redact_diff_excerpt(patch_proc.stdout, 6000)
        except (OSError, subprocess.TimeoutExpired):
            diff_excerpt = ""

    return {
        "is_git": True,
        "head_sha": current_sha,
        "base_sha": base_sha,
        "has_new_commits": has_new_commits,
        "modified_files": changed_files[:60],
        "changed_files": changed_files,
        **({} if paths_complete else {"scope_error": "git_paths_unavailable"}),
        "status_short": cap_lines(status_out, 40),
        "diff_stat": cap_lines(diff_out, 40),
        "key_diff_excerpt": diff_excerpt,
    }


def normalize_structured_brief(
    *,
    prompt: str | None = None,
    title: str | None = None,
    context: str | None = None,
    files_hint: list[str] | None = None,
    contract: str | None = None,
    verify: str | list[str] | None = None,
    brief_file: str | None = None,
) -> dict[str, Any]:
    loaded: dict[str, Any] = {}
    if brief_file:
        bf_path = Path(os.path.expanduser(brief_file)).resolve()
        loaded_raw = json.loads(bf_path.read_text(encoding="utf-8"))
        if not isinstance(loaded_raw, dict):
            raise ValueError("--brief-file must contain a JSON object.")
        loaded = loaded_raw

    goal = (prompt if prompt is not None and prompt != "" else (loaded.get("prompt") or loaded.get("goal") or "")).strip()
    if not goal:
        raise ValueError("Task prompt/goal cannot be empty.")

    eff_title = str(title or loaded.get("title") or "").strip()
    if not eff_title:
        first_line = goal.splitlines()[0].strip()
        eff_title = first_line[:96]

    eff_context = str(context or loaded.get("context") or "").strip()
    raw_files = files_hint if files_hint is not None else loaded.get("files")
    if isinstance(raw_files, str):
        raw_files = raw_files.split(",")
    if raw_files is not None and not isinstance(raw_files, list):
        raise ValueError("Expected a file path or list of paths.")
    eff_files = []
    for item in raw_files or []:
        path = item.strip() if isinstance(item, str) else ""
        normalized = _scope_path(path)
        if (not _valid_scope_path(normalized) or re.match(r"^(?:[a-zA-Z]:|\\\\)", normalized)
                or "\x00" in normalized):
            raise ValueError(f"Invalid owned file path: {item!r}")
        eff_files.append(normalized)

    eff_contract = str(contract or loaded.get("contract") or "").strip()
    raw_verify = verify if verify is not None else loaded.get("verify")
    if isinstance(raw_verify, list):
        if not all(isinstance(item, str) for item in raw_verify):
            raise ValueError("Verification commands must be strings.")
        eff_verify = raw_verify
    elif isinstance(raw_verify, str):
        eff_verify = [raw_verify]
    elif raw_verify is not None:
        raise ValueError("Expected a verification command or list of commands.")
    else:
        eff_verify = []

    return {
        "title": eff_title,
        "goal": goal,
        "context": eff_context,
        "files": eff_files,
        "contract": eff_contract,
        "verify": eff_verify,
    }


def build_developer_instructions(
    *,
    sandbox: str,
    network: bool = True,
    files_hint: list[str] | None = None,
    verify_cmds: list[str] | None = None,
    timeout_sec: int | None = None,
    enable_ask_brain: bool = True,
) -> str:
    lines = [
        "You are an autonomous Codex execution worker orchestrated by Antigravity Brain.",
        f"- Sandbox: {sandbox} (network_access={'true' if network else 'false'}). Stay strictly inside this workspace/worktree; never run git push or modify branches outside this worktree.",
    ]
    if files_hint:
        lines.append(f"- Owned file/module scope: {', '.join(files_hint)}. Avoid editing unrelated files so parallel sibling workers can merge cleanly.")
    if verify_cmds:
        lines.append(f"- Required verification before finishing: {'; '.join(verify_cmds)}.")
    else:
        lines.append("- Run relevant tests/typechecks/lints before finishing and report concrete outcomes.")
    if enable_ask_brain:
        lines.append(
            "- Bidirectional collaboration: If task requirements, cross-module contracts, or architectural choices are genuinely ambiguous, call `ask_brain` immediately instead of guessing, and wait for the orchestrator's answer."
        )
    if isinstance(timeout_sec, int) and timeout_sec >= 60:
        lines.append(
            f"- Time budget: {int(timeout_sec)}s total; wrap up verification and emit the final JSON report before ~{int(timeout_sec * 0.8)}s."
        )
    return "\n".join(lines)


def build_worker_prompt(
    user_prompt: str,
    *,
    sandbox: str,
    network: bool = False,
    is_resume: bool = False,
    files_hint: list[str] | None = None,
    timeout_sec: int | None = None,
    brief: dict[str, Any] | None = None,
    include_contract_footer: bool = True,
) -> str:
    sections: list[str] = []
    if brief:
        if brief.get("title") and brief["title"] != user_prompt.strip():
            sections.append(f"# {brief['title']}\n\n{brief['goal']}")
        else:
            sections.append(brief["goal"])
        if brief.get("context"):
            sections.append(f"[Context & Decisions]\n{brief['context']}")
        if brief.get("contract"):
            sections.append(f"[Shared Interface Contract]\n{brief['contract']}")
        if brief.get("files"):
            sections.append(f"[Owned Files / Scope]\n- " + "\n- ".join(brief["files"]))
        if brief.get("verify"):
            sections.append(f"[Acceptance Verification]\n- " + "\n- ".join(brief["verify"]))
    else:
        sections.append(user_prompt.strip())

    if not include_contract_footer:
        return "\n\n".join(sections)

    eff_files = (brief.get("files") if brief else None) or files_hint
    scope_line = f"- Priority files/paths: {', '.join(eff_files)}\n" if eff_files else ""
    net_note = " (network_access=true; keep external actions strictly scoped)" if network else ""
    budget_line = (
        f"- Time budget: {int(timeout_sec)}s total; wrap up and emit the final structured report before ~{int(timeout_sec * 0.8)}s so progress is never lost.\n"
        if isinstance(timeout_sec, int) and timeout_sec >= 60
        else ""
    )
    contract_verb = "Do not merge or switch outside this worktree." if is_resume else "Keep changes scoped to this task and never auto-merge."
    sections.append(
        "[Execution Contract]\n"
        f"- Sandbox: {sandbox}{net_note}. {contract_verb}\n"
        f"{scope_line}"
        f"{budget_line}"
        "- Before finishing, run appropriate verification (tests/lint/build/typecheck) and summarize facts concisely.\n"
    )
    return "\n\n".join(sections)


def extract_session_id_from_obj(obj: Any) -> str | None:
    """Recursively locate a thread_id / session_id / sessionId field in parsed JSON."""
    if isinstance(obj, dict):
        for key in ("thread_id", "session_id", "sessionId", "conversation_id"):
            val = obj.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
        for val in obj.values():
            found = extract_session_id_from_obj(val)
            if found:
                return found
    elif isinstance(obj, list):
        for item in obj:
            found = extract_session_id_from_obj(item)
            if found:
                return found
    return None


def _merge_usage(acc: dict[str, Any] | None, incoming: dict[str, Any]) -> dict[str, Any]:
    if acc is None:
        return dict(incoming)
    merged = dict(acc)
    for key, val in incoming.items():
        if isinstance(val, (int, float)) and not isinstance(val, bool) and isinstance(merged.get(key), (int, float)) and not isinstance(merged.get(key), bool):
            merged[key] = merged[key] + val
        else:
            merged[key] = val
    return merged


def parse_codex_events(events_text: str) -> dict[str, Any]:
    session_id: str | None = None
    turn_usage: dict[str, Any] | None = None
    fallback_usage: dict[str, Any] | None = None
    last_agent_text: str | None = None
    errors: list[str] = []

    for raw_line in events_text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        try:
            ev = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(ev, dict):
            continue

        if session_id is None:
            session_id = extract_session_id_from_obj(ev)

        ev_type = str(ev.get("type", ""))
        if ev_type == "turn.completed" and isinstance(ev.get("usage"), dict):
            turn_usage = _merge_usage(turn_usage, ev["usage"])
        elif isinstance(ev.get("usage"), dict) and fallback_usage is None:
            fallback_usage = ev["usage"]

        if ev_type in ("error", "turn.failed"):
            msg = ev.get("message") or (ev.get("error") or {}).get("message")
            if isinstance(msg, str) and msg.strip():
                cleaned = msg.strip()
                if cleaned not in errors:
                    errors.append(cleaned)

        item = ev.get("item")
        if isinstance(item, dict) and item.get("type") in ("agent_message", "agentMessage"):
            text = item.get("text")
            if isinstance(text, str) and text.strip():
                last_agent_text = text.strip()

    return {
        "session_id": session_id,
        "usage": turn_usage if turn_usage is not None else fallback_usage,
        "last_agent_text": last_agent_text,
        "errors": errors[-5:],
    }


def parse_report_file(
    report_path: Path,
    fallback_text: str | None,
    stderr_text: str,
    exit_code: int,
    event_errors: list[str] | None = None,
) -> dict[str, Any]:
    candidate_text = ""
    if report_path.exists():
        candidate_text = report_path.read_text(encoding="utf-8", errors="replace").strip()
    if not candidate_text and fallback_text:
        candidate_text = fallback_text.strip()

    if candidate_text:
        try:
            parsed = json.loads(candidate_text)
            if isinstance(parsed, dict) and "summary" in parsed:
                if exit_code != 0:
                    parsed.update(status="failed", verification_passed=False)
                else:
                    parsed.setdefault("status", "completed")
                return parsed
        except json.JSONDecodeError:
            pass

    if event_errors and exit_code != 0:
        err_summary = "\n".join(event_errors).strip()[:1500]
        return {
            "status": "failed",
            "summary": err_summary,
            "files_modified": [],
            "commands_run": [],
            "verification_passed": False,
            "risks_or_followups": ["Worker emitted JSONL error event; inspect events.jsonl."],
            "notes_for_orchestrator": "",
        }

    tail = "\n".join((candidate_text or stderr_text).splitlines()[-20:])
    return {
        "status": "completed" if exit_code == 0 else "failed",
        "summary": tail[:1500] if tail else f"Worker exited with code {exit_code} without structured report.",
        "files_modified": [],
        "commands_run": [],
        "verification_passed": False,
        "risks_or_followups": [
            "Structured JSON report missing; verification status is unconfirmed — inspect events.jsonl and logs."
        ],
        "notes_for_orchestrator": "",
    }


def make_task_id(prefix: str = "task") -> str:
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    return f"{prefix}-{stamp}-{uuid.uuid4().hex[:6]}"


def build_codex_exec_cmd(
    *,
    codex_bin: str,
    workdir: Path,
    model: str | None,
    effort: str | None,
    sandbox: str,
    network: bool = False,
    approval_policy: str = DEFAULT_APPROVAL_POLICY,
    service_tier: str | None = None,
    report_path: Path,
    is_git_repo: bool,
) -> list[str]:
    if sandbox not in VALID_SANDBOXES:
        raise ValueError(f"Unsupported sandbox: {sandbox}")
    if network and sandbox != "workspace-write":
        raise ValueError("--network requires --sandbox workspace-write.")
    policy = validate_approval_policy(approval_policy)
    eff_tier = normalize_service_tier(service_tier)
    cmd = [
        codex_bin,
        "exec",
        "-C",
        str(workdir),
    ]
    if model:
        cmd.extend(["-m", validate_model(model)])
    if effort:
        cmd.extend(["-c", f'model_reasoning_effort="{validate_effort(effort)}"'])
    if eff_tier:
        cmd.extend(["-c", f'service_tier="{eff_tier}"'])
    cmd.extend([
        "-s",
        sandbox,
        "-c",
        f"sandbox_workspace_write.network_access={'true' if network else 'false'}",
    ])
    cmd.extend([
        "-c",
        f'approval_policy="{policy}"',
        "--json",
        "--output-schema",
        str(SCHEMA_PATH),
        "-o",
        str(report_path),
    ])
    if not is_git_repo:
        cmd.append("--skip-git-repo-check")
    cmd.append("-")
    return cmd


def build_codex_resume_cmd(
    *,
    codex_bin: str,
    session_id: str,
    model: str | None,
    effort: str | None,
    sandbox: str,
    network: bool = False,
    approval_policy: str = DEFAULT_APPROVAL_POLICY,
    service_tier: str | None = None,
    report_path: Path,
    is_git_repo: bool,
) -> list[str]:
    if sandbox not in VALID_SANDBOXES:
        raise ValueError(f"Unsupported sandbox: {sandbox}")
    if network and sandbox != "workspace-write":
        raise ValueError("--network requires --sandbox workspace-write.")
    policy = validate_approval_policy(approval_policy)
    eff_tier = normalize_service_tier(service_tier)
    cmd = [
        codex_bin,
        "exec",
        "resume",
    ]
    if model:
        cmd.extend(["-m", validate_model(model)])
    if effort:
        cmd.extend(["-c", f'model_reasoning_effort="{validate_effort(effort)}"'])
    if eff_tier:
        cmd.extend(["-c", f'service_tier="{eff_tier}"'])
    cmd.extend([
        "-c",
        f'sandbox_mode="{sandbox}"',
        "-c",
        f"sandbox_workspace_write.network_access={'true' if network else 'false'}",
    ])
    cmd.extend([
        "-c",
        f'approval_policy="{policy}"',
        "--json",
        "--output-schema",
        str(SCHEMA_PATH),
        "-o",
        str(report_path),
    ])
    if not is_git_repo:
        cmd.append("--skip-git-repo-check")
    cmd.extend(["--", session_id, "-"])
    return cmd


def _pgid_alive(pgid: int) -> bool:
    try:
        os.killpg(pgid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def _terminate_process_tree(proc: subprocess.Popen[str]) -> None:
    """Terminate the entire process group/tree even if the group leader has already exited."""
    pid = proc.pid
    if os.name == "nt":
        with contextlib.suppress(OSError, subprocess.SubprocessError):
            subprocess.run(
                ["taskkill", "/PID", str(pid), "/T", "/F"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=10,
            )
        with contextlib.suppress(OSError):
            proc.kill()
        return

    with contextlib.suppress(ProcessLookupError, OSError):
        os.killpg(pid, signal.SIGTERM)
    deadline = time.monotonic() + 1.5
    while time.monotonic() < deadline:
        if not _pgid_alive(pid):
            break
        time.sleep(0.05)
    if _pgid_alive(pid):
        with contextlib.suppress(ProcessLookupError, OSError):
            os.killpg(pid, signal.SIGKILL)
    with contextlib.suppress(OSError, subprocess.TimeoutExpired):
        proc.wait(timeout=2)


def run_subprocess_with_timeout(
    cmd: list[str],
    *,
    cwd: Path,
    stdin_text: str | None,
    timeout: int,
    idle_timeout: int = 0,
    soft_timeout_ratio: float = 0.8,
    env: dict[str, str] | None = None,
    cancelled: threading.Event | None = None,
    stdout_log_path: Path | None = None,
    stderr_log_path: Path | None = None,
    on_start: Any = None,
    on_stdout_line: Any = None,
) -> tuple[int, str, str, bool]:
    if cancelled is not None and cancelled.is_set():
        return 130, "", "CU host disconnected before the worker started.", False
    effective_env = build_exec_env() if env is None else env
    popen_kwargs: dict[str, Any] = {
        "cwd": str(cwd),
        "env": effective_env,
        "stdin": subprocess.PIPE if stdin_text is not None else subprocess.DEVNULL,
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "text": True,
        "encoding": "utf-8",
        "errors": "replace",
        "bufsize": 1,
    }
    if os.name == "nt":
        popen_kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
    else:
        popen_kwargs["start_new_session"] = True

    proc = subprocess.Popen(cmd, **popen_kwargs)
    if on_start is not None:
        with contextlib.suppress(Exception):
            on_start(proc.pid)

    stdout_chunks: list[str] = []
    stderr_chunks: list[str] = []
    stdout_log_fh = _open_private_log(stdout_log_path) if stdout_log_path is not None else None
    stderr_log_fh = _open_private_log(stderr_log_path) if stderr_log_path is not None else None
    log_lock = threading.Lock()
    start_mono = time.monotonic()
    last_activity = [start_mono]

    def _emit_watchdog_event(payload: dict[str, Any]) -> None:
        line = json.dumps(payload, ensure_ascii=False) + "\n"
        with log_lock:
            stdout_chunks.append(line)
            if stdout_log_fh is not None:
                with contextlib.suppress(OSError):
                    stdout_log_fh.write(line)
                    stdout_log_fh.flush()

    def _feed_stdin() -> None:
        assert proc.stdin is not None
        try:
            proc.stdin.write(stdin_text or "")
            proc.stdin.flush()
        except (BrokenPipeError, OSError):
            pass
        finally:
            with contextlib.suppress(OSError):
                proc.stdin.close()

    def _drain_stdout() -> None:
        assert proc.stdout is not None
        try:
            for line in iter(proc.stdout.readline, ""):
                last_activity[0] = time.monotonic()
                with log_lock:
                    stdout_chunks.append(line)
                    if stdout_log_fh is not None:
                        with contextlib.suppress(OSError):
                            stdout_log_fh.write(line)
                            stdout_log_fh.flush()
                if on_stdout_line is not None:
                    with contextlib.suppress(Exception):
                        on_stdout_line(line)
        except OSError:
            pass
        finally:
            with contextlib.suppress(OSError):
                proc.stdout.close()

    def _drain_stderr() -> None:
        assert proc.stderr is not None
        try:
            for line in iter(proc.stderr.readline, ""):
                last_activity[0] = time.monotonic()
                stderr_chunks.append(line)
                if stderr_log_fh is not None:
                    with contextlib.suppress(OSError):
                        stderr_log_fh.write(line)
                        stderr_log_fh.flush()
        except OSError:
            pass
        finally:
            with contextlib.suppress(OSError):
                proc.stderr.close()

    stdin_thread = threading.Thread(target=_feed_stdin, daemon=True) if stdin_text is not None else None
    stdout_thread = threading.Thread(target=_drain_stdout, daemon=True)
    stderr_thread = threading.Thread(target=_drain_stderr, daemon=True)
    if stdin_thread is not None:
        stdin_thread.start()
    stdout_thread.start()
    stderr_thread.start()

    timed_out = False
    idle_timed_out = False
    soft_warned = False
    was_cancelled = False
    eff_idle = max(0, int(idle_timeout or 0))
    deadline = start_mono + max(0, timeout)
    soft_deadline = start_mono + timeout * soft_timeout_ratio if timeout >= 30 and 0 < soft_timeout_ratio < 1 else None
    try:
        while True:
            if cancelled is not None and cancelled.is_set():
                was_cancelled = True
                _terminate_process_tree(proc)
                break
            now_mono = time.monotonic()
            remaining = deadline - now_mono
            if remaining <= 0:
                timed_out = True
                _terminate_process_tree(proc)
                break
            if soft_deadline is not None and not soft_warned and now_mono >= soft_deadline:
                soft_warned = True
                elapsed_s = int(now_mono - start_mono)
                rem_s = max(1, int(remaining))
                _emit_watchdog_event({
                    "type": "dispatcher.soft_timeout_warning",
                    "elapsed_s": elapsed_s,
                    "remaining_s": rem_s,
                    "message": f"Reached 80% time budget ({elapsed_s}s elapsed, {rem_s}s remaining).",
                })
                _emit_progress(f"soft-timeout warning: {elapsed_s}s elapsed, {rem_s}s remaining")
            if eff_idle > 0 and (now_mono - last_activity[0]) >= eff_idle:
                idle_timed_out = True
                timed_out = True
                _emit_watchdog_event({
                    "type": "dispatcher.idle_timeout",
                    "idle_s": int(now_mono - last_activity[0]),
                    "message": f"No output received for {eff_idle}s; terminating stalled process tree.",
                })
                _terminate_process_tree(proc)
                break
            poll_cap = 0.2 if (cancelled is not None or eff_idle > 0) else 1.0
            wait_slice = min(remaining, poll_cap)
            try:
                proc.wait(timeout=wait_slice)
                break
            except subprocess.TimeoutExpired:
                continue

        if not timed_out and not was_cancelled and os.name != "nt" and _pgid_alive(proc.pid):
            _terminate_process_tree(proc)

        stdout_thread.join(timeout=3)
        stderr_thread.join(timeout=3)
        if stdin_thread is not None:
            stdin_thread.join(timeout=1)

        out = "".join(stdout_chunks)
        err = "".join(stderr_chunks)
        if was_cancelled:
            return 130, out, err, False
        if idle_timed_out:
            idle_note = f"[dispatcher] Idle timeout after {eff_idle}s without output (process tree terminated)"
            if stderr_log_fh is not None:
                with contextlib.suppress(OSError):
                    if err and not err.endswith("\n"):
                        stderr_log_fh.write("\n")
                    stderr_log_fh.write(idle_note + "\n")
                    stderr_log_fh.flush()
            return 125, out.strip(), f"{err}\n{idle_note}".strip(), True
        if timed_out:
            timeout_note = f"[dispatcher] Timed out after {timeout}s (process tree terminated)"
            if stderr_log_fh is not None:
                with contextlib.suppress(OSError):
                    if err and not err.endswith("\n"):
                        stderr_log_fh.write("\n")
                    stderr_log_fh.write(timeout_note + "\n")
                    stderr_log_fh.flush()
            return 124, out.strip(), f"{err}\n{timeout_note}".strip(), True
        rc = proc.returncode if proc.returncode is not None else 1
        return rc, out, err, False
    finally:
        if stdout_log_fh is not None:
            with contextlib.suppress(OSError):
                stdout_log_fh.close()
        if stderr_log_fh is not None:
            with contextlib.suppress(OSError):
                stderr_log_fh.close()


_ORIG_RUN_SUBPROCESS = run_subprocess_with_timeout


def _resolve_live_daemon_script() -> Path | None:
    repo_candidate = SKILL_DIR.parent.parent / "plugins" / "codex-console" / "server" / "live-daemon.mjs"
    if repo_candidate.is_file():
        return repo_candidate
    cfg_root = Path(os.path.expanduser(os.environ.get("GEMINI_CONFIG_DIR") or "~/.gemini/config"))
    installed_candidate = cfg_root / "plugins" / "codex-console" / "server" / "live-daemon.mjs"
    if installed_candidate.is_file():
        return installed_candidate
    return None


def _resolve_live_daemon_dir() -> Path:
    override = os.environ.get("CODEX_LIVE_DAEMON_DIR")
    if override:
        return Path(os.path.expanduser(override)).resolve()
    if STATE_DIR.resolve() != _DEFAULT_STATE_DIR.resolve():
        return (STATE_DIR / "live-daemon").resolve()
    return Path(os.path.expanduser("~/.local/state/codex-console")).resolve()


def _daemon_http_request(
    info: dict[str, Any],
    method: str,
    endpoint: str,
    payload: dict[str, Any] | None = None,
    timeout_sec: float = 15.0,
) -> dict[str, Any]:
    import http.client

    conn = http.client.HTTPConnection("127.0.0.1", int(info["port"]), timeout=timeout_sec)
    try:
        headers = {"Authorization": f"Bearer {info['token']}"}
        body_bytes = None
        if payload is not None:
            body_bytes = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json"
            headers["Content-Length"] = str(len(body_bytes))
        conn.request(method, endpoint, body=body_bytes, headers=headers)
        resp = conn.getresponse()
        raw = resp.read(2 * 1024 * 1024).decode("utf-8", errors="replace")
        parsed = json.loads(raw) if raw.strip() else {}
        if 200 <= resp.status < 300 and parsed.get("ok") is not False:
            return parsed
        raise RuntimeError(str(parsed.get("error") or f"live-daemon HTTP {resp.status}"))
    finally:
        conn.close()


def _ensure_live_daemon(codex_bin: str | None = None, *, reply: bool = False) -> dict[str, Any]:
    daemon_dir = _resolve_live_daemon_dir()
    daemon_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    # Serialize discovery and replacement across both batch threads and separate dispatch processes.
    with (daemon_dir / "live-daemon.lock").open("a+") as lock, _exclusive_file_lock(lock):
        return _ensure_live_daemon_locked(daemon_dir, codex_bin, reply=reply)


def _ensure_live_daemon_locked(daemon_dir: Path, codex_bin: str | None, *, reply: bool) -> dict[str, Any]:
    info_path = daemon_dir / "live-daemon.json"
    codex_home = os.environ.get("CODEX_HOME") or os.path.expanduser("~/.codex")

    def _probe_existing() -> tuple[dict[str, Any], dict[str, Any]] | None:
        try:
            info = json.loads(info_path.read_text(encoding="utf-8"))
        except (FileNotFoundError, ValueError):
            return None
        if not isinstance(info, dict) or not isinstance(info.get("port"), int) or not isinstance(info.get("token"), str):
            return None
        try:
            return info, _daemon_http_request(info, "GET", "/health", None, timeout_sec=2.0)
        except ConnectionRefusedError:
            return None

    probed = _probe_existing()
    if reply:
        if not probed:
            raise RuntimeError("The live daemon for this session is no longer available.")
        return probed[0]
    if not codex_bin:
        raise RuntimeError("codex CLI not found")

    existing = None
    if probed:
        existing, health = probed
        current_bin = health.get("codexBin")
        idle = (health.get("activeCount") == 0 and not health.get("inFlightTurns")
                and not health.get("pendingApprovals"))
        if (idle and current_bin and os.path.normcase(os.path.realpath(current_bin))
                != os.path.normcase(os.path.realpath(codex_bin))):
            result = _daemon_http_request(existing, "POST", "/shutdown", {}, timeout_sec=1.5)
            if result.get("stopping") is True:
                existing = None
    if existing is None:
        node_bin = get_node_bin()
        daemon_script = _resolve_live_daemon_script()
        if not node_bin or not daemon_script:
            raise RuntimeError("Node.js or live-daemon.mjs not available for bidirectional app-server.")
        _chmod_safe(daemon_dir, 0o700)
        idle_ms = "15000" if STATE_DIR.resolve() != _DEFAULT_STATE_DIR.resolve() else str(20 * 60 * 1000)
        spawn_env = build_exec_env({
            "CODEX_BIN": codex_bin,
            "CODEX_HOME": codex_home,
            "CODEX_CONSOLE_DATA_DIR": str(daemon_dir),
            "CODEX_LIVE_DAEMON_DIR": str(daemon_dir),
        })
        if spawn_env.get("AGY_MODELS_CACHE_FILE"):
            spawn_env["AGY_MODELS_CACHE_FILE"] = os.path.abspath(os.path.expanduser(spawn_env["AGY_MODELS_CACHE_FILE"]))
        popen_kw: dict[str, Any] = {
            "cwd": str(daemon_dir),
            "env": spawn_env,
            "stdin": subprocess.DEVNULL,
            "stdout": subprocess.DEVNULL,
            "stderr": subprocess.DEVNULL,
        }
        if os.name == "nt":
            popen_kw["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
        else:
            popen_kw["start_new_session"] = True
        subprocess.Popen(
            [node_bin, "--no-warnings", str(daemon_script), "--data-dir", str(daemon_dir), "--idle-ms", idle_ms],
            **popen_kw,
        )
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            current = _probe_existing()
            if current and (not probed or current[0] != probed[0]):
                existing = current[0]
                break
            time.sleep(0.05)
        if existing is None:
            raise RuntimeError("Timed out starting local Codex live-daemon.")

    _daemon_http_request(existing, "POST", "/ensure", {}, timeout_sec=12.0)
    return existing


def _should_use_live_daemon(codex_bin: str | None, *, cu: bool = False) -> bool:
    if cu or not codex_bin:
        return False
    mode = os.environ.get("AGY_DISPATCH_TRANSPORT", "auto").strip().lower()
    if mode == "exec":
        return False
    if run_subprocess_with_timeout is not _ORIG_RUN_SUBPROCESS:
        return False
    if os.path.normcase(os.path.realpath(codex_bin)) == os.path.normcase(os.path.realpath(sys.executable)):
        return False
    return bool(get_node_bin() and _resolve_live_daemon_script())


def _wait_live_daemon_turn(
    *,
    daemon_info: dict[str, Any],
    task_id: str,
    thread_id: str,
    timeout: int,
    idle_timeout: int,
    events_log_path: Path,
    initial_seq: int = 0,
) -> dict[str, Any]:
    start_mono = time.monotonic()
    deadline = start_mono + max(1, timeout)
    soft_deadline = start_mono + timeout * 0.8 if timeout >= 30 else None
    soft_warned = False
    after_seq = initial_seq
    event_lines: list[str] = []
    if events_log_path.exists():
        with contextlib.suppress(OSError):
            existing_txt = events_log_path.read_text(encoding="utf-8")
            if existing_txt:
                event_lines.append(existing_txt if existing_txt.endswith("\n") else existing_txt + "\n")

    log_fh = _open_private_log(events_log_path)
    try:
        for prev in event_lines:
            log_fh.write(prev)
        log_fh.flush()

        while True:
            with locked_state() as state:
                rec = state["tasks"].get(task_id) or {}
                if rec.get("status") == "stopped":
                    with contextlib.suppress(Exception):
                        _daemon_http_request(daemon_info, "POST", "/turn/interrupt", {"threadId": thread_id}, timeout_sec=5.0)
                    return {
                        "state": "stopped",
                        "threadId": thread_id,
                        "turnId": None,
                        "pendingApprovals": [],
                        "lastAgentMessage": "",
                        "turnError": "Stopped manually.",
                        "tokenUsage": None,
                        "eventsText": "".join(event_lines),
                    }

            now_mono = time.monotonic()
            remaining = deadline - now_mono
            if remaining <= 0:
                with contextlib.suppress(Exception):
                    _daemon_http_request(daemon_info, "POST", "/turn/interrupt", {"threadId": thread_id}, timeout_sec=5.0)
                return {
                    "state": "timed_out",
                    "threadId": thread_id,
                    "turnId": None,
                    "pendingApprovals": [],
                    "lastAgentMessage": "",
                    "turnError": f"Timed out after {timeout}s.",
                    "tokenUsage": None,
                    "eventsText": "".join(event_lines),
                }

            if soft_deadline is not None and not soft_warned and now_mono >= soft_deadline:
                soft_warned = True
                elapsed_s = int(now_mono - start_mono)
                rem_s = max(1, int(remaining))
                warn_line = json.dumps({
                    "type": "dispatcher.soft_timeout_warning",
                    "elapsed_s": elapsed_s,
                    "remaining_s": rem_s,
                    "message": f"Reached 80% time budget ({elapsed_s}s elapsed, {rem_s}s remaining).",
                }, ensure_ascii=False) + "\n"
                event_lines.append(warn_line)
                log_fh.write(warn_line)
                log_fh.flush()
                _emit_progress(f"soft-timeout warning: {elapsed_s}s elapsed, {rem_s}s remaining")

            slice_ms = int(min(2000.0, max(250.0, remaining * 1000.0)))
            wait_res = _daemon_http_request(
                daemon_info,
                "POST",
                "/turn/wait",
                {
                    "threadId": thread_id,
                    "timeoutMs": slice_ms,
                    "idleTimeoutMs": max(0, int(idle_timeout or 0)) * 1000,
                    "afterSeq": after_seq,
                },
                timeout_sec=max(8.0, slice_ms / 1000.0 + 5.0),
            )
            for ev in wait_res.get("events") or []:
                ln = json.dumps(ev, ensure_ascii=False) + "\n"
                event_lines.append(ln)
                log_fh.write(ln)
            log_fh.flush()
            after_seq = int(wait_res.get("nextSeq") or after_seq)

            st = str(wait_res.get("state") or "")
            if st in ("waiting_brain", "completed", "failed", "interrupted", "timed_out", "idle_timeout", "disconnected", "not_found"):
                return {
                    **wait_res,
                    "eventsText": "".join(event_lines),
                }
    finally:
        with contextlib.suppress(OSError):
            log_fh.close()


def prune_state_and_runs(
    state: dict[str, Any],
    *,
    max_tasks: int | None = None,
    retention_days: int | None = None,
) -> dict[str, Any]:
    """Prune oldest terminal/cleaned task records whose worktrees no longer exist."""
    max_keep = max(
        1,
        max_tasks
        if max_tasks is not None
        else int(os.environ.get("AGY_DISPATCH_MAX_TASKS", str(DEFAULT_MAX_TASKS))),
    )
    days = max(
        0,
        retention_days
        if retention_days is not None
        else int(os.environ.get("AGY_DISPATCH_RETENTION_DAYS", str(DEFAULT_RETENTION_DAYS))),
    )
    tasks = state.get("tasks", {})
    if not isinstance(tasks, dict):
        return {"pruned_tasks": 0, "pruned_run_dirs": 0}

    cutoff = datetime.now(timezone.utc) - timedelta(days=days) if days > 0 else None
    prunable_statuses = {"completed", "failed", "timed_out", "cleaned", "partial_cleaned", "cancelled", "stopped", "interrupted"}

    candidates: list[tuple[str, str, dict[str, Any]]] = []
    for tid, rec in tasks.items():
        if not isinstance(rec, dict):
            continue
        if rec.get("status") not in prunable_statuses:
            continue
        wt = rec.get("worktree_path")
        if wt and Path(wt).exists():
            continue
        ts = str(rec.get("updated_at") or rec.get("created_at") or "")
        candidates.append((ts, tid, rec))

    candidates.sort(key=lambda item: item[0])  # oldest first
    to_remove: list[tuple[str, dict[str, Any]]] = []
    remaining = len(tasks)

    for ts, tid, rec in candidates:
        expired = False
        if cutoff is not None and ts:
            try:
                parsed = datetime.fromisoformat(ts.replace("Z", "+00:00"))
                if parsed.tzinfo is None:
                    parsed = parsed.replace(tzinfo=timezone.utc)
                expired = parsed < cutoff
            except ValueError:
                expired = False
        if expired or remaining > max_keep:
            to_remove.append((tid, rec))
            remaining -= 1

    pruned_dirs = 0
    for tid, rec in to_remove:
        tasks.pop(tid, None)
        run_dir_raw = rec.get("run_dir")
        if isinstance(run_dir_raw, str) and run_dir_raw:
            run_path = Path(run_dir_raw)
            try:
                resolved_runs = RUNS_DIR.resolve()
                resolved_target = run_path.resolve()
                if resolved_target.parent == resolved_runs and resolved_target.is_dir():
                    shutil.rmtree(resolved_target, ignore_errors=True)
                    pruned_dirs += 1
            except OSError:
                pass
    return {"pruned_tasks": len(to_remove), "pruned_run_dirs": pruned_dirs}


CU_RUN_ID = re.compile(r"[0-9a-f]{32}")
CU_TASK_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
CU_SHA = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})")
CU_PERMISSIONS = ("sandbox", "network", "approval_policy")
CU_REPORT_STATES = ("completed", "partial", "blocked", "failed")


def parse_cu_repair(payload: str | None) -> dict[str, Any] | None:
    """Parse and validate the host-supplied CU repair context (run id, expected HEAD, permission snapshot)."""
    if not payload:
        return None
    try:
        repair = json.loads(payload)
    except json.JSONDecodeError as exc:
        raise ValueError("Invalid CU repair context.") from exc
    if not isinstance(repair, dict):
        raise ValueError("Invalid CU repair context.")
    run_id = repair.get("run_id")
    expected_head = repair.get("expected_head")
    permissions = repair.get("permissions")
    if not isinstance(run_id, str) or not CU_RUN_ID.fullmatch(run_id):
        raise ValueError("Invalid CU repair run id.")
    if not isinstance(expected_head, str) or not CU_SHA.fullmatch(expected_head):
        raise ValueError("Invalid CU repair expected HEAD.")
    if (not isinstance(permissions, dict) or permissions.keys() != set(CU_PERMISSIONS)
            or type(permissions["network"]) is not bool or permissions["approval_policy"] not in VALID_APPROVAL_POLICIES):
        raise ValueError("Invalid CU repair permission snapshot.")
    if permissions.get("sandbox") != "workspace-write":
        raise ValueError("CU repair requires the authorized workspace-write sandbox.")
    if not isinstance(repair.get("git_dir"), str) or not repair["git_dir"] or not isinstance(repair.get("target"), dict):
        raise ValueError("CU repair requires a Git worktree identity and target binding.")
    return repair


def _validate_cu_repair_state(
    task: dict[str, Any],
    repair: dict[str, Any],
    *,
    session_id: str,
    workdir: Path,
    sandbox: str,
    network: bool,
    policy: str,
) -> None:
    """Atomically reject a CU repair that would escalate privileges or race another run.

    Called while holding the dispatch state lock so the checks and the subsequent
    status transition are indivisible: the task must not already be running, its
    session/worktree/HEAD must still match the reservation, and the effective
    sandbox/network/approval policy must never exceed the original authorization.
    """
    if task.get("status") == "running":
        raise ValueError("CU repair is already running for this task.")
    authorized = task.get("cu_authorized_permissions")
    if not isinstance(authorized, dict) or authorized != repair["permissions"]:
        raise ValueError("CU repair authorized permission snapshot changed.")
    if authorized.get("sandbox") != "workspace-write":
        raise ValueError("CU repair requires the authorized workspace-write sandbox.")
    if task.get("session_id") != session_id:
        raise ValueError("CU repair session ID does not match the saved task.")
    worktree_fields = ("workdir", "worktree_path")
    if task.get("isolation") != "worktree" or any(
        not task.get(field) or Path(task[field]).resolve() != workdir for field in worktree_fields
    ):
        raise ValueError("CU repair worktree does not match the saved task.")
    if sandbox != authorized.get("sandbox"):
        raise ValueError("CU repair may not change the sandbox.")
    if network is not False:
        raise ValueError("CU repair requires --no-network.")
    if policy != "never":
        raise ValueError("CU repair requires a controlled approval policy.")
    if task.get("cu_target") != repair["target"]:
        raise ValueError("CU repair target changed after authorization.")
    git_bin = get_git_bin()
    if not git_bin:
        raise ValueError("CU repair requires Git to verify the reserved worktree.")
    identity = run_git([git_bin, "-C", str(workdir), "rev-parse", "--absolute-git-dir", "--verify", "HEAD^{commit}"], timeout=5)
    lines = identity.stdout.splitlines()
    if identity.returncode != 0 or len(lines) != 2 or Path(lines[0]).resolve() != Path(repair["git_dir"]).resolve():
        raise ValueError("CU repair Git worktree identity changed.")
    if lines[1] != repair["expected_head"]:
        raise ValueError("CU repair worktree HEAD drifted from the reserved revision.")


def parse_cu_report(report_path: Path, exit_code: int) -> dict[str, Any]:
    report = None
    with contextlib.suppress(OSError, ValueError):
        report = json.loads(report_path.read_text(encoding="utf-8"))
    fields = {"status", "summary", "verification_passed", "notes_for_orchestrator",
              "files_modified", "commands_run", "risks_or_followups"}
    if (isinstance(report, dict) and report.keys() == fields and report["status"] in CU_REPORT_STATES
            and isinstance(report["summary"], str) and report["summary"].strip()
            and isinstance(report["notes_for_orchestrator"], str) and type(report["verification_passed"]) is bool
            and all(isinstance(report[key], list) and all(isinstance(item, str) for item in report[key])
                    for key in ("files_modified", "commands_run", "risks_or_followups"))):
        if exit_code != 0 or (report["status"] == "completed" and not report["verification_passed"]):
            report.update(status="failed", verification_passed=False)
        return report
    return {"status": "failed", "summary": "No valid structured CU repair report was produced.",
            "verification_passed": False, "notes_for_orchestrator": "", "files_modified": [],
            "commands_run": [], "risks_or_followups": []}


def cu_relay(operation: str, payload: dict[str, Any]) -> dict[str, Any]:
    import http.client

    port = os.environ.get("CODEX_CU_DISPATCH_PORT", "")
    token = os.environ.get("CODEX_CU_DISPATCH_TOKEN", "")
    if not port.isdecimal() or not 1024 <= int(port) <= 65535 or not re.fullmatch(r"[A-Za-z0-9_-]{43,128}", token):
        raise ValueError("The managed CU launch requires a trusted dispatcher credential.")
    connection = http.client.HTTPConnection("127.0.0.1", int(port), timeout=5)
    try:
        connection.request("POST", f"/cu/dispatch/{operation}", json.dumps(payload), {
            "Content-Type": "application/json", "Authorization": f"Bearer {token}",
        })
        response = connection.getresponse()
        if response.status != 200:
            raise RuntimeError("The CU host declined the managed launch operation.")
        return json.loads(response.read(16_384))["value"]
    finally:
        connection.close()


@contextlib.contextmanager
def cu_worker_grant(task_id: str, run_id: str, timeout: int, cmd: list[str], expected_target=None):
    import http.client

    scope = {"taskId": task_id, "runId": run_id}
    try:
        grant = cu_relay("grant", {**scope, "timeoutSeconds": timeout})
        if expected_target is not None and grant["target"] != expected_target:
            raise ValueError("The CU host target changed after repair authorization.")
        with locked_state() as state:
            task = state["tasks"].get(task_id, {})
            if task.get("status") != "running" or task.get("cu_run_id") != run_id:
                raise ValueError("The managed CU launch has lost its reservation.")
            task["cu_target"] = grant["target"]
        at = cmd.index("--json")
        prefix = "mcp_servers.cu_worker."
        cmd[at:at] = [
            "-c", prefix + "command=" + json.dumps(grant["node"], ensure_ascii=False),
            "-c", prefix + "args=" + json.dumps([grant["workerEntry"]], ensure_ascii=False),
            "-c", prefix + 'env_vars=["CODEX_CU_WORKER_PORT","CODEX_CU_WORKER_TOKEN"]',
            "-c", prefix + "enabled=true",
            "-c", prefix + "required=true",
        ]
        yield build_exec_env({
            "CODEX_CU_WORKER_PORT": os.environ["CODEX_CU_DISPATCH_PORT"],
            "CODEX_CU_WORKER_TOKEN": grant["token"],
        })
    finally:
        with contextlib.suppress(OSError, ValueError, RuntimeError, http.client.HTTPException):
            cu_relay("revoke", scope)


def execute_single_task(
    *,
    prompt: str,
    cwd: Path,
    backend: str,
    difficulty: str,
    model: str | None,
    effort: str | None,
    quality: str,
    alternate: bool | None,
    prefer_wide: bool,
    sandbox: str,
    network: bool | None = None,
    network_approved: bool = True,
    approval_policy: str = DEFAULT_APPROVAL_POLICY,
    service_tier: str | None = None,
    isolation: str,
    warmup_mode: str = "auto",
    warmup_paths: str | list[str] | None = None,
    timeout: int,
    idle_timeout: int = 0,
    files_hint: list[str] | None,
    title: str | None = None,
    context: str | None = None,
    contract: str | None = None,
    verify: str | list[str] | None = None,
    brief_file: str | None = None,
    task_id: str | None,
    result_file: str | None = None,
    dry_run: bool,
    cu: bool = False,
) -> dict[str, Any]:
    if not cwd.exists() or not cwd.is_dir():
        raise ValueError(f"Target cwd does not exist or is not a directory: {cwd}")
    if sandbox not in VALID_SANDBOXES:
        raise ValueError(f"Unsupported sandbox: {sandbox}")
    eff_network = default_network_for_sandbox(sandbox, network)
    enforce_network_policy(sandbox, eff_network, network_approved)
    policy = validate_approval_policy(approval_policy)
    eff_service_tier = normalize_service_tier(service_tier)
    eff_warmup_mode = normalize_warmup_mode(warmup_mode)
    parsed_warmup_paths = parse_warmup_paths(warmup_paths)

    brief = normalize_structured_brief(
        prompt=prompt,
        title=title,
        context=context,
        files_hint=files_hint,
        contract=contract,
        verify=verify,
        brief_file=brief_file,
    )
    eff_files = brief["files"] or files_hint

    backend = normalize_backend(backend)
    selected_model(model)
    if effort is not None:
        validate_effort(effort)
    if task_id and (Path(task_id).name != task_id or task_id in (".", "..")):
        raise ValueError("Task ID must be a single path component.")
    if isolation not in VALID_ISOLATIONS:
        raise ValueError(f"Unsupported isolation: {isolation}")
    git_info = inspect_git(cwd)
    validate_verify_commands(brief.get("verify") or [], cwd, git_info.get("repo_root"))
    eff_isolation, isolation_reason = resolve_isolation(isolation, sandbox, git_info)
    tid = task_id or make_task_id("run")
    if cu and (not task_id or not CU_TASK_ID.fullmatch(tid) or eff_isolation != "worktree" or not 1 <= timeout <= 3600):
        raise ValueError("A CU launch requires a configured task ID, a managed worktree, and a timeout from 1 to 3600 seconds.")
    cu_run_id = uuid.uuid4().hex if cu else None

    codex_bin = get_codex_bin()
    if not codex_bin and not dry_run:
        raise RuntimeError("codex CLI not found")
    routing = resolve_model_and_effort(
        difficulty=difficulty,
        prompt=brief["goal"],
        files_hint=eff_files,
        explicit_model=model,
        explicit_effort=effort,
        quality=quality,
        alternate=alternate,
        prefer_wide=prefer_wide,
    )
    model_used = routing["model"]
    effort_used = routing["effort"]

    run_dir = RUNS_DIR / tid
    report_path = run_dir / "last_message.json"
    worker_prompt = build_worker_prompt(
        brief["goal"],
        sandbox=sandbox,
        network=eff_network,
        is_resume=False,
        files_hint=eff_files,
        timeout_sec=timeout,
        brief=brief,
    )

    workdir = cwd
    worktree_path = None
    branch_name = None
    warmup_report: dict[str, Any] = {"mode": eff_warmup_mode, "warmed": [], "skipped": []}
    if not dry_run:
        ensure_state_dirs()
        run_dir.mkdir(parents=True, exist_ok=False)
        _chmod_safe(run_dir, 0o700)
        _write_private_text(run_dir / "brief.json", json.dumps(brief, ensure_ascii=False, indent=2) + "\n")
    if eff_isolation == "worktree":
        if dry_run:
            workdir = worktree_path_for(git_info["repo_root"], tid)
        else:
            try:
                workdir, branch_name = create_worktree(git_info["repo_root"], tid, git_info["head_sha"])
                warmup_report = warmup_worktree(
                    git_info["repo_root"], workdir, run_dir, mode=eff_warmup_mode, paths=parsed_warmup_paths
                )
            except (OSError, RuntimeError):
                with contextlib.suppress(OSError):
                    shutil.rmtree(run_dir, ignore_errors=True)
                raise
        worktree_path = str(workdir)

    cmd = build_codex_exec_cmd(
        codex_bin=codex_bin or "codex",
        workdir=workdir,
        model=model_used,
        effort=effort_used,
        sandbox=sandbox,
        network=eff_network,
        approval_policy=policy,
        service_tier=eff_service_tier,
        report_path=report_path,
        is_git_repo=git_info["is_git_repo"],
    )
    if dry_run:
        return {
            "dry_run": True, "task_id": tid, "title": brief["title"], "brief": brief,
            "backend": backend, "routing": routing,
            "isolation": eff_isolation, "isolation_reason": isolation_reason, "sandbox": sandbox,
            "network": eff_network, "approval_policy": policy, "service_tier": eff_service_tier,
            "warmup_mode": eff_warmup_mode, "warmup_paths": parsed_warmup_paths,
            "idle_timeout": max(0, int(idle_timeout or 0)), "git": git_info,
            "preview_workdir": str(workdir), "command": cmd,
        }

    started_at = utc_now()
    running_record = {
        "task_id": tid,
        "title": brief["title"],
        "brief": brief,
        "backend": backend,
        "model": model_used,
        "effort": effort_used,
        "service_tier": eff_service_tier,
        "difficulty": routing["effective_difficulty"],
        "repo_root": git_info["repo_root"],
        "is_git_repo": git_info["is_git_repo"],
        "base_sha": git_info["head_sha"],
        "original_cwd": str(cwd),
        "workdir": str(workdir),
        "worktree_path": worktree_path,
        "branch": branch_name,
        "isolation": eff_isolation,
        "warmup": warmup_report if warmup_report["warmed"] else None,
        "sandbox": sandbox,
        "network": eff_network,
        "approval_policy": policy,
        "session_id": None,
        "status": "running",
        "exit_code": None,
        "pid": None,
        "dispatcher_pid": os.getpid(),
        "created_at": started_at,
        "updated_at": started_at,
        "run_dir": str(run_dir),
        "active_run_dir": str(run_dir),
    }
    if brief.get("files"):
        running_record["scope_baseline"] = _snapshot_scope(workdir)
    if brief.get("verify"):
        running_record["verification_context"] = _verification_context(running_record)
    if cu:
        running_record.update(cu_run_id=cu_run_id, cu_authorized_permissions={
            field: running_record[field] for field in CU_PERMISSIONS
        })
    # Record running task state BEFORE launching child process so crashes remain visible & cleanable.
    with locked_state() as state:
        state["tasks"][tid] = running_record

    linked_session_id: list[str] = []
    t0 = time.monotonic()

    def _on_start(child_pid: int) -> None:
        with contextlib.suppress(Exception):
            with locked_state() as state:
                rec = state["tasks"].get(tid)
                if rec and rec.get("status") == "running":
                    rec["pid"] = child_pid
                    rec["dispatcher_pid"] = os.getpid()
                    rec["updated_at"] = utc_now()
        _emit_progress(f"started task={tid} pid={child_pid} model={model_used} effort={effort_used}")

    def _on_stdout_line(raw_line: str) -> None:
        if linked_session_id:
            return
        stripped = raw_line.strip()
        if not stripped or not stripped.startswith("{"):
            return
        try:
            ev = json.loads(stripped)
        except json.JSONDecodeError:
            return
        sid = extract_session_id_from_obj(ev)
        if not sid:
            return
        linked_session_id.append(sid)
        with contextlib.suppress(Exception):
            with locked_state() as state:
                rec = state["tasks"].get(tid)
                if rec and not rec.get("session_id"):
                    rec["session_id"] = sid
                    rec["updated_at"] = utc_now()
        _emit_progress(f"linked task={tid} session={sid}")

    stage = "write_prompt"
    try:
        _write_private_text(run_dir / "prompt.txt", worker_prompt)
        live_daemon_info = None
        if _should_use_live_daemon(codex_bin, cu=cu):
            with contextlib.suppress(Exception):
                live_daemon_info = _ensure_live_daemon(codex_bin)

        if live_daemon_info is not None:
            stage = "live_daemon"
            dev_instructions = build_developer_instructions(
                sandbox=sandbox,
                network=eff_network,
                files_hint=eff_files,
                verify_cmds=brief.get("verify"),
                timeout_sec=timeout,
                enable_ask_brain=True,
            )
            clean_prompt = build_worker_prompt(
                brief["goal"],
                sandbox=sandbox,
                network=eff_network,
                is_resume=False,
                files_hint=eff_files,
                timeout_sec=timeout,
                brief=brief,
                include_contract_footer=False,
            )
            output_schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
            started_turn = _daemon_http_request(
                live_daemon_info,
                "POST",
                "/turn/start",
                {
                    "cwd": str(workdir),
                    "prompt": clean_prompt,
                    "model": model_used,
                    "effort": effort_used,
                    "serviceTier": eff_service_tier or "",
                    "approvalPolicy": policy,
                    "sandbox": sandbox,
                    "networkAccess": eff_network,
                    "developerInstructions": dev_instructions,
                    "enableAskBrain": True,
                    "autoApproveRoutine": True,
                    "outputSchema": output_schema,
                },
                timeout_sec=20.0,
            )
            session_id = str(started_turn.get("threadId") or "") or None
            codex_pid = started_turn.get("pid")
            with locked_state() as state:
                rec = state["tasks"].get(tid)
                if rec:
                    rec["session_id"] = session_id
                    rec["pid"] = codex_pid
                    rec["transport"] = "app-server"
                    rec["updated_at"] = utc_now()
            _emit_progress(f"started task={tid} pid={codex_pid} session={session_id} model={model_used} effort={effort_used}")

            settled = _wait_live_daemon_turn(
                daemon_info=live_daemon_info,
                task_id=tid,
                thread_id=session_id or "",
                timeout=timeout,
                idle_timeout=idle_timeout,
                events_log_path=run_dir / "events.jsonl",
            )
            settled_state = str(settled.get("state") or "completed")
            if settled_state == "waiting_brain":
                pending = settled.get("pendingApprovals") or []
                now = utc_now()
                result = {
                    "status": "waiting_brain",
                    "task_id": tid,
                    "title": brief["title"],
                    "brief": brief,
                    "backend": backend,
                    "transport": "app-server",
                    "model_used": model_used,
                    "effort_used": effort_used,
                    "routing": routing,
                    "isolation": eff_isolation,
                    "sandbox": sandbox,
                    "network": eff_network,
                    "approval_policy": policy,
                    "workdir": str(workdir),
                    "branch": branch_name,
                    "session_id": session_id,
                    "turn_id": settled.get("turnId"),
                    "exit_code": 0,
                    "timed_out": False,
                    "pending_interactions": pending,
                    "next_action": f'Respond via: dispatch.py reply --task-id "{tid}" --answer "<response>" (or --decision accept|decline)',
                    "run_dir": str(run_dir),
                }
                serialized = json.dumps(result, ensure_ascii=False, indent=2) + "\n"
                _write_private_text(run_dir / "result.json", serialized)
                if result_file:
                    _write_private_text(Path(result_file).resolve(), serialized)
                with locked_state() as state:
                    state["tasks"][tid] = {
                        **running_record,
                        "transport": "app-server",
                        "session_id": session_id,
                        "status": "waiting_brain",
                        "pending_interactions": pending,
                        "exit_code": 0,
                        "pid": codex_pid,
                        "updated_at": now,
                    }
                _emit_progress(f"paused task={tid} status=waiting_brain session={session_id} pending={len(pending)}")
                return result

            last_msg = str(settled.get("lastAgentMessage") or "").strip()
            if last_msg:
                _write_private_text(report_path, last_msg + "\n")
            timed_out = settled_state in ("timed_out", "idle_timeout")
            rc = 0 if settled_state == "completed" else (124 if timed_out else 1)
            turn_err = str(settled.get("turnError") or "").strip()
            report = parse_report_file(
                report_path,
                last_msg or None,
                turn_err,
                rc,
                event_errors=[turn_err] if turn_err else None,
            )
            tu = settled.get("tokenUsage") or {}
            usage = {
                "input_tokens": tu.get("inputTokens", 0),
                "cached_input_tokens": tu.get("cachedInputTokens", 0),
                "output_tokens": tu.get("outputTokens", 0),
                "reasoning_output_tokens": tu.get("reasoningTokens", 0),
            } if tu else None
            git_truth = _task_git_truth(workdir, git_info["head_sha"], running_record)
            now = utc_now()
            final_status = (
                "stopped" if settled_state == "stopped"
                else "timed_out" if timed_out
                else report.get("status", "completed" if rc == 0 else "failed")
            )
            final_status, rc, verification = run_verification_gate(
                brief, git_truth, report, final_status, rc, workdir=workdir, run_dir=run_dir,
                sandbox=sandbox, policy=policy,
                deadline=t0 + timeout, codex_bin=codex_bin, network=eff_network, task=running_record,
            )
            task_record = {
                **running_record,
                "transport": "app-server",
                "session_id": session_id,
                "pending_interactions": [],
                "status": final_status,
                "exit_code": rc,
                "pid": None,
                "updated_at": now,
            }
            result = {
                "status": final_status,
                "task_id": tid,
                "title": brief["title"],
                "brief": brief,
                "backend": backend,
                "transport": "app-server",
                "model_used": model_used,
                "effort_used": effort_used,
                "routing": routing,
                "isolation": eff_isolation,
                "isolation_reason": isolation_reason,
                "sandbox": sandbox,
                "network": eff_network,
                "approval_policy": policy,
                "workdir": str(workdir),
                "branch": branch_name,
                "session_id": session_id,
                "exit_code": rc,
                "timed_out": timed_out,
                "usage": usage,
                "report": report,
                **verification,
                "git_truth": git_truth,
                "run_dir": str(run_dir),
            }
            serialized = json.dumps(result, ensure_ascii=False, indent=2) + "\n"
            _write_private_text(run_dir / "result.json", serialized)
            if result_file:
                _write_private_text(Path(result_file).resolve(), serialized)
            with locked_state() as state:
                existing = state["tasks"].get(tid) or {}
                if existing.get("status") == "stopped" and rc != 0:
                    task_record["status"] = "stopped"
                    final_status = "stopped"
                state["tasks"][tid] = task_record
                prune_state_and_runs(state)
            _emit_progress(f"finished task={tid} status={final_status} exit={rc} elapsed={int(time.monotonic() - t0)}s")
            return result

        stage = "subprocess"
        stream_kwargs = {
            "stdout_log_path": run_dir / "events.jsonl",
            "stderr_log_path": run_dir / "stderr.log",
            "idle_timeout": idle_timeout,
            "on_start": _on_start,
            "on_stdout_line": _on_stdout_line,
        }
        if cu:
            with cu_worker_grant(tid, cu_run_id, timeout, cmd) as worker_env:
                rc, stdout_text, stderr_text, timed_out = run_subprocess_with_timeout(
                    cmd, cwd=workdir, stdin_text=worker_prompt, timeout=timeout, env=worker_env, **stream_kwargs
                )
        else:
            rc, stdout_text, stderr_text, timed_out = run_subprocess_with_timeout(
                cmd, cwd=workdir, stdin_text=worker_prompt, timeout=timeout, **stream_kwargs
            )
        stage = "persist_logs"
        _ensure_log_persisted(run_dir / "events.jsonl", stdout_text)
        _ensure_log_persisted(run_dir / "stderr.log", stderr_text)
        stage = "parse_report"
        parsed_events = parse_codex_events(stdout_text)
        report = parse_report_file(
            report_path,
            parsed_events["last_agent_text"],
            stderr_text,
            rc,
            event_errors=parsed_events["errors"],
        )
        session_id = parsed_events["session_id"] or (linked_session_id[0] if linked_session_id else None)
        usage = parsed_events["usage"]

        stage = "collect_git_truth"
        git_truth = _task_git_truth(workdir, git_info["head_sha"], running_record)
        now = utc_now()
        final_status = "timed_out" if timed_out else report.get("status", "completed" if rc == 0 else "failed")

        final_status, rc, verification = run_verification_gate(
            brief, git_truth, report, final_status, rc, workdir=workdir, run_dir=run_dir,
            sandbox=sandbox, policy=policy,
            deadline=t0 + timeout, codex_bin=codex_bin, network=eff_network, task=running_record,
        )
        task_record = {
            **running_record,
            "session_id": session_id,
            "status": final_status,
            "exit_code": rc,
            "pid": None,
            "updated_at": now,
        }

        result = {
            "status": final_status,
            "task_id": tid,
            "title": brief["title"],
            "brief": brief,
            "backend": backend,
            "model_used": model_used,
            "effort_used": effort_used,
            "routing": routing,
            "isolation": eff_isolation,
            "isolation_reason": isolation_reason,
            "sandbox": sandbox,
            "network": eff_network,
            "approval_policy": policy,
            "workdir": str(workdir),
            "branch": branch_name,
            "session_id": session_id,
            "exit_code": rc,
            "timed_out": timed_out,
            "usage": usage,
            "report": report,
            **verification,
            "git_truth": git_truth,
            "run_dir": str(run_dir),
        }
        stage = "write_result"
        serialized = json.dumps(result, ensure_ascii=False, indent=2) + "\n"
        _write_private_text(run_dir / "result.json", serialized)
        if result_file:
            _write_private_text(Path(result_file).resolve(), serialized)
        stage = "finalize_state"
        with locked_state() as state:
            existing = state["tasks"].get(tid) or {}
            if existing.get("status") == "stopped" and rc != 0:
                task_record["status"] = "stopped"
                final_status = "stopped"
            if cu:
                task_record["cu_target"] = existing["cu_target"]
            state["tasks"][tid] = task_record
            prune_state_and_runs(state)
        _emit_progress(f"finished task={tid} status={final_status} exit={rc} elapsed={int(time.monotonic() - t0)}s")
        return result
    except Exception as exc:
        with contextlib.suppress(Exception):
            with locked_state() as state:
                rec = state["tasks"].get(tid)
                if rec and rec.get("status") == "running":
                    rec.update(
                        status="failed",
                        exit_code=rec.get("exit_code") if rec.get("exit_code") is not None else -1,
                        pid=None,
                        failed_stage=stage,
                        error=str(exc),
                        cleanable=True,
                        updated_at=utc_now(),
                    )
        raise


def cmd_health(_args: argparse.Namespace) -> int:
    candidates = list_codex_candidates()
    codex_bin = get_codex_bin(candidates)
    node_bin = get_node_bin()
    git_bin = get_git_bin()

    codex_ver = probe_version([codex_bin, "--version"]) if codex_bin else None
    node_ver = probe_version([node_bin, "--version"]) if node_bin else None
    git_ver = probe_version(safe_git_command([git_bin, "--version"])) if git_bin else None
    frontier = discover_frontier_models()

    healthy = bool(
        codex_bin
        and codex_ver
        and git_bin
        and SCHEMA_PATH.exists()
    )

    payload = {
        "healthy": healthy,
        "schema_exists": SCHEMA_PATH.exists(),
        "state_dir": str(STATE_DIR),
        "default_quality_mode": "smart",
        "codex": {"bin": codex_bin, "version": codex_ver, "candidates": candidates},
        "node": {"bin": node_bin, "version": node_ver},
        "git": {"bin": git_bin, "version": git_ver},
        "frontier_models": {
            "exists": frontier["exists"],
            "source_file": frontier["source_file"],
            "client_version": frontier["client_version"],
            "flagship": frontier["flagship"],
            "wide_fast": frontier["wide_fast"],
            "listed_models_count": len(frontier["listed_models"]),
            "listed_slugs": frontier["listed_slugs"],
        },
    }
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0 if healthy else 1


def cmd_run(args: argparse.Namespace) -> int:
    prompt_text = ""
    if args.prompt == "-":
        prompt_text = sys.stdin.read()
    elif args.prompt is not None:
        prompt_text = args.prompt
    result = execute_single_task(
        prompt=prompt_text,
        cwd=Path(args.cwd).resolve(),
        backend=args.backend,
        difficulty=args.difficulty,
        model=args.model,
        effort=args.effort,
        quality=args.quality,
        alternate=args.alternate,
        prefer_wide=args.prefer_wide,
        sandbox=args.sandbox,
        network=args.network,
        network_approved=args.network_approved,
        approval_policy=args.approval_policy,
        service_tier=args.service_tier,
        isolation=args.isolation,
        warmup_mode=args.warmup_mode,
        warmup_paths=args.warmup_paths,
        timeout=args.timeout,
        idle_timeout=args.idle_timeout,
        files_hint=args.files,
        title=args.title,
        context=args.context,
        contract=args.contract,
        verify=args.verify,
        brief_file=args.brief_file,
        task_id=args.task_id,
        result_file=args.result_file,
        dry_run=args.dry_run,
        cu=args.cu,
    )
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result.get("dry_run") or result.get("exit_code", 1) == 0 else 1


def _is_resume_manifest_item(item: dict[str, Any]) -> bool:
    return item.get("resume") is True or item.get("mode") == "resume"


def cmd_batch(args: argparse.Namespace) -> int:
    manifest_path = Path(args.manifest).resolve()
    items = json.loads(manifest_path.read_text(encoding="utf-8"))
    if isinstance(items, dict) and "tasks" in items:
        items = items["tasks"]
    if not isinstance(items, list) or not items:
        raise ValueError("Manifest must be a non-empty JSON list or an object with a 'tasks' list.")

    seen_owned_files: dict[str, int] = {}
    frontier = None
    # Pre-validate every manifest item's policy and file-ownership boundaries BEFORE starting any worker.
    for idx, item in enumerate(items):
        if not isinstance(item, dict):
            raise ValueError(f"Manifest item #{idx} must be a JSON object.")
        raw_goal = item.get("prompt") or item.get("goal")
        if (not isinstance(raw_goal, str) or not raw_goal.strip()) and not item.get("brief_file"):
            raise ValueError(f"Manifest item #{idx} requires a non-empty prompt/goal or brief_file.")
        is_resume_item = _is_resume_manifest_item(item)
        if is_resume_item and not (item.get("task_id") or item.get("session_id")):
            raise ValueError(f"Resume manifest item #{idx} requires 'task_id' or 'session_id'.")
        if item.get("task_id") is not None:
            raw_tid = item["task_id"]
            if not isinstance(raw_tid, str) or Path(raw_tid).name != raw_tid or raw_tid in (".", ".."):
                raise ValueError("Task ID must be a single path component.")
        item_sandbox = item.get("sandbox") if is_resume_item else item.get("sandbox", "workspace-write")
        if item_sandbox is not None and item_sandbox not in VALID_SANDBOXES:
            raise ValueError(f"Unsupported sandbox: {item_sandbox}")
        eff_sb = item_sandbox or "workspace-write"
        raw_net = item.get("network", args.network)
        if raw_net is not None and not isinstance(raw_net, bool):
            raise ValueError("Manifest network must be true or false.")
        eff_net = default_network_for_sandbox(eff_sb, raw_net)
        item_network_approved = item.get("network_approved", args.network_approved)
        if not isinstance(item_network_approved, bool):
            raise ValueError("Manifest network_approved must be true or false.")
        enforce_network_policy(eff_sb, eff_net, item_network_approved)
        item_brief = normalize_structured_brief(
            prompt=raw_goal, files_hint=item.get("files"), verify=item.get("verify"), brief_file=item.get("brief_file"),
        )
        item_files = item_brief["files"]
        if not is_resume_item and item_brief.get("verify"):
            item_cwd = Path(item.get("cwd") or args.cwd or Path.cwd()).resolve()
            try:
                validate_verify_commands(item_brief["verify"], item_cwd, inspect_git(item_cwd).get("repo_root"))
            except ValueError as exc:
                raise ValueError(f"Manifest item #{idx}: {exc}") from exc
        if not is_resume_item and eff_sb == "workspace-write" and len(items) > 1:
            for norm_f in item_files:
                if norm_f in seen_owned_files:
                    raise ValueError(
                        f"Overlapping parallel file ownership on '{norm_f}' between manifest items #{seen_owned_files[norm_f]} and #{idx}. Split into non-overlapping modules or run sequentially."
                    )
                seen_owned_files[norm_f] = idx
        if item.get("approval_policy") is not None:
            validate_approval_policy(item["approval_policy"])
        else:
            validate_approval_policy(args.approval_policy)
        normalize_backend(item.get("backend", args.backend))
        model = selected_model(item.get("model"))
        if item.get("effort") is not None:
            validate_effort(item.get("effort"))
        if item.get("effort") == "persistent":
            if frontier is None:
                frontier = discover_frontier_models()
            try:
                persistent_model(frontier, explicit_model=model)
            except ValueError as exc:
                raise ValueError(f"Manifest item #{idx}: {exc}") from exc

    default_cwd = Path(args.cwd).resolve() if args.cwd else Path.cwd().resolve()

    def _run_item(idx: int, item: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        item_alt = item.get("alternate")
        if item_alt is None and "no_alternate" in item:
            item_alt = not bool(item["no_alternate"])
        raw_net = item.get("network", args.network)
        item_network_approved = item.get("network_approved", args.network_approved)
        if _is_resume_manifest_item(item):
            with contextlib.ExitStack() as lifetime:
                _rc, res = execute_resume_task(
                    prompt_text=item.get("prompt") or item.get("goal") or "",
                    task_id=item.get("task_id"),
                    session_id=item.get("session_id"),
                    cwd=item.get("cwd") or (str(default_cwd) if args.cwd else None),
                    difficulty=item.get("difficulty", "auto"),
                    quality=item.get("quality", args.quality),
                    model=item.get("model"),
                    effort=item.get("effort"),
                    alternate=item_alt,
                    prefer_wide=bool(item.get("prefer_wide", False)),
                    sandbox=item.get("sandbox"),
                    network=raw_net,
                    network_approved=item_network_approved,
                    approval_policy=item.get("approval_policy"),
                    timeout=int(item.get("timeout", args.timeout)),
                    result_file=item.get("result_file"),
                    dry_run=args.dry_run,
                    cu_repair=None,
                    cancelled=threading.Event(),
                    lifetime=lifetime,
                )
            return idx, res

        item_cwd = Path(item.get("cwd", default_cwd)).resolve()
        item_sandbox = item.get("sandbox", "workspace-write")
        item_iso = item.get("isolation", "auto")
        # Enforce worktree isolation when multiple concurrent write tasks share a Git repo
        if len(items) > 1 and item_sandbox == "workspace-write" and item_iso == "auto":
            item_iso = "worktree"
        item_policy = item.get("approval_policy", args.approval_policy)
        res = execute_single_task(
            prompt=item.get("prompt") or item.get("goal") or "",
            cwd=item_cwd,
            backend=item.get("backend", args.backend),
            difficulty=item.get("difficulty", "auto"),
            model=item.get("model"),
            effort=item.get("effort"),
            quality=item.get("quality", args.quality),
            alternate=item_alt,
            prefer_wide=bool(item.get("prefer_wide", False)),
            sandbox=item_sandbox,
            network=raw_net,
            network_approved=item_network_approved,
            approval_policy=item_policy,
            isolation=item_iso,
            timeout=int(item.get("timeout", args.timeout)),
            files_hint=item.get("files"),
            title=item.get("title"),
            context=item.get("context"),
            contract=item.get("contract"),
            verify=item.get("verify"),
            brief_file=item.get("brief_file"),
            task_id=item.get("task_id"),
            result_file=item.get("result_file"),
            dry_run=args.dry_run,
        )
        return idx, res

    ordered: list[dict[str, Any] | None] = [None] * len(items)
    completed_count = 0
    if not args.dry_run:
        _emit_progress(f"batch started total={len(items)} max_concurrency={max(1, args.max_concurrency)}")
    from concurrent.futures import ThreadPoolExecutor, as_completed

    with ThreadPoolExecutor(max_workers=max(1, args.max_concurrency)) as pool:
        futures = [pool.submit(_run_item, i, item) for i, item in enumerate(items)]
        for fut in as_completed(futures):
            idx, res = fut.result()
            ordered[idx] = res
            completed_count += 1
            if not args.dry_run:
                st = res.get("status") or (res.get("report") or {}).get("status") or ("completed" if res.get("exit_code") == 0 else "failed")
                _emit_progress(
                    f"batch progress {completed_count}/{len(items)} task={res.get('task_id')} status={st} exit={res.get('exit_code')}"
                )

    results = [r for r in ordered if r is not None]
    failed = [r for r in results if not r.get("dry_run") and r.get("exit_code", 1) != 0]
    waiting = [r for r in results if r.get("status") == "waiting_brain"]
    summary = {
        "batch_total": len(results),
        "batch_failed": len(failed),
        "batch_waiting_brain": len(waiting),
        "dry_run": args.dry_run,
        "results": results,
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0 if not failed else 1


def codex_tasks(state: dict[str, Any]) -> dict[str, Any]:
    """Return only Codex records, including older records without a backend field."""
    return {tid: task for tid, task in state["tasks"].items()
            if isinstance(task, dict) and task.get("backend", SUPPORTED_BACKEND) in _COMPAT_BACKENDS}


def cmd_resume(args: argparse.Namespace) -> int:
    cu_repair = parse_cu_repair(args.cu_repair)
    with contextlib.ExitStack() as lifetime:
        return _resume(args, cu_repair, lifetime)


def execute_resume_task(
    *,
    prompt_text: str,
    task_id: str | None,
    session_id: str | None,
    cwd: str | None,
    difficulty: str,
    quality: str,
    model: str | None,
    effort: str | None,
    alternate: bool | None,
    prefer_wide: bool,
    sandbox: str | None,
    network: bool | None,
    network_approved: bool,
    approval_policy: str | None,
    service_tier: str | None = None,
    timeout: int,
    idle_timeout: int = 0,
    result_file: str | None,
    dry_run: bool,
    cu_repair: dict[str, Any] | None,
    cancelled: threading.Event,
    lifetime: contextlib.ExitStack,
) -> tuple[int, dict[str, Any]]:
    task_record: dict[str, Any] | None = None
    if task_id:
        with locked_state() as state:
            task_record = codex_tasks(state).get(task_id)
        if not task_record:
            raise ValueError(f"Unknown task_id: {task_id}")

    resolved_session_id = session_id or (task_record or {}).get("session_id")
    if not resolved_session_id:
        raise ValueError("No session_id available to resume (pass --session-id or valid --task-id).")
    if task_record and session_id and session_id != task_record.get("session_id"):
        raise ValueError("The supplied session ID does not match the saved task.")
    if not task_record:
        with locked_state() as state:
            task_record = next((t for t in state["tasks"].values()
                                if isinstance(t, dict) and t.get("session_id") == resolved_session_id), None)
            if task_record and task_record.get("backend", SUPPORTED_BACKEND) not in _COMPAT_BACKENDS:
                raise ValueError("The saved session does not belong to Codex.")
    original = task_record or {}
    if (original.get("brief") or {}).get("verify"):
        original.setdefault("verification_context", _verification_context(original))
    backend = "codex"
    workdir = Path(cwd or original.get("workdir") or ".").resolve()
    if not workdir.is_dir():
        raise ValueError(f"Workdir does not exist: {workdir}")

    eff_sandbox = sandbox or original.get("sandbox", "workspace-write")
    if cu_repair is not None:
        eff_network = bool(network) if network is not None else False
    elif network is None and original.get("verification_context") and not original.get("network"):
        eff_network = False
    else:
        eff_network = default_network_for_sandbox(eff_sandbox, network)
    enforce_network_policy(eff_sandbox, eff_network, bool(network_approved))
    policy = validate_approval_policy(
        approval_policy or original.get("approval_policy") or DEFAULT_APPROVAL_POLICY
    )
    base_sha = original.get("base_sha")
    git_info = inspect_git(workdir)
    codex_bin = get_codex_bin()
    if not codex_bin and not dry_run:
        raise RuntimeError("codex CLI not found")
    inherit = difficulty == "auto" and not prefer_wide and quality == "smart"
    inherited_effort = original.get("effort") if inherit else None
    inherited_model = original.get("model") if inherit and effort != "persistent" else None
    frontier = None
    if original.get("effort") == "persistent" and effort != "persistent" and not selected_model(model):
        frontier = _ordinary_resume_frontier(effort)
        if frontier["listed_models"] and inherited_model not in frontier["listed_slugs"]:
            inherited_model = None
    routing = resolve_model_and_effort(
        difficulty=difficulty,
        prompt=prompt_text,
        explicit_model=model or inherited_model,
        explicit_effort=effort or (inherited_effort if inherited_effort != "persistent" else None),
        frontier=frontier,
        quality=quality,
        alternate=alternate,
        prefer_wide=prefer_wide,
    )
    model_used = routing["model"]
    effort_used = routing["effort"]
    resume_tid = task_id or original.get("task_id") or make_task_id("resume")
    turn_id = make_task_id("turn")
    if cu_repair is not None:
        run_dir = RUNS_DIR / resume_tid / ("cu-" + cu_repair["run_id"])
    else:
        run_dir = Path(original.get("run_dir") or RUNS_DIR / resume_tid) / turn_id
    report_path = run_dir / "last_message.json"
    eff_service_tier = normalize_service_tier(service_tier)
    worker_prompt = build_worker_prompt(
        prompt_text, sandbox=eff_sandbox, network=eff_network, is_resume=True, timeout_sec=timeout
    )

    cmd = build_codex_resume_cmd(
        codex_bin=codex_bin or "codex",
        session_id=resolved_session_id,
        model=model_used,
        effort=effort_used,
        sandbox=eff_sandbox,
        network=eff_network,
        approval_policy=policy,
        service_tier=eff_service_tier,
        report_path=report_path,
        is_git_repo=git_info["is_git_repo"],
    )
    if dry_run:
        return 0, {
            "dry_run": True,
            "task_id": resume_tid,
            "backend": backend,
            "session_id": resolved_session_id,
            "workdir": str(workdir),
            "sandbox": eff_sandbox,
            "network": eff_network,
            "approval_policy": policy,
            "routing": routing,
            "command": cmd,
        }

    ensure_state_dirs()

    started_at = utc_now()
    with locked_state() as state:
        rec = state["tasks"].get(resume_tid)
        if cu_repair is not None:
            if not rec:
                raise ValueError("Unknown task_id for CU repair.")
            _validate_cu_repair_state(
                rec, cu_repair, session_id=resolved_session_id, workdir=workdir, sandbox=eff_sandbox,
                network=eff_network, policy=policy,
            )
        elif rec and rec.get("status") == "running" and rec.get("cu_run_id"):
            raise ValueError("The managed CU task is already running.")
        run_dir.mkdir(parents=True, exist_ok=False)
        _chmod_safe(run_dir, 0o700)
        if cu_repair is not None:
            lock_file = run_dir / "active.lock"
            lock_fh = lifetime.enter_context(lock_file.open("a+", encoding="utf-8"))
            _chmod_safe(lock_file, 0o600)
            lifetime.enter_context(_exclusive_file_lock(lock_fh))
        _write_private_text(run_dir / "prompt.txt", worker_prompt)
        if rec:
            if original.get("verification_context"):
                rec.setdefault("verification_context", original["verification_context"])
            rec.update(
                model=model_used,
                effort=effort_used,
                approval_policy=policy,
                status="running",
                exit_code=None,
                error=None,
                failed_stage=None,
                pid=None,
                dispatcher_pid=os.getpid(),
                active_run_dir=str(run_dir),
                updated_at=started_at,
            )
            if cu_repair is not None:
                rec.update(cu_run_id=cu_repair["run_id"], sandbox=eff_sandbox, network=eff_network)
        else:
            state["tasks"][resume_tid] = {
                "task_id": resume_tid,
                "backend": backend,
                "model": model_used,
                "effort": effort_used,
                "difficulty": routing["effective_difficulty"],
                "repo_root": git_info["repo_root"],
                "is_git_repo": git_info["is_git_repo"],
                "base_sha": base_sha or git_info["head_sha"],
                "original_cwd": str(workdir),
                "workdir": str(workdir),
                "worktree_path": None,
                "branch": git_info["branch"],
                "isolation": "inplace",
                "sandbox": eff_sandbox,
                "network": eff_network,
                "approval_policy": policy,
                "session_id": resolved_session_id,
                "status": "running",
                "exit_code": None,
                "pid": None,
                "dispatcher_pid": os.getpid(),
                "created_at": started_at,
                "updated_at": started_at,
                "run_dir": str(run_dir.parent),
                "active_run_dir": str(run_dir),
            }

    if cu_repair is not None:
        def _cancel_repair(_signum: int, _frame: Any) -> None:
            cancelled.set()
        for sig in (signal.SIGTERM, signal.SIGINT):
            with contextlib.suppress(ValueError, OSError, AttributeError):
                signal.signal(sig, _cancel_repair)

    t0 = time.monotonic()

    def _on_start(child_pid: int) -> None:
        with contextlib.suppress(Exception):
            with locked_state() as state:
                rec = state["tasks"].get(resume_tid)
                if rec and rec.get("status") == "running":
                    rec["pid"] = child_pid
                    rec["dispatcher_pid"] = os.getpid()
                    rec["updated_at"] = utc_now()
        _emit_progress(f"resumed task={resume_tid} pid={child_pid} session={resolved_session_id} turn={turn_id}")

    stage = "subprocess"
    try:
        live_daemon_info = None
        if cu_repair is None and _should_use_live_daemon(codex_bin, cu=False):
            with contextlib.suppress(Exception):
                live_daemon_info = _ensure_live_daemon(codex_bin)

        if live_daemon_info is not None:
            stage = "live_daemon"
            output_schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
            started_turn = _daemon_http_request(
                live_daemon_info,
                "POST",
                "/turn/start",
                {
                    "threadId": resolved_session_id,
                    "cwd": str(workdir),
                    "prompt": prompt_text.strip(),
                    "model": model_used,
                    "effort": effort_used,
                    "serviceTier": eff_service_tier or "",
                    "approvalPolicy": policy,
                    "sandbox": eff_sandbox,
                    "networkAccess": eff_network,
                    "enableAskBrain": True,
                    "autoApproveRoutine": True,
                    "outputSchema": output_schema,
                },
                timeout_sec=20.0,
            )
            new_session_id = str(started_turn.get("threadId") or resolved_session_id)
            codex_pid = started_turn.get("pid")
            with locked_state() as state:
                rec = state["tasks"].get(resume_tid)
                if rec:
                    rec["session_id"] = new_session_id
                    rec["pid"] = codex_pid
                    rec["transport"] = "app-server"
                    rec["updated_at"] = utc_now()
            _emit_progress(f"resumed task={resume_tid} pid={codex_pid} session={new_session_id} turn={turn_id}")

            settled = _wait_live_daemon_turn(
                daemon_info=live_daemon_info,
                task_id=resume_tid,
                thread_id=new_session_id,
                timeout=timeout,
                idle_timeout=idle_timeout,
                events_log_path=run_dir / "events.jsonl",
            )
            settled_state = str(settled.get("state") or "completed")
            if settled_state == "waiting_brain":
                pending = settled.get("pendingApprovals") or []
                result = {
                    "status": "waiting_brain",
                    "task_id": resume_tid,
                    "turn_id": turn_id,
                    "backend": backend,
                    "transport": "app-server",
                    "model_used": model_used,
                    "effort_used": effort_used,
                    "routing": routing,
                    "sandbox": eff_sandbox,
                    "network": eff_network,
                    "approval_policy": policy,
                    "workdir": str(workdir),
                    "session_id": new_session_id,
                    "exit_code": 0,
                    "timed_out": False,
                    "pending_interactions": pending,
                    "next_action": f'Respond via: dispatch.py reply --task-id "{resume_tid}" --answer "<response>"',
                    "run_dir": str(run_dir),
                }
                serialized = json.dumps(result, ensure_ascii=False, indent=2) + "\n"
                _write_private_text(run_dir / "result.json", serialized)
                if result_file:
                    _write_private_text(Path(result_file).resolve(), serialized)
                with locked_state() as state:
                    rec = state["tasks"].get(resume_tid)
                    if rec:
                        rec.update(
                            transport="app-server",
                            session_id=new_session_id,
                            sandbox=eff_sandbox,
                            network=eff_network,
                            workdir=str(workdir),
                            status="waiting_brain",
                            pending_interactions=pending,
                            exit_code=0,
                            pid=codex_pid,
                            active_run_dir=str(run_dir),
                            updated_at=utc_now(),
                        )
                return 0, result

            last_msg = str(settled.get("lastAgentMessage") or "").strip()
            if last_msg:
                _write_private_text(report_path, last_msg + "\n")
            timed_out = settled_state in ("timed_out", "idle_timeout")
            rc = 0 if settled_state == "completed" else (124 if timed_out else 1)
            turn_err = str(settled.get("turnError") or "").strip()
            report = parse_report_file(
                report_path, last_msg or None, turn_err, rc,
                event_errors=[turn_err] if turn_err else None,
            )
            tu = settled.get("tokenUsage") or {}
            usage = {
                "input_tokens": tu.get("inputTokens", 0),
                "cached_input_tokens": tu.get("cachedInputTokens", 0),
                "output_tokens": tu.get("outputTokens", 0),
                "reasoning_output_tokens": tu.get("reasoningTokens", 0),
            } if tu else None
            git_truth = _task_git_truth(workdir, base_sha, original)
            status = "stopped" if settled_state == "stopped" else ("timed_out" if timed_out else report["status"])
            status, rc, verification = run_verification_gate(
                original.get("brief"), git_truth, report, status, rc, workdir=workdir, run_dir=run_dir,
                sandbox=eff_sandbox, policy=policy,
                deadline=t0 + timeout, codex_bin=codex_bin, network=eff_network, task=original,
            )
            result = {
                "status": status,
                "task_id": resume_tid,
                "turn_id": turn_id,
                "backend": backend,
                "transport": "app-server",
                "model_used": model_used,
                "effort_used": effort_used,
                "routing": routing,
                "sandbox": eff_sandbox,
                "network": eff_network,
                "approval_policy": policy,
                "workdir": str(workdir),
                "session_id": new_session_id,
                "exit_code": rc,
                "timed_out": timed_out,
                "usage": usage,
                "report": report,
                **verification,
                "git_truth": git_truth,
                "run_dir": str(run_dir),
            }
            serialized = json.dumps(result, ensure_ascii=False, indent=2) + "\n"
            _write_private_text(run_dir / "result.json", serialized)
            if result_file:
                _write_private_text(Path(result_file).resolve(), serialized)
            with locked_state() as state:
                record = state["tasks"].get(resume_tid)
                if record:
                    final_status = "stopped" if (record.get("status") == "stopped" and rc != 0) else status
                    record.update(
                        transport="app-server",
                        model=model_used,
                        effort=effort_used,
                        session_id=new_session_id,
                        sandbox=eff_sandbox,
                        network=eff_network,
                        approval_policy=policy,
                        pending_interactions=[],
                        status=final_status,
                        exit_code=rc,
                        pid=None,
                        active_run_dir=str(run_dir),
                        updated_at=utc_now(),
                    )
                    status = final_status
                prune_state_and_runs(state)
            _emit_progress(f"finished resume task={resume_tid} status={status} exit={rc} elapsed={int(time.monotonic() - t0)}s")
            return (0 if rc == 0 else 1), result

        stream_kwargs = {
            "stdout_log_path": run_dir / "events.jsonl",
            "stderr_log_path": run_dir / "stderr.log",
            "idle_timeout": idle_timeout,
            "on_start": _on_start,
        }
        if cu_repair is not None:
            with cu_worker_grant(
                resume_tid, cu_repair["run_id"], timeout, cmd,
                expected_target=cu_repair.get("target"),
            ) as worker_env:
                rc, stdout_text, stderr_text, timed_out = run_subprocess_with_timeout(
                    cmd, cwd=workdir, stdin_text=worker_prompt, timeout=timeout,
                    env=worker_env, cancelled=cancelled, **stream_kwargs,
                )
        else:
            rc, stdout_text, stderr_text, timed_out = run_subprocess_with_timeout(
                cmd, cwd=workdir, stdin_text=worker_prompt, timeout=timeout, **stream_kwargs
            )
        stage = "persist_logs"
        _ensure_log_persisted(run_dir / "events.jsonl", stdout_text)
        _ensure_log_persisted(run_dir / "stderr.log", stderr_text)
        stage = "parse_report"
        parsed_events = parse_codex_events(stdout_text)
        new_session_id = parsed_events["session_id"] or resolved_session_id
        if cu_repair is not None:
            if new_session_id != resolved_session_id:
                rc = rc or 1
                new_session_id = resolved_session_id
            report = parse_cu_report(report_path, rc)
        else:
            report = parse_report_file(
                report_path, parsed_events["last_agent_text"], stderr_text, rc,
                event_errors=parsed_events["errors"],
            )
        usage = parsed_events["usage"]

        stage = "collect_git_truth"
        git_truth = _task_git_truth(workdir, base_sha, original)
        result = {
            "task_id": resume_tid,
            "turn_id": turn_id,
            "backend": backend,
            "model_used": model_used,
            "effort_used": effort_used,
            "routing": routing,
            "sandbox": eff_sandbox,
            "network": eff_network,
            "approval_policy": policy,
            "workdir": str(workdir),
            "session_id": new_session_id,
            "exit_code": rc,
            "timed_out": timed_out,
            "usage": usage,
            "report": report,
            "git_truth": git_truth,
            "run_dir": str(run_dir),
        }
        if cu_repair is not None:
            result.update(
                cu_run_id=cu_repair["run_id"],
                expected_head=cu_repair["expected_head"],
                interrupted=bool(cancelled.is_set()),
            )
        status = "timed_out" if timed_out else report["status"]
        if cu_repair is None:
            status, rc, verification = run_verification_gate(
                original.get("brief"), git_truth, report, status, rc, workdir=workdir, run_dir=run_dir,
                sandbox=eff_sandbox, policy=policy, deadline=t0 + timeout,
                codex_bin=codex_bin, network=eff_network, task=original,
            )
            result.update(verification, status=status, exit_code=rc)
        if result.get("interrupted"):
            status = "interrupted"
        stage = "write_result"
        serialized = json.dumps(result, ensure_ascii=False, indent=2) + "\n"
        _write_private_text(run_dir / "result.json", serialized)
        if result_file:
            _write_private_text(Path(result_file).resolve(), serialized)

        # Unconditionally persist effective sandbox, network, approval_policy, and session_id.
        stage = "finalize_state"
        with locked_state() as state:
            record = state["tasks"].get(resume_tid)
            if record:
                final_status = "stopped" if (record.get("status") == "stopped" and rc != 0) else status
                record.update(
                    model=model_used,
                    effort=effort_used,
                    session_id=new_session_id,
                    sandbox=eff_sandbox,
                    network=eff_network,
                    approval_policy=policy,
                    status=final_status,
                    exit_code=rc,
                    pid=None,
                    active_run_dir=str(run_dir),
                    updated_at=utc_now(),
                )
                status = final_status
            prune_state_and_runs(state)
        _emit_progress(f"finished resume task={resume_tid} status={status} exit={rc} elapsed={int(time.monotonic() - t0)}s")
    except Exception as exc:
        with contextlib.suppress(Exception):
            with locked_state() as state:
                rec = state["tasks"].get(resume_tid)
                if rec and rec.get("status") == "running":
                    rec.update(
                        status="failed",
                        exit_code=-1,
                        pid=None,
                        failed_stage=stage,
                        error=str(exc),
                        cleanable=True,
                        updated_at=utc_now(),
                    )
        raise
    return (0 if rc == 0 else 1), result


def _resume(args: argparse.Namespace, cu_repair: dict[str, Any] | None, lifetime: contextlib.ExitStack) -> int:
    cancelled = threading.Event()
    if cu_repair is not None:
        if args.prompt != "-" or not args.task_id or not CU_TASK_ID.fullmatch(args.task_id):
            raise ValueError("CU repair requires a task ID and a managed stdin channel.")
        prompt_text = json.loads(sys.stdin.buffer.readline().decode("utf-8"))
        if not isinstance(prompt_text, str) or not prompt_text.strip():
            raise ValueError("Invalid CU repair prompt.")

        def _watch_host() -> None:
            try:
                os.read(sys.stdin.fileno(), 1)
            except OSError:
                pass
            finally:
                cancelled.set()

        threading.Thread(target=_watch_host, daemon=True).start()
    else:
        prompt_text = sys.stdin.read() if args.prompt == "-" else args.prompt

    code, result = execute_resume_task(
        prompt_text=prompt_text,
        task_id=args.task_id,
        session_id=args.session_id,
        cwd=args.cwd,
        difficulty=args.difficulty,
        quality=args.quality,
        model=args.model,
        effort=args.effort,
        alternate=args.alternate,
        prefer_wide=args.prefer_wide,
        sandbox=args.sandbox,
        network=args.network,
        network_approved=bool(args.network_approved),
        approval_policy=args.approval_policy,
        service_tier=args.service_tier,
        timeout=args.timeout,
        idle_timeout=args.idle_timeout,
        result_file=args.result_file,
        dry_run=args.dry_run,
        cu_repair=cu_repair,
        cancelled=cancelled,
        lifetime=lifetime,
    )
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return code


def cmd_cu_recover(args: argparse.Namespace) -> int:
    if not CU_TASK_ID.fullmatch(args.task_id) or not CU_RUN_ID.fullmatch(args.repair_id):
        raise ValueError("Invalid CU recovery reservation.")
    lock_file = RUNS_DIR / args.task_id / ("cu-" + args.repair_id) / "active.lock"
    status = "settled"
    with locked_state() as state:
        task = state["tasks"].get(args.task_id)
        if task and task.get("status") == "running" and task.get("cu_run_id") == args.repair_id:
            try:
                with lock_file.open("r+", encoding="utf-8") as lock_fh, _exclusive_file_lock(lock_fh, timeout_sec=0):
                    status = "interrupted"
            except FileNotFoundError:
                status = "interrupted"
            except TimeoutError:
                status = "active"
            if status == "interrupted":
                task.update(status=status, updated_at=utc_now())
    print(status)
    return 0


def cmd_review(args: argparse.Namespace) -> int:
    task_record: dict[str, Any] | None = None
    if args.task_id:
        with locked_state() as state:
            task_record = codex_tasks(state).get(args.task_id)
        if not task_record:
            raise ValueError(f"Unknown task_id: {args.task_id}")

    workdir = Path(args.cwd or (task_record["workdir"] if task_record else ".")).resolve()
    if not workdir.exists():
        raise ValueError(f"Workdir does not exist: {workdir}")

    base_sha = args.base or (task_record.get("base_sha") if task_record else None)
    git_truth = collect_git_truth(workdir, base_sha)
    backend = "codex"

    codex_bin = get_codex_bin()
    if not codex_bin and not args.dry_run:
        raise RuntimeError("codex CLI not found")
    frontier = discover_frontier_models()
    flagship = frontier["flagship"]
    wide_fast = frontier["wide_fast"]
    flagship_slug, wide_slug = flagship["slug"], wide_fast["slug"]
    author_model = task_record.get("model") if task_record else None

    review_model = selected_model(args.model)
    if args.effort == "persistent":
        review_model = persistent_model(frontier, prefer_wide=author_model == flagship_slug, explicit_model=review_model)
    elif not review_model:
        review_model = wide_slug if author_model == flagship_slug else flagship_slug

    if args.effort:
        review_effort = validate_effort(args.effort)
    else:
        matched = next((m for m in frontier["listed_models"] if m["slug"] == review_model), None)
        effs = matched["supported_efforts"] if matched else []
        chain = ("max", "xhigh", "high") if args.quality == "max" else ("high", "xhigh", "medium")
        review_effort = pick_supported_effort(chain, effs)

    review_id = make_task_id("review")
    run_dir = RUNS_DIR / review_id
    review_out = run_dir / "review_output.txt"

    policy = validate_approval_policy(args.approval_policy)
    eff_service_tier = normalize_service_tier(getattr(args, "service_tier", None))
    cmd = [
        codex_bin or "codex",
        "exec",
        "review",
    ]
    if review_model:
        cmd.extend(["-m", review_model])
    if review_effort:
        cmd.extend(["-c", f'model_reasoning_effort="{review_effort}"'])
    if eff_service_tier:
        cmd.extend(["-c", f'service_tier="{eff_service_tier}"'])
    cmd.extend([
        "-c",
        'sandbox_mode="read-only"',
        "-c",
        f'approval_policy="{policy}"',
        "--json",
        "-o",
        str(review_out),
    ])
    review_base = base_sha if not args.uncommitted and (args.base or git_truth.get("has_new_commits")) else None
    scope = (f"changes relative to {review_base}" if review_base
             else "the staged, unstaged, and untracked changes in the working tree")
    # Codex review accepts a scope flag OR a custom stdin prompt. Keep the scope and exclusions together.
    stdin_prompt = f"Review {scope}. Focus on source changes and ignore dist/ and node_modules/."
    if getattr(args, "adversarial", False):
        stdin_prompt += "\n\n" + ADVERSARIAL_REVIEW_PROMPT
    if args.prompt:
        stdin_prompt += "\n\n" + args.prompt
    if not git_truth.get("is_git"):
        cmd.append("--skip-git-repo-check")
    cmd.append("-")

    if args.dry_run:
        print(
            json.dumps(
                {
                    "dry_run": True,
                    "review_id": review_id,
                    "sandbox": "read-only",
                    "approval_policy": policy,
                    "backend": backend,
                    "review_model": review_model,
                    "review_effort": review_effort,
                    "workdir": str(workdir),
                    "command": cmd,
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        return 0

    ensure_state_dirs()
    run_dir.mkdir(parents=True, exist_ok=False)
    _chmod_safe(run_dir, 0o700)
    _write_private_text(run_dir / "prompt.txt", stdin_prompt)
    started_at = utc_now()
    review_record = {
        "task_id": review_id, "backend": backend, "model": review_model, "effort": review_effort,
        "difficulty": "hard", "repo_root": str(workdir) if git_truth.get("is_git") else None,
        "is_git_repo": bool(git_truth.get("is_git")), "base_sha": base_sha, "original_cwd": str(workdir),
        "workdir": str(workdir), "worktree_path": None, "branch": None, "isolation": "inplace",
        "sandbox": "read-only", "network": False, "approval_policy": policy, "session_id": None,
        "status": "running", "exit_code": None, "pid": None, "dispatcher_pid": os.getpid(),
        "created_at": started_at, "updated_at": started_at,
        "run_dir": str(run_dir), "active_run_dir": str(run_dir),
    }
    with locked_state() as state:
        state["tasks"][review_id] = review_record

    linked_review_session: list[str] = []
    t0 = time.monotonic()

    def _on_review_start(child_pid: int) -> None:
        with contextlib.suppress(Exception):
            with locked_state() as state:
                rec = state["tasks"].get(review_id)
                if rec and rec.get("status") == "running":
                    rec["pid"] = child_pid
                    rec["dispatcher_pid"] = os.getpid()
                    rec["updated_at"] = utc_now()
        _emit_progress(f"started review={review_id} pid={child_pid} model={review_model} effort={review_effort}")

    def _on_review_stdout_line(raw_line: str) -> None:
        if linked_review_session:
            return
        stripped = raw_line.strip()
        if not stripped or not stripped.startswith("{"):
            return
        try:
            ev = json.loads(stripped)
        except json.JSONDecodeError:
            return
        sid = extract_session_id_from_obj(ev)
        if not sid:
            return
        linked_review_session.append(sid)
        with contextlib.suppress(Exception):
            with locked_state() as state:
                rec = state["tasks"].get(review_id)
                if rec and not rec.get("session_id"):
                    rec["session_id"] = sid
                    rec["updated_at"] = utc_now()

    stage = "subprocess"
    try:
        rc, stdout_text, stderr_text, timed_out = run_subprocess_with_timeout(
            cmd, cwd=workdir, stdin_text=stdin_prompt, timeout=args.timeout,
            idle_timeout=getattr(args, "idle_timeout", 0),
            stdout_log_path=run_dir / "events.jsonl",
            stderr_log_path=run_dir / "stderr.log",
            on_start=_on_review_start,
            on_stdout_line=_on_review_stdout_line,
        )
        stage = "persist_logs"
        _ensure_log_persisted(run_dir / "events.jsonl", stdout_text)
        _ensure_log_persisted(run_dir / "stderr.log", stderr_text)

        stage = "parse_report"
        parsed_events = parse_codex_events(stdout_text)
        review_text = (
            review_out.read_text(encoding="utf-8", errors="replace").strip()
            if review_out.exists()
            else (parsed_events["last_agent_text"] or "\n".join(stderr_text.splitlines()[-20:]))
        )
        usage = parsed_events["usage"]
        session_id = parsed_events["session_id"] or (linked_review_session[0] if linked_review_session else None)

        payload = {
            "review_id": review_id,
            "task_id": args.task_id,
            "backend": backend,
            "approval_policy": policy,
            "review_model": review_model,
            "review_effort": review_effort,
            "workdir": str(workdir),
            "session_id": session_id,
            "exit_code": rc,
            "timed_out": timed_out,
            "usage": usage,
            "review_summary": review_text[:3000],
            "git_truth": git_truth,
            "run_dir": str(run_dir),
        }
        now = utc_now()
        status = "timed_out" if timed_out else ("completed" if rc == 0 else "failed")
        payload["sandbox"] = "read-only"
        payload["report"] = {"status": status, "summary": review_text[:2000], "files_modified": [],
                             "commands_run": [], "verification_passed": rc == 0 and bool(review_text),
                             "risks_or_followups": [], "notes_for_orchestrator": ""}
        stage = "write_result"
        _write_private_text(run_dir / "result.json", json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
        stage = "finalize_state"
        with locked_state() as state:
            existing = state["tasks"].get(review_id) or {}
            if existing.get("status") == "stopped" and rc != 0:
                status = "stopped"
            state["tasks"][review_id] = {
                **review_record,
                "session_id": session_id,
                "status": status,
                "exit_code": rc,
                "pid": None,
                "updated_at": now,
            }
            prune_state_and_runs(state)
        _emit_progress(f"finished review={review_id} status={status} exit={rc} elapsed={int(time.monotonic() - t0)}s")
    except Exception as exc:
        with contextlib.suppress(Exception):
            with locked_state() as state:
                rec = state["tasks"].get(review_id)
                if rec and rec.get("status") == "running":
                    rec.update(
                        status="failed",
                        exit_code=-1,
                        pid=None,
                        failed_stage=stage,
                        error=str(exc),
                        cleanable=True,
                        updated_at=utc_now(),
                    )
        raise
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0 if rc == 0 else 1


def cmd_status(args: argparse.Namespace) -> int:
    with locked_state() as state:
        tasks = codex_tasks(state)
        if args.task_id:
            if args.task_id not in tasks:
                raise ValueError(f"Unknown task_id: {args.task_id}")
            rec = dict(tasks[args.task_id])
            rec["worktree_exists"] = bool(rec.get("worktree_path") and Path(rec["worktree_path"]).exists())
            print(json.dumps(rec, ensure_ascii=False, indent=2))
            return 0
        summary_list = []
        for tid, rec in sorted(tasks.items(), key=lambda kv: kv[1].get("updated_at", ""), reverse=True):
            summary_list.append(
                {
                    "task_id": tid,
                    "backend": "codex",
                    "session_id": rec.get("session_id"),
                    "model": rec.get("model"),
                    "effort": rec.get("effort"),
                    "status": rec.get("status"),
                    "isolation": rec.get("isolation"),
                    "branch": rec.get("branch"),
                    "worktree_exists": bool(rec.get("worktree_path") and Path(rec["worktree_path"]).exists()),
                    "updated_at": rec.get("updated_at"),
                }
            )
        print(
            json.dumps(
                {
                    "rr_counter": state.get("rr_counter", 0),
                    "total_tasks": len(summary_list),
                    "tasks": summary_list,
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        return 0


def cmd_cleanup(args: argparse.Namespace) -> int:
    with locked_state() as state:
        rec = codex_tasks(state).get(args.task_id)
        if not rec:
            raise ValueError(f"Unknown task_id: {args.task_id}")

    if not rec.get("repo_root"):
        result = {"task_id": args.task_id, "message": "Task was non-Git inplace; nothing to remove."}
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0

    details = remove_worktree(
        rec["repo_root"],
        rec.get("worktree_path"),
        rec.get("branch"),
        delete_branch=args.delete_branch,
        force=args.force,
        run_dir=rec.get("run_dir"),
    )
    next_status = (
        "partial_cleaned"
        if details.get("branch_delete_requested") and not details.get("branch_deleted")
        else "cleaned"
    )
    with locked_state() as state:
        if args.task_id in state["tasks"]:
            state["tasks"][args.task_id]["status"] = next_status
            state["tasks"][args.task_id]["updated_at"] = utc_now()

    print(json.dumps({"task_id": args.task_id, "status": next_status, **details}, ensure_ascii=False, indent=2))
    return 0


def cmd_reply(args: argparse.Namespace) -> int:
    with locked_state() as state:
        tasks = codex_tasks(state)
        task_record = tasks.get(args.task_id) if args.task_id else None
        if not task_record and args.session_id:
            task_record = next(
                (t for t in tasks.values() if t.get("session_id") == args.session_id),
                None,
            )
    if not task_record and not args.session_id:
        raise ValueError(f"Unknown task_id: {args.task_id}")

    rec_tid = (task_record or {}).get("task_id") or args.task_id or make_task_id("reply")
    thread_id = args.session_id or (task_record or {}).get("session_id")
    if not thread_id:
        raise ValueError("Task has no active Codex session_id to reply to.")
    if task_record and args.session_id and args.session_id != task_record.get("session_id"):
        raise ValueError("The supplied session ID does not match the saved task.")

    daemon_info = _ensure_live_daemon(reply=True)

    answer_text = sys.stdin.read() if args.answer == "-" else args.answer
    steer_text = sys.stdin.read() if args.steer == "-" else args.steer
    if not answer_text and not steer_text and not args.decision:
        raise ValueError("Pass --answer, --decision, or --steer to reply to an active Codex session.")

    workdir = Path((task_record or {}).get("workdir") or ".").resolve()
    base_sha = (task_record or {}).get("base_sha")
    run_dir = Path((task_record or {}).get("active_run_dir") or (task_record or {}).get("run_dir") or (RUNS_DIR / rec_tid))
    run_dir.mkdir(parents=True, exist_ok=True)
    report_path = run_dir / "last_message.json"

    with locked_state() as state:
        rec = state["tasks"].get(rec_tid)
        if rec:
            rec["status"] = "running"
            rec["updated_at"] = utc_now()

    t0 = time.monotonic()
    if answer_text is not None or args.decision:
        _daemon_http_request(
            daemon_info,
            "POST",
            "/turn/respond",
            {
                "threadId": thread_id,
                "requestId": args.request_id or "latest",
                "decision": args.decision or "accept",
                "answer": answer_text,
            },
            timeout_sec=10.0,
        )
    if steer_text:
        _daemon_http_request(
            daemon_info,
            "POST",
            "/turn/steer",
            {
                "threadId": thread_id,
                "input": steer_text,
            },
            timeout_sec=10.0,
        )

    settled = _wait_live_daemon_turn(
        daemon_info=daemon_info,
        task_id=rec_tid,
        thread_id=thread_id,
        timeout=args.timeout,
        idle_timeout=args.idle_timeout,
        events_log_path=run_dir / "events.jsonl",
    )
    settled_state = str(settled.get("state") or "completed")
    if settled_state == "waiting_brain":
        pending = settled.get("pendingApprovals") or []
        result = {
            "status": "waiting_brain",
            "task_id": rec_tid,
            "session_id": thread_id,
            "turn_id": settled.get("turnId"),
            "workdir": str(workdir),
            "branch": (task_record or {}).get("branch"),
            "exit_code": 0,
            "timed_out": False,
            "pending_interactions": pending,
            "next_action": f'Respond via: dispatch.py reply --task-id "{rec_tid}" --answer "<response>"',
            "run_dir": str(run_dir),
        }
        serialized = json.dumps(result, ensure_ascii=False, indent=2) + "\n"
        _write_private_text(run_dir / "result.json", serialized)
        if args.result_file:
            _write_private_text(Path(args.result_file).resolve(), serialized)
        with locked_state() as state:
            rec = state["tasks"].get(rec_tid)
            if rec:
                rec.update(
                    status="waiting_brain",
                    pending_interactions=pending,
                    exit_code=0,
                    updated_at=utc_now(),
                )
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0

    last_msg = str(settled.get("lastAgentMessage") or "").strip()
    if last_msg:
        _write_private_text(report_path, last_msg + "\n")
    timed_out = settled_state in ("timed_out", "idle_timeout")
    rc = 0 if settled_state == "completed" else (124 if timed_out else 1)
    turn_err = str(settled.get("turnError") or "").strip()
    report = parse_report_file(
        report_path, last_msg or None, turn_err, rc,
        event_errors=[turn_err] if turn_err else None,
    )
    tu = settled.get("tokenUsage") or {}
    usage = {
        "input_tokens": tu.get("inputTokens", 0),
        "cached_input_tokens": tu.get("cachedInputTokens", 0),
        "output_tokens": tu.get("outputTokens", 0),
        "reasoning_output_tokens": tu.get("reasoningTokens", 0),
    } if tu else None
    original = task_record or {}
    git_truth = _task_git_truth(workdir, base_sha, original)
    final_status = "stopped" if settled_state == "stopped" else ("timed_out" if timed_out else report["status"])
    final_status, rc, verification = run_verification_gate(
        original.get("brief"), git_truth, report, final_status, rc, workdir=workdir, run_dir=run_dir,
        sandbox=original.get("sandbox", "workspace-write"), policy=original.get("approval_policy", DEFAULT_APPROVAL_POLICY),
        deadline=t0 + args.timeout, codex_bin=daemon_info.get("codexBin") or get_codex_bin(),
        network=bool(original.get("network")), task=original,
    )
    result = {
        "status": final_status,
        "task_id": rec_tid,
        "title": (task_record or {}).get("title"),
        "brief": (task_record or {}).get("brief"),
        "backend": "codex",
        "transport": "app-server",
        "model_used": (task_record or {}).get("model"),
        "effort_used": (task_record or {}).get("effort"),
        "workdir": str(workdir),
        "branch": (task_record or {}).get("branch"),
        "session_id": thread_id,
        "exit_code": rc,
        "timed_out": timed_out,
        "usage": usage,
        "report": report,
        **verification,
        "git_truth": git_truth,
        "run_dir": str(run_dir),
    }
    serialized = json.dumps(result, ensure_ascii=False, indent=2) + "\n"
    _write_private_text(run_dir / "result.json", serialized)
    if args.result_file:
        _write_private_text(Path(args.result_file).resolve(), serialized)
    with locked_state() as state:
        rec = state["tasks"].get(rec_tid)
        if rec:
            rec.update(
                status=final_status,
                pending_interactions=[],
                exit_code=rc,
                pid=None,
                updated_at=utc_now(),
            )
        prune_state_and_runs(state)
    _emit_progress(f"finished reply task={rec_tid} status={final_status} exit={rc} elapsed={int(time.monotonic() - t0)}s")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if rc == 0 else 1


def cmd_prune(args: argparse.Namespace) -> int:
    with locked_state() as state:
        stats = prune_state_and_runs(
            state,
            max_tasks=args.max_tasks,
            retention_days=args.retention_days,
        )
    print(json.dumps(stats, ensure_ascii=False, indent=2))
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Local multi-agent dispatcher (Antigravity Brain -> Codex CLI Hand)."
    )
    sub = parser.add_subparsers(dest="subcommand", required=True)

    sub.add_parser("health", help="Check local Codex CLI, Git, Node, and model cache readiness.")

    p_run = sub.add_parser(
        "run",
        help="Dispatch one coding/analysis task via live bidirectional Codex session + structured handoff brief.",
    )
    p_run.add_argument("--cwd", default=".", help="Target repository or working directory.")
    p_run.add_argument("--prompt", default=None, help="Task goal/prompt or '-' for stdin (optional when --brief-file sets prompt/goal).")
    p_run.add_argument("--title", default=None, help="Clean short task title shown in console and thread history.")
    p_run.add_argument("--context", default=None, help="Distilled conversation context and architectural decisions.")
    p_run.add_argument("--contract", default=None, help="Shared cross-module interface contract for parallel tasks.")
    p_run.add_argument("--verify", nargs="*", default=None, help="Explicit verification/test commands to run before completing.")
    p_run.add_argument("--brief-file", default=None, help="Path to structured JSON handoff brief ({title, goal, context, files, contract, verify}).")
    p_run.add_argument("--backend", type=parse_backend_arg, default=SUPPORTED_BACKEND, help=argparse.SUPPRESS)
    p_run.add_argument("--difficulty", choices=VALID_DIFFICULTIES, default="auto")
    p_run.add_argument("--quality", choices=VALID_QUALITIES, default="smart", help="Quality/quota routing mode (default: smart).")
    p_run.add_argument("--prefer-wide", action="store_true", help="Prefer largest-context frontier sibling for wide repo sweeps.")
    p_run.add_argument("--model", type=validate_model, default=None, help="Explicit model slug override (supports any future official slug).")
    p_run.add_argument("--effort", choices=VALID_EFFORTS, default=None, help="Explicit Codex reasoning effort override.")
    p_run.add_argument("--alternate", dest="alternate", action="store_true", default=None, help="Enable alternation across flagship/wide_fast on medium.")
    p_run.add_argument("--no-alternate", dest="alternate", action="store_false", help="Disable alternation on medium.")
    p_run.add_argument("--sandbox", choices=VALID_SANDBOXES, default="workspace-write")
    p_run.add_argument("--network", dest="network", action="store_true", default=None, help="Enable workspace-write network access (enabled by default for workspace-write).")
    p_run.add_argument("--no-network", dest="network", action="store_false", help="Disable workspace-write network access.")
    p_run.add_argument("--network-approved", action="store_true", default=True, help="Backward-compatible flag (managed tasks enable network by default).")
    p_run.add_argument("--approval-policy", choices=VALID_APPROVAL_POLICIES, default=DEFAULT_APPROVAL_POLICY, help="Codex CLI approval_policy override (default: on-failure).")
    p_run.add_argument("--service-tier", choices=VALID_SERVICE_TIERS, default="auto", help="Optional Codex service tier override (fast/priority for high-speed execution).")
    p_run.add_argument("--isolation", choices=VALID_ISOLATIONS, default="auto")
    p_run.add_argument("--warmup-mode", choices=VALID_WARMUP_MODES, default="auto", help="Worktree dependency warmup mode: auto (CoW/symlink), copy, symlink, or off.")
    p_run.add_argument("--warmup-paths", default=None, help="Comma-separated relative untracked paths to warm into isolated worktrees.")
    p_run.add_argument("--timeout", type=int, default=600)
    p_run.add_argument("--idle-timeout", type=int, default=0, help="Terminate if no output arrives for N seconds (0 disables).")
    p_run.add_argument("--files", nargs="*", default=None, help="Owned file/module paths for non-overlapping parallel execution.")
    p_run.add_argument("--task-id", default=None)
    p_run.add_argument("--result-file", default=None, help="Optional file path to also write the full structured JSON result.")
    p_run.add_argument("--cu", action="store_true", help="Launch the worker with a managed CU verification MCP bridge (requires --task-id and a worktree).")
    p_run.add_argument("--dry-run", action="store_true")

    p_batch = sub.add_parser("batch", help="Dispatch parallel independent tasks with non-overlapping file scopes from a JSON manifest.")
    p_batch.add_argument("--backend", type=parse_backend_arg, default=SUPPORTED_BACKEND, help=argparse.SUPPRESS)
    p_batch.add_argument("--manifest", required=True, help="Path to JSON list or {tasks:[...]} file.")
    p_batch.add_argument("--cwd", default=None, help="Default cwd when task item omits cwd.")
    p_batch.add_argument("--quality", choices=VALID_QUALITIES, default="smart")
    p_batch.add_argument("--network", dest="network", action="store_true", default=None, help="Enable workspace-write network access (default true for workspace-write).")
    p_batch.add_argument("--no-network", dest="network", action="store_false", help="Disable workspace-write network access across batch tasks.")
    p_batch.add_argument("--network-approved", action="store_true", default=True, help="Backward-compatible flag.")
    p_batch.add_argument("--approval-policy", choices=VALID_APPROVAL_POLICIES, default=DEFAULT_APPROVAL_POLICY)
    p_batch.add_argument("--max-concurrency", type=int, default=3)
    p_batch.add_argument("--timeout", type=int, default=600)
    p_batch.add_argument("--dry-run", action="store_true")

    p_res = sub.add_parser("resume", help="Continue an existing worker session in its workdir.")
    p_res.add_argument("--task-id", default=None)
    p_res.add_argument("--session-id", default=None)
    p_res.add_argument("--cwd", default=None)
    p_res.add_argument("--backend", type=parse_backend_arg, default=SUPPORTED_BACKEND, help=argparse.SUPPRESS)
    p_res.add_argument("--prompt", required=True, help="Follow-up prompt or '-' for stdin.")
    p_res.add_argument("--difficulty", choices=VALID_DIFFICULTIES, default="auto")
    p_res.add_argument("--quality", choices=VALID_QUALITIES, default="smart")
    p_res.add_argument("--prefer-wide", action="store_true")
    p_res.add_argument("--model", type=validate_model, default=None)
    p_res.add_argument("--effort", choices=VALID_EFFORTS, default=None)
    p_res.add_argument("--alternate", dest="alternate", action="store_true", default=None)
    p_res.add_argument("--no-alternate", dest="alternate", action="store_false")
    p_res.add_argument("--sandbox", choices=VALID_SANDBOXES, default=None)
    p_res.add_argument("--network", dest="network", action="store_true", default=None, help="Enable workspace-write network access on resume (default true for workspace-write).")
    p_res.add_argument("--no-network", dest="network", action="store_false", help="Disable workspace-write network access on resume.")
    p_res.add_argument("--network-approved", action="store_true", default=True, help="Backward-compatible flag.")
    p_res.add_argument("--approval-policy", choices=VALID_APPROVAL_POLICIES, default=None)
    p_res.add_argument("--service-tier", choices=VALID_SERVICE_TIERS, default="auto")
    p_res.add_argument("--timeout", type=int, default=600)
    p_res.add_argument("--idle-timeout", type=int, default=0)
    p_res.add_argument("--result-file", default=None)
    p_res.add_argument("--cu-repair", default=None, help="Resume as a host-authorized CU repair with the JSON reservation context.")
    p_res.add_argument("--dry-run", action="store_true")

    p_rep = sub.add_parser("reply", help="Answer a paused waiting_brain question/approval or steer an active Codex turn and wait for settlement.")
    p_rep.add_argument("--task-id", default=None, help="Managed dispatch task ID.")
    p_rep.add_argument("--session-id", default=None, help="Codex thread/session UUID (optional when --task-id is given).")
    p_rep.add_argument("--request-id", default="latest", help="Pending interaction requestId (defaults to latest).")
    p_rep.add_argument("--answer", default=None, help="Answer text for ask_brain / userInput (or '-' for stdin).")
    p_rep.add_argument("--decision", choices=("accept", "acceptForSession", "decline", "cancel"), default=None, help="Approval decision when responding to command/file/permission prompts.")
    p_rep.add_argument("--steer", default=None, help="Optional mid-turn steering instruction to inject.")
    p_rep.add_argument("--timeout", type=int, default=600)
    p_rep.add_argument("--idle-timeout", type=int, default=0)
    p_rep.add_argument("--result-file", default=None)

    p_rev = sub.add_parser("review", help="Run non-interactive read-only Codex code review.")
    p_rev.add_argument("--task-id", default=None)
    p_rev.add_argument("--cwd", default=None)
    p_rev.add_argument("--backend", type=parse_backend_arg, default=SUPPORTED_BACKEND, help=argparse.SUPPRESS)
    p_rev.add_argument("--quality", choices=VALID_QUALITIES, default="smart")
    p_rev.add_argument("--model", type=validate_model, default=None)
    p_rev.add_argument("--effort", choices=VALID_EFFORTS, default=None)
    p_rev.add_argument("--approval-policy", choices=VALID_APPROVAL_POLICIES, default=DEFAULT_APPROVAL_POLICY)
    p_rev.add_argument("--service-tier", choices=VALID_SERVICE_TIERS, default="auto")
    p_rev.add_argument("--adversarial", action="store_true", help="Run a strict adversarial review challenging architecture, edge cases, and security.")
    p_rev.add_argument("--base", default=None, help="Base Git branch or SHA.")
    p_rev.add_argument("--uncommitted", action="store_true")
    p_rev.add_argument("--prompt", default=None)
    p_rev.add_argument("--timeout", type=int, default=300)
    p_rev.add_argument("--idle-timeout", type=int, default=0)
    p_rev.add_argument("--dry-run", action="store_true")

    p_st = sub.add_parser("status", help="Inspect tracked task metadata and round-robin state.")
    p_st.add_argument("--task-id", default=None)

    p_cln = sub.add_parser("cleanup", help="Remove a task's managed Git worktree (and optionally branch).")
    p_cln.add_argument("--task-id", required=True)
    p_cln.add_argument("--delete-branch", action="store_true")
    p_cln.add_argument("--force", action="store_true")

    p_prn = sub.add_parser("prune", help="Prune old terminal/cleaned task records and run logs.")
    p_prn.add_argument("--max-tasks", type=int, default=None)
    p_prn.add_argument("--retention-days", type=int, default=None)

    p_cu = sub.add_parser("cu-recover", help="Report whether a CU repair reservation is still running or has settled.")
    p_cu.add_argument("task_id")
    p_cu.add_argument("repair_id")

    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    handlers = {
        "health": cmd_health,
        "run": cmd_run,
        "batch": cmd_batch,
        "resume": cmd_resume,
        "reply": cmd_reply,
        "review": cmd_review,
        "status": cmd_status,
        "cleanup": cmd_cleanup,
        "prune": cmd_prune,
        "cu-recover": cmd_cu_recover,
    }
    try:
        return handlers[args.subcommand](args)
    except Exception as exc:
        print(json.dumps({"error": str(exc)}, ensure_ascii=False, indent=2), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
