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
import { consoleError, DIAGNOSE_BLOCKER_PROMPT, msg } from '../shared/server-messages.mjs';
export { DIAGNOSE_BLOCKER_PROMPT } from '../shared/server-messages.mjs';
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

export class CodexRunner {
  constructor(consoleDb) {
    this.consoleDb = consoleDb;
    this.pythonBin = resolvePythonBin();
    this.activeOps = new Map();
    this.maxConcurrentOps = Math.max(1, Number(process.env.CODEX_CONSOLE_MAX_CONCURRENT_OPS) || 4);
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

  _startManagedProcess({ opId, bin, args, cwd, env, timeoutMs, onClose, threadId = null, taskId = null, syncDispatchState = false }) {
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
      killTimer: null,
      stopping: false,
      stopReason: null,
      timedOut: false,
      settled: false,
      threadId,
      taskId,
      syncDispatchState,
    };
    this.activeOps.set(opId, entry);

    if (timeoutMs > 0) {
      entry.timeoutHandle = setTimeout(() => {
        if (entry.settled) return;
        entry.timedOut = true;
        entry.killTimer = killProcessTree(child);
      }, timeoutMs);
      entry.timeoutHandle.unref?.();
    }

    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let startupError = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', text => {
      if (stdout.length < 250_000) {
        stdout += text.slice(0, 250_000 - stdout.length);
      } else {
        stdoutTruncated = true;
      }
    });
    child.stderr.on('data', text => {
      if (stderr.length < 80_000) stderr += text.slice(0, 80_000 - stderr.length);
    });
    child.on('error', err => { startupError = err.message; });
    if (!IS_WIN) child.once('exit', () => killProcessTree(child));
    child.on('close', (code, signal) => {
      if (entry.settled) return;
      entry.settled = true;
      if (entry.timeoutHandle) clearTimeout(entry.timeoutHandle);
      if (entry.killTimer) clearTimeout(entry.killTimer);
      this.activeOps.delete(opId);

      let status = code === 0 ? 'succeeded' : 'failed';
      let errorText = null;
      if (entry.stopping) {
        status = 'stopped';
        errorText = entry.stopReason || msg('Stopped manually');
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

  startReadonlyAsk({ threadId, prompt, cwd, opType = 'readonly_ask' }) {
    const question = (prompt || '').trim() || msg(DIAGNOSE_BLOCKER_PROMPT);
    return this.startCodexExec({ threadId, prompt: question, cwd, opType, mode: 'fork_readonly' });
  }

  startCodexExec({ threadId, prompt, cwd, opType, mode, dedupKey }) {
    checkThreadId(threadId);
    this._assertConcurrencySlot();
    const dir = safeCwd(cwd);
    const op = this.consoleDb.createOp({ threadId, prompt, opType, mode, dedupKey, meta: { cwd: dir } });
    const output = path.join(privateTempDir(), 'codex-console-' + op.id + '.txt');
    const readonly = mode === 'fork_readonly';
    const args = ['exec', ...(readonly
      ? ['fork', '--ephemeral', '-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"']
      : ['resume', '-c', 'sandbox_mode="workspace-write"', '-c', 'approval_policy="never"']),
      '-c', 'sandbox_workspace_write.network_access=false', '--skip-git-repo-check', '-o', output, '--', threadId, prompt];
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

  async sendMessage({
    threadId,
    message,
    mode = 'queue',
    cwd = null,
    allowDuplicate = false,
    taskId = null,
    network = false,
    networkApproved = false,
  }) {
    checkThreadId(threadId);
    const prompt = (message || '').trim();
    if (!prompt) throw consoleError('message_empty', 'Message cannot be empty.');
    if (network && !networkApproved) {
      throw consoleError('network_confirmation', 'Network access requires explicit confirmation (networkApproved: true).');
    }
    if (mode === 'readonly') return this.startReadonlyAsk({ threadId, prompt, cwd });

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
      const op = this.consoleDb.createOp({
        threadId,
        prompt,
        mode,
        opType: 'dispatch_resume',
        dedupKey,
        meta: { cwd: dir, taskId, network: Boolean(network) },
      });
      const args = [script, 'resume', '--task-id', taskId, ...cliOption('--prompt', prompt)];
      if (network) args.push('--network', '--network-approved');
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
      return this.startCodexExec({ threadId, prompt, cwd, opType: 'exec_resume', mode, dedupKey });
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
    prompt,
    model = '',
    taskId = '',
    difficulty = 'auto',
    quality = 'smart',
    isolation = 'worktree',
    network = false,
    networkApproved = false,
    approvalPolicy = 'on-failure',
    changeKey = '',
    goalTitle = '',
  }) {
    const dir = (cwd || '').trim();
    const instruction = (prompt || '').trim();
    if (!dir || !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
      throw consoleError('workdir_not_found', 'Working directory does not exist: {0}', dir || '(empty)');
    }
    taskId = taskId.trim() || 'run-' + randomBytes(12).toString('hex');
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(taskId) || taskId.endsWith('.')) throw consoleError('invalid_task_id', 'Invalid managed task ID.');
    if (!instruction) throw consoleError('prompt_empty', 'Task instructions cannot be empty.');
    if (network && !networkApproved) {
      throw consoleError('network_confirmation', 'Network access requires explicit confirmation (networkApproved: true).');
    }
    if (!VALID_APPROVAL_POLICIES.has(approvalPolicy)) {
      throw consoleError('invalid_policy', 'Invalid approval policy: {0}', approvalPolicy);
    }
    this._assertConcurrencySlot();

    const script = dispatchScript({ strict: true });
    if (!fs.existsSync(script)) throw consoleError('dispatch_missing', 'Codex dispatch script not found.');

    const op = this.consoleDb.createOp({
      opType: 'spawn_worker',
      prompt: instruction,
      mode: [quality, difficulty, isolation, ...(network ? ['net'] : [])].join('/'),
      meta: {
        cwd: dir,
        model: model || null,
        taskId: taskId || null,
        changeKey: changeKey || null,
        network: Boolean(network),
        approvalPolicy,
      },
    });
    const resultFile = path.join(privateTempDir(), `spawn-result-${op.id}.json`);
    const args = [
      script, 'run', '--cwd', path.resolve(dir), '--difficulty', difficulty, '--quality', quality,
      '--isolation', isolation, '--approval-policy', approvalPolicy, '--result-file', resultFile,
      ...cliOption('--prompt', instruction),
    ];
    if (model.trim()) args.push('--model', model.trim());
    if (network) args.push('--network', '--network-approved');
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

  startReview({ threadId, taskId, cwd }) {
    this._assertConcurrencySlot();
    const script = dispatchScript({ strict: true });
    if (!fs.existsSync(script)) throw consoleError('dispatch_missing', 'Codex dispatch script not found.');
    const args = [script, 'review', '--cwd', cwd, '--approval-policy', 'never'];
    if (taskId) args.push('--task-id', taskId);
    const op = this.consoleDb.createOp({ threadId, opType: 'dispatch_review', mode: 'read-only', prompt: msg('Review workspace changes.') });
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
      const git = (args, globalArgs = []) => execFileAsync('git', safeGitArgs(args, globalArgs), { cwd, env, timeout: 8000, maxBuffer: 2 * 1024 * 1024, windowsHide: true });
      const [{ stdout: branch }, { stdout: status }, { stdout: diffStat }] = await Promise.all([
        git(['rev-parse', '--abbrev-ref', 'HEAD']),
        git(['status', '--porcelain=v1', '-z', '--untracked-files=all'], ['-c', 'core.quotepath=false']),
        git(['diff', '--stat']),
      ]);
      const tokens = status.split('\0');
      const allFiles = [];
      const shortLines = [];
      for (let i = 0; i < tokens.length; i++) {
        const entry = tokens[i];
        if (!entry || entry.length < 4) continue;
        const rawXY = entry.slice(0, 2);
        const filePath = entry.slice(3);
        const isRename = rawXY[0] === 'R' || rawXY[0] === 'C' || rawXY[1] === 'R' || rawXY[1] === 'C';
        const origPath = isRename ? (tokens[++i] || '') : '';
        const display = origPath ? `${origPath} -> ${filePath}` : filePath;
        const xy = rawXY.trim() || 'M';
        allFiles.push({ xy, file: display, absPath: path.join(cwd, filePath) });
        if (shortLines.length < 80) shortLines.push(`${rawXY} ${display}`);
      }
      const files = allFiles.slice(0, 400);
      return {
        isGit: true,
        cwd,
        branch: branch.trim(),
        statusShort: shortLines.join('\n'),
        diffStat: diffStat.trim(),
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
