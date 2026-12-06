import { execFile, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { resolveCodexBin, validateBinaryOverride } from './engine-config.mjs';
import { redactSensitiveText } from './console-db.mjs';
import { pathHasSymlink, realPath, sameResolvedPath, stripExtendedPathPrefix } from './path-utils.mjs';
import { safeGitArgs } from './git-args.mjs';
import { consoleError, DIAGNOSE_BLOCKER_PROMPT, RESCUE_PROMPT, msg } from '../shared/server-messages.mjs';
export { DIAGNOSE_BLOCKER_PROMPT, ADVERSARIAL_REVIEW_PROMPT, RESCUE_PROMPT, RESCUE_PLAN_PROMPT } from '../shared/server-messages.mjs';
export { resolveCodexBin, resolveNodeBin } from './engine-config.mjs';

const execFileAsync = promisify(execFile);
const IS_WIN = process.platform === 'win32';
const dispatchRelativePath = '../../../skills/multi-agent-dispatch/scripts/dispatch.py';

const EXEC_ENV_WHITELIST = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'COLORTERM',
  'TMPDIR',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'XDG_DATA_HOME',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'TZ',
  'CODEX_HOME',
  'CODEX_SQLITE_HOME',
  // Windows essentials
  'SYSTEMROOT',
  'COMSPEC',
  'WINDIR',
  'OS',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'COMMONPROGRAMFILES',
  'TEMP',
  'TMP',
  'PATHEXT',
  'USERNAME',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'PYTHONIOENCODING',
  'PYTHONUTF8',
]);

const DISPATCH_INTERNAL_ENV_KEYS = new Set([
  'AGY_DISPATCH_STATE_DIR',
  'AGY_MODELS_CACHE_FILE',
  'CODEX_BIN',
]);

function hasControlChars(value) {
  return /[\x00\r\n]/.test(String(value || ''));
}

function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  return p.startsWith('~/') || p.startsWith('~\\')
    ? path.join(os.homedir(), p.slice(2))
    : p;
}

function validateDispatchScriptOverride(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed || hasControlChars(trimmed)) {
    throw new Error('Invalid AGY_DISPATCH_SCRIPT override: contains control characters');
  }
  const resolved = path.resolve(expandHome(trimmed));
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`Invalid AGY_DISPATCH_SCRIPT override: file not found (${resolved})`);
  }
  if (!stat.isFile()) {
    throw new Error(`Invalid AGY_DISPATCH_SCRIPT override: not a regular file (${resolved})`);
  }
  if (!resolved.toLowerCase().endsWith('.py')) {
    throw new Error('Invalid AGY_DISPATCH_SCRIPT override: expected a .py script');
  }
  return fs.realpathSync(resolved);
}

function dispatchScript({ strict = false } = {}) {
  if (process.env.AGY_DISPATCH_SCRIPT) {
    if (strict) return validateDispatchScriptOverride(process.env.AGY_DISPATCH_SCRIPT);
    try {
      return validateDispatchScriptOverride(process.env.AGY_DISPATCH_SCRIPT);
    } catch {
      return path.resolve(expandHome(process.env.AGY_DISPATCH_SCRIPT));
    }
  }
  const sibling = fileURLToPath(new URL(dispatchRelativePath, import.meta.url));
  if (fs.existsSync(sibling)) return sibling;
  return path.join(os.homedir(), '.gemini', 'config', 'skills', 'multi-agent-dispatch', 'scripts', 'dispatch.py');
}

function dispatchStateDir() {
  const raw = process.env.AGY_DISPATCH_STATE_DIR || '~/.local/state/multi-agent-dispatch';
  return path.resolve(expandHome(raw));
}

