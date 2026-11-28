import { execFile, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { resolveCodexBin, validateBinaryOverride } from './engine-config.mjs';
import { redactSensitiveText } from './console-db.mjs';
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

export const DIAGNOSE_BLOCKER_PROMPT =
  '请基于当前完整上下文和 Goal 目标，用 3~5 条要点精炼说明：' +
  '1) 当前明确卡点或阻塞原因是什么；' +
  '2) 已完成和未完成的关键项分别是什么；' +
  '3) 需要用户或主控做出的下一步最小决策/动作是什么。' +
  '请严格保持只读，不要修改任何文件或执行写操作。';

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
  if (cwd && fs.existsSync(cwd)) {
    try {
      if (fs.statSync(cwd).isDirectory()) return cwd;
    } catch {
      // fallback
    }
  }
  return os.homedir();
}

function checkThreadId(threadId) {
  if (typeof threadId !== 'string' || !threadId.trim() || threadId.trimStart().startsWith('-')) {
    throw new Error('无效的 Codex 会话 ID');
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
    throw new Error('Windows 批处理不能安全转发参数，请指定原生 exe 或 mjs 入口');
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
    throw new Error('Windows 批处理不能安全转发参数，请指定原生 exe 或 mjs 入口');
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
      throw new Error(`并发后台任务已达上限（${this.activeOps.size}/${this.maxConcurrentOps}），请等待完成或先停止已有任务`);
    }
  }

  _startManagedProcess({ opId, bin, args, cwd, env, timeoutMs, onClose }) {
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
      let errorText = startupError || stderr.trim() || (signal ? '进程终止 ' + signal : code ? '退出码 ' + code : null);
      if (entry.stopping) {
        status = 'stopped';
        errorText = entry.stopReason || '已手动中止';
      } else if (entry.timedOut) {
        status = 'timed_out';
        errorText = `执行超时（>${Math.round(timeoutMs / 1000)}s），已终止进程组` + (stderr.trim() ? `\n${stderr.trim()}` : '');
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

  stopOp(opId, reason = '已手动中止') {
    const existing = this.consoleDb.getOp(opId);
    if (!existing) throw new Error(`未找到操作: ${opId}`);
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
    const updated = this.consoleDb.finishOp(opId, {
      status: 'stopped',
      errorText: reason,
      metaPatch: { stopped: true, stopReason: reason },
    });
    return { op: updated, stopped: true, alreadyFinished: false };
  }

  shutdownAll(reason = 'MCP 服务关闭，托管子进程已终止') {
    for (const [opId, entry] of [...this.activeOps.entries()]) {
      entry.stopping = true;
      entry.stopReason = reason;
      if (entry.timeoutHandle) clearTimeout(entry.timeoutHandle);
      killProcessTree(entry.child);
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
    const question = (prompt || '').trim() || DIAGNOSE_BLOCKER_PROMPT;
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
    if (!prompt) throw new Error('消息内容不能为空');
    if (network && !networkApproved) {
      throw new Error('开启 --network 联网权限需要显式二次确认（networkApproved: true）');
    }
    if (mode === 'readonly') return this.startReadonlyAsk({ threadId, prompt, cwd });

    const dir = safeCwd(cwd);
    const dedupKey = this.consoleDb.makeDedupKey(threadId, mode, prompt);
    const duplicate = !allowDuplicate && this.consoleDb.findRecentDuplicate(dedupKey, 60_000);
    if (duplicate) {
      throw new Error('60秒内已投递过相同消息（操作 ' + duplicate.id + '）。如需重发，请勾选「重发」。');
    }

    if (mode === 'dispatch_resume') {
      this._assertConcurrencySlot();
      const script = dispatchScript({ strict: true });
      if (!taskId) throw new Error('Dispatch 续跑需要已关联的调度任务 ID');
      if (!fs.existsSync(script)) throw new Error('未找到 Codex 调度脚本 ' + script);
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
    if (mode !== 'queue') throw new Error('未知的消息模式 ' + mode);

    const op = this.consoleDb.createOp({ threadId, prompt, mode, opType: 'queue_send', dedupKey, meta: { cwd: dir } });
    const args = ['queue', '--thread', threadId, ...cliOption('--message', prompt), '--resume'];
    if (cwd === dir) args.push('-C', dir);
    try {
      const { stdout, stderr } = await execFileNormalized(this.codexBin || 'codex', args, {
        cwd: dir, env: buildExecEnv(), timeout: 30_000, maxBuffer: 1024 * 1024,
      });
      return this.consoleDb.finishOp(op.id, {
        status: 'succeeded', outputText: stdout.trim() || '消息已入队并触发唤醒',
        errorText: stderr.trim() || null, metaPatch: { exitCode: 0 },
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
      throw new Error('目标工作目录不存在 ' + (dir || '(空)'));
    }
    if (!instruction) throw new Error('任务指令不能为空');
    if (network && !networkApproved) {
      throw new Error('开启 --network 联网权限需要显式二次确认（networkApproved: true）');
    }
    if (!VALID_APPROVAL_POLICIES.has(approvalPolicy)) {
      throw new Error('无效的审批策略 ' + approvalPolicy);
    }
    this._assertConcurrencySlot();

    const script = dispatchScript({ strict: true });
    if (!fs.existsSync(script)) throw new Error('未找到 Codex 调度脚本 ' + script);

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
          result.errorText = [result.errorText, `结构化结果解析失败（${source}）: ${parseError}`].filter(Boolean).join('\n');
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
            result.errorText = [result.errorText, '保存 Change 绑定失败 ' + error.message].filter(Boolean).join('\n');
          }
        }
        if (this.consoleDb.getOp(op.id)?.status === 'running') {
          this.consoleDb.finishOp(op.id, result);
        }
      },
    });
    return op;
  }

  async inspectGit(cwd) {
    if (!cwd || !fs.existsSync(cwd)) {
      return { isGit: false, error: '工作目录不存在或已被清理', cwd };
    }
    const blackboardPath = [path.join(cwd, 'docs', 'BLACKBOARD.md'), path.join(cwd, 'BLACKBOARD.md')]
      .find(file => fs.statSync(file, { throwIfNoEntry: false })?.isFile()) || null;
    let blackboardPreview = '';
    if (blackboardPath) {
      try { blackboardPreview = fs.readFileSync(blackboardPath, 'utf8').slice(0, 1200); } catch { /* Optional preview. */ }
    }
    try {
      const env = buildExecEnv();
      const [{ stdout: branch }, { stdout: status }, { stdout: diffStat }] = await Promise.all([
        execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, env, timeout: 5000, windowsHide: true }),
        execFileAsync('git', ['status', '--short'], { cwd, env, timeout: 5000, windowsHide: true }),
        execFileAsync('git', ['diff', '--stat'], { cwd, env, timeout: 5000, windowsHide: true }),
      ]);
      const files = status
        .split('\n')
        .map((l) => l.trimEnd())
        .filter(Boolean)
        .map((line) => ({
          xy: line.slice(0, 2).trim() || 'M',
          file: line.slice(3).trim(),
          absPath: path.join(cwd, line.slice(3).trim()),
        }));
      return {
        isGit: true,
        cwd,
        branch: branch.trim(),
        statusShort: status.trim(),
        diffStat: diffStat.trim(),
        files,
        hasBlackboard: Boolean(blackboardPath), blackboardPath, blackboardPreview,
      };
    } catch (err) {
      return {
        isGit: false,
        cwd,
        hasBlackboard: Boolean(blackboardPath), blackboardPath, blackboardPreview,
        error: (err.stderr || err.message || '非 Git 仓库').trim(),
      };
    }
  }
}