export function updateDispatchTaskStatus({ dispatchFile, taskId, status, onlyFrom = null, clearPid = false, pythonBin = null }) {
  if (!dispatchFile || !taskId || !status || !fs.existsSync(dispatchFile)) return false;
  let current;
  try {
    current = JSON.parse(fs.readFileSync(dispatchFile, 'utf8'));
  } catch {
    return false;
  }
  const existing = current?.tasks?.[taskId];
  if (!existing || typeof existing !== 'object') return false;
  if (onlyFrom && existing.status !== onlyFrom) return false;
  const nowIso = new Date().toISOString();
  const stateDir = path.dirname(dispatchFile);
  const lockFile = path.join(stateDir, 'state.lock');
  const py = pythonBin || resolvePythonBin();
  if (py) {
    const pyScript = [
      'import json, os, pathlib, sys, time',
      'sf, lf = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])',
      'tid, nxt, only, now, clr = sys.argv[3], sys.argv[4], sys.argv[5], sys.argv[6], sys.argv[7] == "1"',
      'lf.parent.mkdir(parents=True, exist_ok=True)',
      'with open(lf, "a+", encoding="utf-8") as lfh:',
      '  if os.name == "nt":',
      '    import msvcrt',
      '    lfh.seek(0, os.SEEK_END)',
      '    if lfh.tell() == 0: lfh.write("0"); lfh.flush()',
      '    dl = time.monotonic() + 3.0',
      '    while True:',
      '      try: lfh.seek(0); msvcrt.locking(lfh.fileno(), msvcrt.LK_NBLCK, 1); break',
      '      except OSError:',
      '        if time.monotonic() >= dl: raise',
      '        time.sleep(0.02)',
      '  else:',
      '    import fcntl; fcntl.flock(lfh.fileno(), fcntl.LOCK_EX)',
      '  try:',
      '    data = json.loads(sf.read_text(encoding="utf-8")) if sf.exists() else {}',
      '    t = (data.get("tasks") or {}).get(tid)',
      '    if not isinstance(t, dict) or (only and t.get("status") != only): raise SystemExit(2)',
      '    t["status"] = nxt; t["updated_at"] = now',
      '    if clr: t["pid"] = None',
      '    tmp = sf.with_suffix(".tmp." + str(os.getpid()))',
      '    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\\n", encoding="utf-8")',
      '    tmp.replace(sf)',
      '  finally:',
      '    if os.name == "nt": lfh.seek(0); msvcrt.locking(lfh.fileno(), msvcrt.LK_UNLCK, 1)',
      '    else: fcntl.flock(lfh.fileno(), fcntl.LOCK_UN)',
    ].join('\n');
    const res = spawnSync(py, ['-c', pyScript, dispatchFile, lockFile, taskId, status, onlyFrom || '', nowIso, clearPid ? '1' : '0'], {
      stdio: 'ignore', timeout: 4000, windowsHide: true,
    });
    if (res.status === 0) return true;
    if (res.status === 2) return false;
  }
  try {
    const latest = JSON.parse(fs.readFileSync(dispatchFile, 'utf8'));
    const task = latest?.tasks?.[taskId];
    if (!task || typeof task !== 'object' || (onlyFrom && task.status !== onlyFrom)) return false;
    task.status = status;
    if (clearPid) task.pid = null;
    task.updated_at = nowIso;
    const tmp = `${dispatchFile}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(latest, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, dispatchFile);
    return true;
  } catch {
    return false;
  }
}


function isWorkingPython(bin) {
  if (!bin || hasControlChars(bin)) return false;
  try {
    const res = spawnSync(bin, ['-c', 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)'], {
      stdio: 'ignore',
      timeout: 3000,
      windowsHide: true,
    });
    return !res.error && res.status === 0;
  } catch {
    return false;
  }
}

export function resolvePythonBin() {
  if (process.env.PYTHON_BIN) {
    const validated = validateBinaryOverride(process.env.PYTHON_BIN, 'PYTHON_BIN');
    if (validated) return validated;
  }
  const candidates = IS_WIN
    ? ['python', 'python3']
    : [
        path.join(os.homedir(), '.local', 'bin', 'python3'),
        '/opt/homebrew/bin/python3',
        '/usr/local/bin/python3',
        '/usr/bin/python3',
        'python3',
        'python',
      ];
  for (const c of candidates) {
    if (isWorkingPython(c)) return c;
  }
  return IS_WIN ? 'python' : 'python3';
}

export function buildExecEnv({ includeDispatchVars = false, extraEnv = null } = {}) {
  const allow = new Set(EXEC_ENV_WHITELIST);
  if (includeDispatchVars) {
    for (const k of DISPATCH_INTERNAL_ENV_KEYS) allow.add(k);
  }
  const extraAllow = (process.env.AGY_ALLOWED_ENV_VARS || '').split(',').map(s => s.trim()).filter(Boolean);
  for (const k of extraAllow) allow.add(IS_WIN ? k.toUpperCase() : k);

  const env = {};
  let existingPathKey = 'PATH';
  let existingPathVal = '';
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    const norm = IS_WIN ? k.toUpperCase() : k;
    if (norm === 'PATH') {
      existingPathKey = k;
      existingPathVal = v;
      continue;
    }
    if (allow.has(norm) || allow.has(k)) {
      env[k] = v;
    }
  }

  const extraPaths = IS_WIN
    ? [
        process.env.APPDATA ? path.join(process.env.APPDATA, 'npm') : '',
        process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Volta', 'bin') : '',
        process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'nodejs') : '',
        process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'Git', 'cmd') : '',
      ].filter(Boolean)
    : [
        path.join(os.homedir(), '.local', 'bin'),
        path.join(os.homedir(), '.npm-global', 'bin'),
        path.join(os.homedir(), '.volta', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin',
      ];
  const curPath = existingPathVal.split(path.delimiter).filter(Boolean);
  env[existingPathKey] = [...new Set([...curPath, ...extraPaths])].join(path.delimiter);
  if (IS_WIN) {
    env.PYTHONUTF8 ||= '1';
    env.PYTHONIOENCODING ||= 'utf-8';
  }
  if (extraEnv) Object.assign(env, extraEnv);
  return env;
}

function safeCwd(cwd) {
  const clean = stripExtendedPathPrefix(cwd);
  if (clean && fs.existsSync(clean)) {
    try {
      if (fs.statSync(clean).isDirectory()) return clean;
    } catch {
      // fallback
    }
  }
  return os.homedir();
}

function checkThreadId(threadId) {
  if (typeof threadId !== 'string' || !threadId.trim() || threadId.trimStart().startsWith('-')) {
    throw consoleError('invalid_thread_id', 'Invalid Codex session ID');
  }
}

function cliOption(name, value) {
  return value.startsWith('-') ? [name + '=' + value] : [name, value];
}

function privateTempDir() {
  const dir = path.join(os.tmpdir(), `codex-console-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!IS_WIN) {
    try { fs.chmodSync(dir, 0o700); } catch { /* ignore */ }
  }
  return dir;
}

function killProcessTree(child) {
  if (!Number.isInteger(child?.pid) || child.pid <= 0) return null;
  if (IS_WIN) {
    if (child.exitCode !== null) return null;
    try {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        timeout: 5000,
        windowsHide: true,
      });
    } catch {
      // fallback below
    }
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    return null;
  }

  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    if (child.exitCode === null) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }
  return null;
}

function spawnNormalized(bin, args, opts) {
  if (IS_WIN && /\.(cmd|bat)$/i.test(bin)) {
    throw consoleError('unsafe_windows_batch', 'Windows batch files cannot forward arguments safely. Use a native exe or .mjs entrypoint.');
  }
  if (IS_WIN && /\.mjs$/i.test(bin)) {
    return spawn(process.execPath, [bin, ...args], { ...opts, windowsHide: true });
  }
  return spawn(bin, args, {
    ...opts,
    windowsHide: true,
  });
}

function execFileNormalized(bin, args, opts) {
  if (IS_WIN && /\.(cmd|bat)$/i.test(bin)) {
    throw consoleError('unsafe_windows_batch', 'Windows batch files cannot forward arguments safely. Use a native exe or .mjs entrypoint.');
  }
  if (IS_WIN && /\.mjs$/i.test(bin)) {
    return execFileAsync(process.execPath, [bin, ...args], { ...opts, windowsHide: true });
  }
  return execFileAsync(bin, args, { ...opts, windowsHide: true });
}

function envTimeout(envName, fallbackMs) {
  const n = Number(process.env[envName]);
  return Number.isFinite(n) && n > 0 ? n : fallbackMs;
}

export function redactWorkspaceText(text) {
  if (/-----BEGIN [^-]*PRIVATE KEY-----/i.test(text)) return '[REDACTED]';
  return redactSensitiveText(text)
    .split('\n').map(line => /(?:password|passwd|secret|credential|token|api[_-]?key|private[_-]?key|authorization|cookie)["'\s]*[:=]|\w+:\/\/[^/\s]+:[^/\s]+@/i.test(line)
      ? '[REDACTED]' : line).join('\n');
}

// Verify the opened inode as well as the path before reading any workspace bytes.
export function openWorkspaceFile(root, relative) {
  let canonicalRoot;
  try {
    if (pathHasSymlink(root)) return null;
    canonicalRoot = realPath(root);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const file = path.resolve(canonicalRoot, relative);
  const rel = path.relative(canonicalRoot, file);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null;
  let fd;
  try {
    // The root is canonical, so any remaining symlink component changes this lexical comparison.
    if (!sameResolvedPath(file, realPath(file))) return null;
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
    fd = fs.openSync(file, flags);
    const stat = fs.fstatSync(fd, { bigint: true });
    const current = fs.lstatSync(file, { bigint: true });
    if (stat.isFile() && stat.nlink === 1n && stat.ino === current.ino && stat.dev === current.dev &&
        sameResolvedPath(file, realPath(file))) {
      const handle = { fd, stat };
      fd = undefined;
      return handle;
    }
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return null;
}

const VALID_APPROVAL_POLICIES = new Set(['on-request', 'on-failure', 'never']);
const VALID_EFFORTS = new Set(['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const VALID_SERVICE_TIERS = new Set(['auto', 'standard', 'fast', 'priority', 'flex']);
const VALID_WARMUP_MODES = new Set(['auto', 'copy', 'symlink', 'off']);

function normalizeModelArg(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return '';
  if (hasControlChars(value) || value.startsWith('-') || value.length > 160) {
    throw consoleError('invalid_model', 'Invalid model identifier.');
  }
  return value;
}

function normalizeEffortArg(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!value || value === 'auto') return '';
  return VALID_EFFORTS.has(value) ? value : '';
}

function normalizeServiceTier(raw, fastMode = false) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value && value !== 'auto' && VALID_SERVICE_TIERS.has(value)) {
    if (value === 'standard') return { cli: '', dispatch: 'standard' };
    if (value === 'fast') return { cli: 'priority', dispatch: 'fast' };
    return { cli: value, dispatch: value };
  }
  if (fastMode) {
    return { cli: 'priority', dispatch: 'fast' };
  }
  return { cli: '', dispatch: '' };
}

function normalizeWarmupModeArg(raw, fallback = 'auto') {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value && VALID_WARMUP_MODES.has(value)) return value;
  const fb = typeof fallback === 'string' ? fallback.trim().toLowerCase() : 'auto';
  return VALID_WARMUP_MODES.has(fb) ? fb : 'auto';
}

function normalizeWarmupPathsArg(raw) {
  if (!raw) return '';
  const list = Array.isArray(raw) ? raw : String(raw).split(',');
  return list
    .map(item => String(item || '').trim())
    .filter(item => item && !hasControlChars(item))
    .join(',');
}

function parsePorcelainBranch(header) {
  const rest = header.slice(3).trim();
  if (!rest || rest.startsWith('HEAD (')) return 'HEAD';
  const unborn = /^(?:No commits yet|Initial commit) on (.+)$/.exec(rest);
  if (unborn) return unborn[1].trim();
  const trackIdx = rest.indexOf('...');
  return (trackIdx >= 0 ? rest.slice(0, trackIdx) : rest).trim() || 'HEAD';
}

export class CodexRunner {
  constructor(consoleDb) {
    this.consoleDb = consoleDb;
    this.pythonBin = resolvePythonBin();
    this.activeOps = new Map();
    this.maxConcurrentOps = Math.max(1, Number(process.env.CODEX_CONSOLE_MAX_CONCURRENT_OPS) || 4);
  }

  _resolveExecDefaults({ model = '', effort = '', serviceTier = '', warmupMode = '', idleTimeoutSec = null } = {}) {
    const prefs = this.consoleDb?.getUiPrefs?.() || {};
    const effModel = normalizeModelArg(model) || normalizeModelArg(prefs.defaultModel);
    const explicitEffort = typeof effort === 'string' ? effort.trim().toLowerCase() : '';
    const effEffort = explicitEffort === 'auto'
      ? ''
      : (normalizeEffortArg(explicitEffort) || normalizeEffortArg(prefs.defaultEffort));
    const tier = normalizeServiceTier(serviceTier, Boolean(prefs.fastMode));
    const explicitWarmup = typeof warmupMode === 'string' ? warmupMode.trim().toLowerCase() : '';
    const effWarmupMode = normalizeWarmupModeArg(explicitWarmup, prefs.warmupMode || 'auto');
    const warmupExplicit = Boolean(explicitWarmup && VALID_WARMUP_MODES.has(explicitWarmup));
    const effIdleTimeoutSec = Number.isInteger(idleTimeoutSec) && idleTimeoutSec >= 0
      ? idleTimeoutSec
      : (Number.isInteger(prefs.idleTimeoutSec) && prefs.idleTimeoutSec >= 0 ? prefs.idleTimeoutSec : 0);
    return {
      model: effModel,
      effort: effEffort,
      serviceTierCli: tier.cli,
      serviceTierDispatch: tier.dispatch,
      warmupMode: effWarmupMode,
      warmupExplicit,
      idleTimeoutSec: effIdleTimeoutSec,
    };
  }

  get codexBin() {
    return resolveCodexBin();
  }

  getRuntimeInfo() {
    const script = dispatchScript();
    return {
      cwd: process.cwd(),
      codexBin: this.codexBin,
      dispatchAvailable: fs.existsSync(script),
      dispatchScript: script,
      activeOpsCount: this.activeOps.size,
      maxConcurrentOps: this.maxConcurrentOps,
    };
  }

  _assertConcurrencySlot() {
    if (this.activeOps.size >= this.maxConcurrentOps) {
      throw consoleError('concurrency_limit', 'Background operation limit reached ({0}/{1}). Wait for completion or stop an existing operation.', this.activeOps.size, this.maxConcurrentOps);
    }
  }

  _startManagedProcess({ opId, bin, args, cwd, env, timeoutMs, idleTimeoutMs = 0, onClose, threadId = null, taskId = null, syncDispatchState = false }) {
    let child;
    try {
      child = spawnNormalized(bin, args, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: !IS_WIN,
      });
    } catch (error) {
      onClose({ status: 'failed', errorText: redactSensitiveText(error.message), metaPatch: { exitCode: null } });
      return;
    }

    const entry = {
      child,
      pgid: child.pid,
      timeoutHandle: null,
      idleHandle: null,
      killTimer: null,
      stopping: false,
      stopReason: null,
      timedOut: false,
      idleTimedOut: false,
      settled: false,
      threadId,
      taskId,
      syncDispatchState,
    };
    this.activeOps.set(opId, entry);

    const resetIdleTimer = () => {
      if (idleTimeoutMs <= 0 || entry.settled) return;
      if (entry.idleHandle) clearTimeout(entry.idleHandle);
      entry.idleHandle = setTimeout(() => {
        if (entry.settled) return;
        entry.idleTimedOut = true;
        entry.timedOut = true;
        entry.killTimer = killProcessTree(child);
      }, idleTimeoutMs);
      entry.idleHandle.unref?.();
    };

    if (timeoutMs > 0) {
      entry.timeoutHandle = setTimeout(() => {
        if (entry.settled) return;
        entry.timedOut = true;
        entry.killTimer = killProcessTree(child);
      }, timeoutMs);
      entry.timeoutHandle.unref?.();
    }
    resetIdleTimer();

    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let startupError = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', text => {
      resetIdleTimer();
      if (stdout.length < 250_000) {
        stdout += text.slice(0, 250_000 - stdout.length);
      } else {
        stdoutTruncated = true;
      }
    });
    child.stderr.on('data', text => {
      resetIdleTimer();
      if (stderr.length < 80_000) stderr += text.slice(0, 80_000 - stderr.length);
    });
    child.on('error', err => { startupError = err.message; });
    if (!IS_WIN) child.once('exit', () => killProcessTree(child));
    child.on('close', (code, signal) => {
      if (entry.settled) return;
      entry.settled = true;
      if (entry.timeoutHandle) clearTimeout(entry.timeoutHandle);
      if (entry.idleHandle) clearTimeout(entry.idleHandle);
      if (entry.killTimer) clearTimeout(entry.killTimer);
      this.activeOps.delete(opId);

      let status = code === 0 ? 'succeeded' : 'failed';
      let errorText = null;
      if (entry.stopping) {
        status = 'stopped';
        errorText = entry.stopReason || msg('Stopped manually');
      } else if (entry.idleTimedOut) {
        status = 'timed_out';
        errorText = msg('Execution received no output for {0}s; the process group was terminated.', Math.round(idleTimeoutMs / 1000)) + (stderr.trim() ? `\n${stderr.trim()}` : '');
      } else if (entry.timedOut) {
        status = 'timed_out';
        errorText = msg('Execution exceeded {0}s; the process group was terminated.', Math.round(timeoutMs / 1000)) + (stderr.trim() ? `\n${stderr.trim()}` : '');
      } else if (code !== 0 || startupError) {
        errorText = startupError || stderr.trim() || (signal ? msg('Process terminated by {0}', signal) : msg('Process exited with code {0}', code));
      }

      if (entry.syncDispatchState && entry.taskId && status !== 'succeeded') {
        updateDispatchTaskStatus({
          dispatchFile: path.join(dispatchStateDir(), 'state.json'),
          taskId: entry.taskId,
          status,
          onlyFrom: 'running',
          pythonBin: this.pythonBin,
        });
      }

      onClose({
        status,
        outputText: stdout.trim(),
        errorText: errorText ? redactSensitiveText(errorText) : null,
        metaPatch: {
          exitCode: code,
          signal: signal || null,
          timedOut: entry.timedOut,
          idleTimedOut: entry.idleTimedOut,
          stopped: entry.stopping,
          stdoutTruncated,
        },
      });
    });
  }

  stopOp(opId, reason = msg('Stopped manually')) {
    const existing = this.consoleDb.getOp(opId);
    if (!existing) throw consoleError('operation_not_found', 'Operation not found: {0}', opId);
    const entry = this.activeOps.get(opId);
    if (!entry) {
      if (existing.status === 'running') {
        const updated = this.consoleDb.finishOp(opId, {
          status: 'stopped',
          errorText: reason,
          metaPatch: { stopped: true, stopReason: reason },
        });
        return { op: updated, stopped: true, alreadyFinished: false };
      }
      return { op: existing, stopped: false, alreadyFinished: true };
    }

    entry.stopping = true;
    entry.stopReason = reason;
    if (entry.timeoutHandle) clearTimeout(entry.timeoutHandle);
    if (entry.idleHandle) clearTimeout(entry.idleHandle);
    entry.killTimer = killProcessTree(entry.child);
    if (entry.syncDispatchState && entry.taskId) {
      updateDispatchTaskStatus({
        dispatchFile: path.join(dispatchStateDir(), 'state.json'),
        taskId: entry.taskId,
        status: 'stopped',
        onlyFrom: 'running',
        pythonBin: this.pythonBin,
      });
    }
    const updated = this.consoleDb.finishOp(opId, {
      status: 'stopped',
      errorText: reason,
      metaPatch: { stopped: true, stopReason: reason },
    });
    return { op: updated, stopped: true, alreadyFinished: false };
  }

  stopManagedTask({ threadId, taskId, reason = msg('Stopped manually') }) {
    const opIds = [];
    for (const [opId, entry] of this.activeOps) {
      if ((threadId && entry.threadId === threadId) || (taskId && entry.taskId === taskId)) {
        opIds.push(opId);
      }
    }
    if (!opIds.length) return { stopped: false, alreadyFinished: true, ops: [] };
    const results = opIds.map(opId => this.stopOp(opId, reason));
    return {
      stopped: results.some(result => result.stopped),
      alreadyFinished: results.every(result => result.alreadyFinished),
      ops: results.map(result => result.op),
    };
  }

  shutdownAll(reason = msg('MCP server is closing; managed child processes were terminated.')) {
    for (const [opId, entry] of [...this.activeOps.entries()]) {
      entry.stopping = true;
      entry.stopReason = reason;
      if (entry.timeoutHandle) clearTimeout(entry.timeoutHandle);
      if (entry.idleHandle) clearTimeout(entry.idleHandle);
      killProcessTree(entry.child);
      if (entry.syncDispatchState && entry.taskId) {
        updateDispatchTaskStatus({
          dispatchFile: path.join(dispatchStateDir(), 'state.json'),
          taskId: entry.taskId,
          status: 'interrupted',
          onlyFrom: 'running',
          pythonBin: this.pythonBin,
        });
      }
      this.activeOps.delete(opId);
      try {
        this.consoleDb.finishOp(opId, {
          status: 'interrupted',
          errorText: reason,
          metaPatch: { interruptedReason: 'server_shutdown' },
        });
      } catch {
        // DB may already be closing
      }
    }
  }

  startReadonlyAsk({
    threadId,
    prompt,
    cwd,
    opType = 'readonly_ask',
    model = '',
    effort = '',
    serviceTier = '',
    idleTimeoutSec = null,
  }) {
    const question = (prompt || '').trim() || msg(DIAGNOSE_BLOCKER_PROMPT);
    return this.startCodexExec({
      threadId,
      prompt: question,
      cwd,
      opType,
      mode: 'fork_readonly',
      model,
      effort,
      serviceTier,
      idleTimeoutSec,
    });
  }

  startCodexExec({
    threadId,
    prompt,
    cwd,
    opType,
    mode,
    dedupKey,
    model = '',
    effort = '',
    serviceTier = '',
    idleTimeoutSec = null,
  }) {
    checkThreadId(threadId);
    this._assertConcurrencySlot();
    const eff = this._resolveExecDefaults({ model, effort, serviceTier, idleTimeoutSec });
    const dir = safeCwd(cwd);
    const op = this.consoleDb.createOp({
      threadId,
      prompt,
      opType,
      mode,
      dedupKey,
      meta: {
        cwd: dir,
        model: eff.model || null,
        effort: eff.effort || null,
        serviceTier: eff.serviceTierCli || null,
        idleTimeoutSec: eff.idleTimeoutSec,
      },
    });
    const output = path.join(privateTempDir(), 'codex-console-' + op.id + '.txt');
    const readonly = mode === 'fork_readonly';
    const args = ['exec', ...(readonly
      ? ['fork', '--ephemeral', '-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"']
      : ['resume', '-c', 'sandbox_mode="workspace-write"', '-c', 'approval_policy="never"']),
      '-c', 'sandbox_workspace_write.network_access=false'];
    if (eff.model) args.push('-m', eff.model);
    if (eff.effort) args.push('-c', `model_reasoning_effort="${eff.effort}"`);
    if (eff.serviceTierCli) args.push('-c', `service_tier="${eff.serviceTierCli}"`);
    args.push('--skip-git-repo-check', '-o', output, '--', threadId, prompt);
    const timeoutMs = readonly
      ? envTimeout('CODEX_CONSOLE_READONLY_TIMEOUT_MS', 180_000)
      : envTimeout('CODEX_CONSOLE_EXEC_TIMEOUT_MS', 600_000);
    this._startManagedProcess({
      opId: op.id,
      threadId,
      bin: this.codexBin || 'codex',
      args,
      cwd: dir,
      env: buildExecEnv(),
      timeoutMs,
      idleTimeoutMs: eff.idleTimeoutSec > 0 ? eff.idleTimeoutSec * 1000 : 0,
      onClose: result => {
        try {
          if (fs.existsSync(output)) {
            if (!IS_WIN) { try { fs.chmodSync(output, 0o600); } catch { /* ignore */ } }
            result.outputText = fs.readFileSync(output, 'utf8').trim() || result.outputText;
          }
        } catch { /* stdout also works when the CLI did not write a final message. */ }
        try { fs.unlinkSync(output); } catch { /* No readable final-message file. */ }
        if (this.consoleDb.getOp(op.id)?.status === 'running') {
          this.consoleDb.finishOp(op.id, result);
        }
      },
    });
    return op;
  }

  async waitForOp(opId, waitMs = 0) {
    const capMs = Math.min(25_000, Math.max(0, Number(waitMs) || 0));
    if (!capMs) return this.consoleDb.getOp(opId);
    const deadline = Date.now() + capMs;
    while (Date.now() < deadline) {
      const current = this.consoleDb.getOp(opId);
      if (!current || current.status !== 'running') return current;
      await new Promise(resolve => setTimeout(resolve, 120));
    }
    return this.consoleDb.getOp(opId);
  }

  async sendMessage({
    threadId,
    message,
    mode = 'queue',
    cwd = null,
    allowDuplicate = false,
    taskId = null,
    network = true,
    networkApproved = true,
    model = '',
    effort = '',
    serviceTier = '',
    idleTimeoutSec = null,
  }) {
    void networkApproved;
    checkThreadId(threadId);
    const prompt = (message || '').trim();
    if (!prompt) throw consoleError('message_empty', 'Message cannot be empty.');
    if (mode === 'readonly') {
      return this.startReadonlyAsk({ threadId, prompt, cwd, model, effort, serviceTier, idleTimeoutSec });
    }

    const dir = safeCwd(cwd);
    const dedupKey = this.consoleDb.makeDedupKey(threadId, mode, prompt);
    const duplicate = !allowDuplicate && this.consoleDb.findRecentDuplicate(dedupKey, 60_000);
    if (duplicate) {
      throw consoleError('duplicate_message', 'This message was sent in the last 60 seconds (operation {0}). Select Resend to send it again.', duplicate.id);
    }

    if (mode === 'dispatch_resume') {
      this._assertConcurrencySlot();
      const script = dispatchScript({ strict: true });
      if (!taskId) throw consoleError('task_unlinked', 'A linked dispatch task ID is required to resume.');
      if (!fs.existsSync(script)) throw consoleError('dispatch_missing', 'Codex dispatch script not found.');
      const eff = this._resolveExecDefaults({ model, effort, serviceTier, idleTimeoutSec });
      const op = this.consoleDb.createOp({
        threadId,
        prompt,
        mode,
        opType: 'dispatch_resume',
        dedupKey,
        meta: {
          cwd: dir,
          taskId,
          network: Boolean(network),
          model: eff.model || null,
          effort: eff.effort || null,
          serviceTier: eff.serviceTierDispatch || null,
          idleTimeoutSec: eff.idleTimeoutSec,
        },
      });
      const args = [script, 'resume', '--task-id', taskId, ...cliOption('--prompt', prompt)];
      if (eff.model) args.push('--model', eff.model);
      if (eff.effort) args.push('--effort', eff.effort);
      if (eff.serviceTierDispatch) args.push('--service-tier', eff.serviceTierDispatch);
      if (eff.idleTimeoutSec > 0) args.push('--idle-timeout', String(eff.idleTimeoutSec));
      if (network === false) args.push('--no-network');
      else args.push('--network');
      this._startManagedProcess({
        opId: op.id,
        threadId, taskId, syncDispatchState: true,
        bin: this.pythonBin,
        args,
        cwd: dir,
        env: buildExecEnv({ includeDispatchVars: true }),
        timeoutMs: envTimeout('CODEX_CONSOLE_WORKER_TIMEOUT_MS', 660_000),
        onClose: result => {
          if (this.consoleDb.getOp(op.id)?.status === 'running') {
            this.consoleDb.finishOp(op.id, result);
          }
        },
      });
      return op;
    }
    if (mode === 'resume') {
      return this.startCodexExec({
        threadId,
        prompt,
        cwd,
        opType: 'exec_resume',
        mode,
        dedupKey,
        model,
        effort,
        serviceTier,
        idleTimeoutSec,
      });
    }
    if (mode !== 'queue') throw consoleError('unknown_mode', 'Unknown message mode: {0}', mode);

    const op = this.consoleDb.createOp({ threadId, prompt, mode, opType: 'queue_send', dedupKey, meta: { cwd: dir } });
    const args = ['queue', '--thread', threadId, ...cliOption('--message', prompt), '--resume'];
    if (cwd === dir) args.push('-C', dir);
    try {
      const { stdout, stderr } = await execFileNormalized(this.codexBin || 'codex', args, {
        cwd: dir, env: buildExecEnv(), timeout: 30_000, maxBuffer: 1024 * 1024,
      });
      return this.consoleDb.finishOp(op.id, {
        status: 'succeeded', outputText: stdout.trim() || msg('Message queued and wake requested.'),
        errorText: null, metaPatch: { exitCode: 0 },
      });
    } catch (err) {
      return this.consoleDb.finishOp(op.id, {
        status: 'failed', outputText: (err.stdout || '').trim(),
        errorText: redactSensitiveText((err.stderr || err.message).trim()), metaPatch: { exitCode: err.code ?? -1 },
      });
    }
  }

  _readSpawnReport({ resultFile, taskId, outputText }) {
    const candidates = [];
    if (resultFile && fs.existsSync(resultFile)) candidates.push({ source: 'result_file', path: resultFile });
    if (taskId) {
      const runResult = path.join(dispatchStateDir(), 'runs', taskId, 'result.json');
      if (fs.existsSync(runResult)) candidates.push({ source: 'run_dir_result', path: runResult });
    }
    for (const cand of candidates) {
      try {
        const parsed = JSON.parse(fs.readFileSync(cand.path, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          return { report: parsed, source: cand.source, parseError: null };
        }
      } catch (err) {
        return { report: null, source: cand.source, parseError: err.message };
      }
    }
    if (outputText) {
      try {
        const parsed = JSON.parse(outputText);
        if (parsed && typeof parsed === 'object') {
          return { report: parsed, source: 'stdout', parseError: null };
        }
      } catch (err) {
        return { report: null, source: 'stdout', parseError: err.message };
      }
    }
    return { report: null, source: 'none', parseError: 'Empty worker report output' };
  }

  spawnWorker({
    cwd,
    prompt = '',
    title = '',
    context = '',
    files = null,
    contract = '',
    verify = null,
    model = '',
    effort = '',
    serviceTier = '',
    warmupMode = '',
    warmupPaths = null,
    idleTimeoutSec = null,
    preset = '',
    taskId = '',
    difficulty = 'auto',
    quality = 'smart',
    isolation = 'worktree',
    network = true,
    networkApproved = true,
    approvalPolicy = 'on-failure',
    changeKey = '',
    goalTitle = '',
  }) {
    void networkApproved;
    const dir = (cwd || '').trim();
    const isRescue = preset === 'rescue';
    const rawPrompt = (prompt || '').trim();
    const rescuePrefix = msg(RESCUE_PROMPT);
    const instruction = isRescue
      ? (rawPrompt
          ? (rawPrompt.startsWith(rescuePrefix) || rawPrompt.startsWith(RESCUE_PROMPT) ? rawPrompt : `${rescuePrefix}\n\n${rawPrompt}`)
          : rescuePrefix)
      : rawPrompt;
    if (!dir || !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
      throw consoleError('workdir_not_found', 'Working directory does not exist: {0}', dir || '(empty)');
    }
    taskId = taskId.trim() || 'run-' + randomBytes(12).toString('hex');
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(taskId) || taskId.endsWith('.')) throw consoleError('invalid_task_id', 'Invalid managed task ID.');
    if (!instruction) throw consoleError('prompt_empty', 'Task instructions cannot be empty.');
    if (!VALID_APPROVAL_POLICIES.has(approvalPolicy)) {
      throw consoleError('invalid_policy', 'Invalid approval policy: {0}', approvalPolicy);
    }
    this._assertConcurrencySlot();

    const script = dispatchScript({ strict: true });
    if (!fs.existsSync(script)) throw consoleError('dispatch_missing', 'Codex dispatch script not found.');

    const eff = this._resolveExecDefaults({ model, effort, serviceTier, warmupMode, idleTimeoutSec });
    const effectiveEffort = eff.effort || (isRescue ? 'high' : '');
    const normalizedWarmupPaths = normalizeWarmupPathsArg(warmupPaths);
    const effNetwork = network !== false;
    const effTitle = (title || goalTitle || '').trim();

    const op = this.consoleDb.createOp({
      opType: 'spawn_worker',
      prompt: instruction,
      mode: [quality, difficulty, isolation, ...(isRescue ? ['rescue'] : []), ...(effNetwork ? ['net'] : [])].join('/'),
      meta: {
        cwd: dir,
        title: effTitle || null,
        model: eff.model || null,
        effort: effectiveEffort || null,
        serviceTier: eff.serviceTierDispatch || null,
        warmupMode: eff.warmupMode,
        idleTimeoutSec: eff.idleTimeoutSec,
        preset: isRescue ? 'rescue' : null,
        taskId: taskId || null,
        changeKey: changeKey || null,
        network: effNetwork,
        approvalPolicy,
      },
    });
    const resultFile = path.join(privateTempDir(), `spawn-result-${op.id}.json`);
    const args = [
      script, 'run', '--cwd', path.resolve(dir), '--difficulty', difficulty, '--quality', quality,
      '--isolation', isolation, '--approval-policy', approvalPolicy, '--result-file', resultFile,
      ...cliOption('--prompt', instruction),
    ];
    if (effTitle) args.push(...cliOption('--title', effTitle));
    if (context && String(context).trim()) args.push(...cliOption('--context', String(context).trim()));
    if (contract && String(contract).trim()) args.push(...cliOption('--contract', String(contract).trim()));
    if (Array.isArray(files) && files.length) args.push('--files', ...files.map(String));
    else if (typeof files === 'string' && files.trim()) args.push('--files', ...files.split(',').map(s => s.trim()).filter(Boolean));
    if (Array.isArray(verify) && verify.length) args.push('--verify', ...verify.map(String));
    else if (typeof verify === 'string' && verify.trim()) args.push(...cliOption('--verify', verify.trim()));
    if (eff.model) args.push('--model', eff.model);
    if (effectiveEffort) args.push('--effort', effectiveEffort);
    if (eff.serviceTierDispatch) args.push('--service-tier', eff.serviceTierDispatch);
    if (eff.warmupExplicit || eff.warmupMode !== 'auto') args.push('--warmup-mode', eff.warmupMode);
    if (normalizedWarmupPaths) args.push('--warmup-paths', normalizedWarmupPaths);
    if (eff.idleTimeoutSec > 0) args.push('--idle-timeout', String(eff.idleTimeoutSec));
    if (effNetwork) args.push('--network');
    else args.push('--no-network');
    if (taskId.trim()) args.push('--task-id', taskId.trim());

    this._startManagedProcess({
      opId: op.id,
      taskId,
      syncDispatchState: true,
      bin: this.pythonBin,
      args,
      cwd: dir,
      env: buildExecEnv({ includeDispatchVars: true }),
      timeoutMs: envTimeout('CODEX_CONSOLE_WORKER_TIMEOUT_MS', 660_000),
      onClose: result => {
        const { report, source, parseError } = this._readSpawnReport({
          resultFile,
          taskId: taskId.trim(),
          outputText: result.outputText,
        });
        try { fs.unlinkSync(resultFile); } catch { /* ignore */ }

        const sessionId = report?.session_id || null;
        const actualTaskId = report?.task_id || taskId.trim() || null;
        result.metaPatch = {
          ...result.metaPatch,
          sessionId,
          taskId: actualTaskId,
          branch: report?.branch || null,
          reportSource: source,
          ...(parseError && !report ? { parseError } : {}),
        };
        if (result.status === 'succeeded' && !report && parseError) {
          result.errorText = [result.errorText, msg('Failed to parse the structured result ({0}): {1}', source, parseError)].filter(Boolean).join('\n');
        }
        if (changeKey.trim()) {
          let bindingStatus = 'blocked';
          if (result.status === 'succeeded') {
            if (!report) {
              bindingStatus = 'parse_error';
            } else {
              const repStatus = report?.report?.status || report?.status;
              bindingStatus = repStatus === 'completed' ? 'completed' : repStatus === 'blocked' ? 'blocked' : 'unknown';
            }
          } else if (result.status === 'stopped') {
            bindingStatus = 'active';
          }
          try {
            this.consoleDb.upsertBinding({
              changeKey: changeKey.trim(),
              goalTitle: goalTitle.trim() || instruction.slice(0, 80),
              threadId: sessionId,
              taskId: actualTaskId,
              ownerRole: 'codex',
              status: bindingStatus,
              repoPath: dir,
              branch: report?.branch || null,
              notes: report?.report?.summary || report?.summary || (parseError ? `Parse error: ${parseError}` : ''),
            });
          } catch (error) {
            result.errorText = [result.errorText, msg('Failed to save change binding: {0}', error.message)].filter(Boolean).join('\n');
          }
        }
        if (this.consoleDb.getOp(op.id)?.status === 'running') {
          this.consoleDb.finishOp(op.id, result);
        }
      },
    });
    return op;
  }

  startReview({
    threadId,
    taskId,
    cwd,
    mode = 'standard',
    model = '',
    effort = '',
    serviceTier = '',
    idleTimeoutSec = null,
  }) {
    this._assertConcurrencySlot();
    const script = dispatchScript({ strict: true });
    if (!fs.existsSync(script)) throw consoleError('dispatch_missing', 'Codex dispatch script not found.');
    const eff = this._resolveExecDefaults({ model, effort, serviceTier, idleTimeoutSec });
    const isAdversarial = mode === 'adversarial';
    const args = [script, 'review', '--cwd', cwd, '--approval-policy', 'never'];
    if (taskId) args.push('--task-id', taskId);
    if (isAdversarial) args.push('--adversarial');
    if (eff.model) args.push('--model', eff.model);
    if (eff.effort) args.push('--effort', eff.effort);
    if (eff.serviceTierDispatch) args.push('--service-tier', eff.serviceTierDispatch);
    if (eff.idleTimeoutSec > 0) args.push('--idle-timeout', String(eff.idleTimeoutSec));
    const op = this.consoleDb.createOp({
      threadId,
      opType: 'dispatch_review',
      mode: isAdversarial ? 'read-only/adversarial' : 'read-only',
      prompt: isAdversarial ? msg('Adversarial review of workspace changes.') : msg('Review workspace changes.'),
      meta: {
        cwd,
        taskId: taskId || null,
        reviewMode: isAdversarial ? 'adversarial' : 'standard',
        model: eff.model || null,
        effort: eff.effort || null,
        serviceTier: eff.serviceTierDispatch || null,
        idleTimeoutSec: eff.idleTimeoutSec,
      },
    });
    this._startManagedProcess({
      opId: op.id, threadId, taskId, bin: this.pythonBin, args, cwd,
      env: buildExecEnv({ includeDispatchVars: true }),
      timeoutMs: envTimeout('CODEX_CONSOLE_READONLY_TIMEOUT_MS', 360_000),
      onClose: result => {
        if (this.consoleDb.getOp(op.id)?.status === 'running') this.consoleDb.finishOp(op.id, result);
      },
    });
    return op;
  }

  async codexVersion() {
    try {
      const { stdout } = await execFileNormalized(this.codexBin || 'codex', ['--version'], {
        env: buildExecEnv(), timeout: 4000, maxBuffer: 2048,
      });
      return /^(?:codex(?:-cli)?\s+)?(\d+\.\d+\.\d+)\b/i.exec(stdout.trim())?.[1] ?? null;
    } catch { return null; }
  }

  async inspectGit(rawCwd) {
    const cwd = stripExtendedPathPrefix(rawCwd);
    if (!cwd || !fs.existsSync(cwd)) {
      return { isGit: false, error: msg('Working directory is missing or was cleaned.'), cwd };
    }
    let blackboardPath = null;
    let blackboardPreview = '';
    for (const name of ['docs/BLACKBOARD.md', 'BLACKBOARD.md']) {
      let handle;
      try {
        handle = openWorkspaceFile(cwd, name);
        if (!handle) continue;
        const bytes = Buffer.alloc(8192);
        const count = fs.readSync(handle.fd, bytes, 0, bytes.length, 0);
        blackboardPreview = redactWorkspaceText(bytes.toString('utf8', 0, count)).slice(0, 1200);
        blackboardPath = path.join(cwd, name);
        break;
      } catch { /* Optional preview. */ }
      finally { if (handle) fs.closeSync(handle.fd); }
    }
    try {
      const env = buildExecEnv();
      const git = (args, globalArgs = []) => execFileAsync('git', safeGitArgs(args, ['--no-optional-locks', ...globalArgs]), { cwd, env, timeout: 2500, maxBuffer: 2 * 1024 * 1024, windowsHide: true });
      const { stdout: status } = await git(
        ['status', '--porcelain=v1', '-b', '-z', '--untracked-files=normal'],
        ['-c', 'core.quotepath=false'],
      );
      const tokens = status.split('\0');
      let branch = '';
      let startIdx = 0;
      if (tokens[0]?.startsWith('## ')) {
        branch = parsePorcelainBranch(tokens[0]);
        startIdx = 1;
      }
      const allFiles = [];
      const shortLines = [];
      let hasWorktreeDiff = false;
      for (let i = startIdx; i < tokens.length; i++) {
        const entry = tokens[i];
        if (!entry || entry.length < 4) continue;
        const rawXY = entry.slice(0, 2);
        const filePath = entry.slice(3);
        const isRename = rawXY[0] === 'R' || rawXY[0] === 'C' || rawXY[1] === 'R' || rawXY[1] === 'C';
        const origPath = isRename ? (tokens[++i] || '') : '';
        const display = origPath ? `${origPath} -> ${filePath}` : filePath;
        const xy = rawXY.trim() || 'M';
        if (rawXY !== '??' && rawXY !== '!!' && rawXY[1] !== ' ') hasWorktreeDiff = true;
        allFiles.push({ xy, file: display, absPath: path.join(cwd, filePath) });
        if (shortLines.length < 80) shortLines.push(`${rawXY} ${display}`);
      }
      const diffStat = hasWorktreeDiff ? (await git(['diff', '--stat'])).stdout.trim() : '';
      const files = allFiles.slice(0, 400);
      return {
        isGit: true,
        cwd,
        branch: branch || 'HEAD',
        statusShort: shortLines.join('\n'),
        diffStat,
        files,
        totalFiles: allFiles.length,
        hasBlackboard: Boolean(blackboardPath), blackboardPath, blackboardPreview,
      };
    } catch (err) {
      return {
        isGit: false,
        cwd,
        hasBlackboard: Boolean(blackboardPath), blackboardPath, blackboardPreview,
        error: (err.stderr || err.message || msg('Not a Git repository.')).trim(),
      };
    }
  }
}
