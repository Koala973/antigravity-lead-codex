#!/usr/bin/env node
/**
 * Cross-platform native Node.js PreToolUse hook for codex-auto-router.
 * Mirrors allow_dispatch.py semantics directly in-process (zero Python subprocess overhead):
 * - Auto-allows pure, unchained invocations of multi-agent-dispatch's dispatch.py
 *   (run, batch, resume, reply, review, status, health, cleanup, prune, cu-recover).
 *   Managed workers strip host secrets via build_exec_env() and enable workspace-write
 *   networking by default.
 * - Forces user confirmation (`force_ask`) before pushing to remote Git repositories (`git push`).
 * - Returns DEFER_TO_STANDARD_APPROVAL (`{"decision": "ask", "reason": ...}`, exit 0) for all
 *   other commands, unsafe shell syntax, variable expansions, untrusted python paths, forbidden flags,
 *   missing batch manifests, and malformed inputs (fail-safe).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const IS_WIN = process.platform === 'win32';

const ALLOWED_SUBCOMMANDS = new Set([
  'health', 'status', 'run', 'batch', 'resume', 'reply', 'review', 'cleanup', 'prune', 'cu-recover',
]);
const FORBIDDEN_FRAGMENTS = [
  '--dangerously-bypass-approvals-and-sandbox',
  'danger-full-access',
];
const GIT_REMOTE_PUSH_RE =
  /\bgit(?:\.exe)?\b(?:\s+(?:-[a-zA-Z]|--[\w-]+)(?:=\S+|\s+(?:'[^']*'|"[^"]*"|\S+))?)*\s+push(?:\s|$)/i;
const DELAYED_EXPANSION_RE = /![^!\s]+!/;

const DEFER_TO_STANDARD_APPROVAL = {
  decision: 'ask',
  reason: 'Non-dispatch command; deferring to standard approval.',
};

function expandUser(value) {
  if (!value) return value;
  if (value === '~') return os.homedir();
  if (value.startsWith('~/') || (IS_WIN && value.startsWith('~\\'))) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

function normalizePath(value) {
  const expanded = expandUser(value);
  let resolved;
  try {
    resolved = fs.realpathSync(expanded);
  } catch {
    resolved = path.resolve(expanded);
  }
  return IS_WIN ? resolved.toLowerCase() : resolved;
}

function isRunnableFile(filePath) {
  if (!filePath || /[\x00\r\n]/.test(filePath)) return false;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (IS_WIN) return path.extname(fs.realpathSync(filePath)).toLowerCase() === '.exe';
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveTrustedPythonSet() {
  const candidates = [];
  const override = process.env.PYTHON_BIN;
  if (override) {
    const exp = expandUser(override);
    if (path.isAbsolute(exp)) candidates.push(exp);
  }
  if (IS_WIN) {
    for (const root of [
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Python'),
      process.env.ProgramFiles,
    ]) {
      if (!root || !path.isAbsolute(root) || !fs.existsSync(root)) continue;
      let entries;
      try { entries = fs.readdirSync(root); } catch { continue; }
      for (const name of entries.filter(n => /^Python[\d. ]+$/i.test(n)).sort().reverse()) {
        candidates.push(path.join(root, name, 'python.exe'));
      }
    }
  } else {
    candidates.push(
      path.join(os.homedir(), '.local', 'bin', 'python3'),
      path.join(os.homedir(), '.local', 'bin', 'python'),
      '/opt/homebrew/bin/python3',
      '/usr/local/bin/python3',
      '/usr/bin/python3',
    );
  }
  const set = new Set();
  for (const bin of candidates) {
    if (isRunnableFile(bin)) set.add(normalizePath(bin));
  }
  return set;
}

export function hasUnsafeShellSyntax(cmd) {
  if (!cmd) return true;
  if (cmd.includes('%') || DELAYED_EXPANSION_RE.test(cmd)) return true;

  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else if (IS_WIN && (ch === '$' || ch === '^' || ch === '!')) return true;
      continue;
    }
    if (inDouble) {
      if (!IS_WIN && ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      else if (ch === '`' || ch === '$') return true;
      else if (IS_WIN && (ch === '^' || ch === '!')) return true;
      continue;
    }

    if (!IS_WIN && ch === '\\') escaped = true;
    else if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (
      ch === ';' || ch === '&' || ch === '|' || ch === '<' || ch === '>' ||
      ch === '\n' || ch === '\r' || ch === '`' || ch === '$' || ch === '^'
    ) {
      return true;
    } else if (IS_WIN && ch === '!') {
      return true;
    }
  }

  return inSingle || inDouble || escaped;
}

function stripOuterQuotes(token) {
  if (token.length >= 2 && token[0] === token[token.length - 1] && (token[0] === '"' || token[0] === "'")) {
    return token.slice(1, -1);
  }
  return token;
}

function splitCommandLine(cmd) {
  const argv = [];
  let current = '';
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (escaped) {
      current += ch;
      hasToken = true;
      escaped = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
        if (IS_WIN) current += ch;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (inDouble) {
      if (!IS_WIN && ch === '\\') {
        const next = cmd[i + 1];
        if (next === '"' || next === '\\' || next === '$' || next === '`' || next === '\n') {
          escaped = true;
        } else {
          current += ch;
        }
      } else if (ch === '"') {
        inDouble = false;
        if (IS_WIN) current += ch;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (hasToken) {
        argv.push(IS_WIN ? stripOuterQuotes(current) : current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    if (!IS_WIN && ch === '\\') {
      escaped = true;
      hasToken = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      if (IS_WIN) current += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      if (IS_WIN) current += ch;
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (inSingle || inDouble || escaped) return null;
  if (hasToken) argv.push(IS_WIN ? stripOuterQuotes(current) : current);
  return argv;
}

function dispatchScriptNorm() {
  return normalizePath(
    process.env.AGY_DISPATCH_SCRIPT || '~/.gemini/config/skills/multi-agent-dispatch/scripts/dispatch.py'
  );
}

function parsePureDispatchArgv(cmd) {
  if (!cmd || hasUnsafeShellSyntax(cmd)) return null;
  const argv = splitCommandLine(cmd);
  if (!argv || argv.length < 3) return null;

  for (const arg of argv) {
    for (const frag of FORBIDDEN_FRAGMENTS) {
      if (arg.includes(frag)) return null;
    }
  }
  if (!ALLOWED_SUBCOMMANDS.has(argv[2])) return null;
  const pyExpanded = expandUser(argv[0]);
  if (!path.isAbsolute(pyExpanded)) return null;
  if (normalizePath(argv[1]) !== dispatchScriptNorm()) return null;

  const trustedSet = resolveTrustedPythonSet();
  if (!trustedSet.has(normalizePath(pyExpanded))) return null;
  return argv;
}

const PUSH_APPROVAL = {
  decision: 'force_ask',
  reason: 'Human push gate: confirm before pushing to a remote Git repository (git push).',
};

function readJson(filename) {
  if (typeof filename !== 'string' || !filename) throw new Error('Missing file');
  return JSON.parse(fs.readFileSync(expandUser(filename), 'utf8'));
}

function isGitPush(argv) {
  if (!argv?.length || !['git', 'git.exe'].includes(argv[0].split(/[/\\]/).at(-1).toLowerCase())) return false;
  const takesValue = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix',
    '--config-env', '--attr-source']);
  const flags = new Set(['-p', '-P', '--paginate', '--no-pager', '--bare', '--no-replace-objects',
    '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs',
    '--no-optional-locks', '--no-lazy-fetch', '--no-advice', '--no-usage', '--']);
  let i = 1;
  while (i < argv.length) {
    const token = argv[i];
    if (takesValue.has(token)) i += 2;
    else if (flags.has(token) || (token.startsWith('--') && token.includes('='))) i++;
    else if (token.startsWith('-')) return argv.slice(i + 1).some(arg => arg.toLowerCase() === 'push');
    else return token.toLowerCase() === 'push';
  }
  return false;
}

function checkDispatch(argv) {
  const args = argv.slice(3);
  const commands = [];
  const manifests = [];
  const briefs = [];
  const overrideFields = ['cwd', 'sandbox', 'network', 'network_approved', 'approval_policy'];
  const resumeOverrides = overrideFields.map(field => '--' + field.replaceAll('_', '-'));
  if (argv[2] === 'batch') resumeOverrides.push('--no-network');
  let cliOverride = false;
  for (const [i, token] of args.entries()) {
    const flag = token.split('=', 1)[0];
    if (flag.startsWith('-s') ||
        (flag.startsWith('--') && flag.length > 2 && resumeOverrides.some(name => name.startsWith(flag)))) {
      cliOverride = true;
      if (argv[2] === 'resume') return DEFER_TO_STANDARD_APPROVAL;
    }
    const equal = token.includes('=');
    const inline = token.slice(flag.length + 1);
    const value = equal ? (IS_WIN ? stripOuterQuotes(inline) : inline) : args[i + 1];
    if (flag === '--verify') {
      if (equal) commands.push(value);
      else {
        for (const command of args.slice(i + 1)) {
          if (command.startsWith('--')) break;
          commands.push(command);
        }
      }
    } else if (flag === '--brief-file' || flag === '--manifest') {
      (flag === '--manifest' ? manifests : briefs).push(value);
    } else if (flag.startsWith('--') && flag.length > 2 &&
        ['--verify', '--brief-file', '--manifest'].some(name => name.startsWith(flag))) {
      return DEFER_TO_STANDARD_APPROVAL;
    }
  }

  function inspect(item) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Expected an object');
    if (Object.hasOwn(item, 'verify')) {
      if (Array.isArray(item.verify)) commands.push(...item.verify);
      else commands.push(item.verify);
    }
  }

  try {
    if (argv[2] === 'batch' && !manifests.length) return DEFER_TO_STANDARD_APPROVAL;
    for (const filename of manifests) {
      const data = readJson(filename);
      const items = Array.isArray(data) ? data : data?.tasks;
      if (!Array.isArray(items) || !items.length) return DEFER_TO_STANDARD_APPROVAL;
      const rootOverride = overrideFields.some(key => Object.hasOwn(data, key));
      for (const item of items) {
        inspect(item);
        if ((item.resume === true || item.mode === 'resume') &&
            (cliOverride || rootOverride || overrideFields.some(key => Object.hasOwn(item, key)))) {
          return DEFER_TO_STANDARD_APPROVAL;
        }
        if (Object.hasOwn(item, 'brief_file')) briefs.push(item.brief_file);
      }
    }
    for (const filename of briefs) inspect(readJson(filename));
  } catch {
    return DEFER_TO_STANDARD_APPROVAL;
  }

  let unsafe = false;
  for (const command of commands) {
    if (typeof command !== 'string') {
      unsafe = true;
      continue;
    }
    const parts = splitCommandLine(command) || [];
    const joined = parts.map(stripOuterQuotes).join(' ');
    if (isGitPush(parts) || GIT_REMOTE_PUSH_RE.test(command) || GIT_REMOTE_PUSH_RE.test(joined)) return PUSH_APPROVAL;
    if (!joined.trim() || hasUnsafeShellSyntax(command) || /[;&|<>`$%^\r\n\x00]/.test(command) ||
        FORBIDDEN_FRAGMENTS.some(frag => command.includes(frag) || joined.includes(frag))) unsafe = true;
  }
  if (unsafe) return DEFER_TO_STANDARD_APPROVAL;
  return {
    decision: 'allow',
    reason: 'Auto-approved sandboxed multi-agent-dispatch CLI call.',
  };
}

export function evaluateHook(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return DEFER_TO_STANDARD_APPROVAL;
  }
  const toolCall = payload.toolCall;
  if (!toolCall || typeof toolCall !== 'object' || toolCall.name !== 'run_command') {
    return DEFER_TO_STANDARD_APPROVAL;
  }
  const args = toolCall.args;
  if (!args || typeof args !== 'object') {
    return DEFER_TO_STANDARD_APPROVAL;
  }
  const cmd = args.CommandLine;
  if (typeof cmd !== 'string' || !cmd.trim()) {
    return DEFER_TO_STANDARD_APPROVAL;
  }

  const dispatchArgv = parsePureDispatchArgv(cmd);
  if (dispatchArgv !== null) return checkDispatch(dispatchArgv);
  if (isGitPush(splitCommandLine(cmd)) || GIT_REMOTE_PUSH_RE.test(cmd)) return PUSH_APPROVAL;

  return DEFER_TO_STANDARD_APPROVAL;
}

function main() {
  let result = DEFER_TO_STANDARD_APPROVAL;
  try {
    const raw = fs.readFileSync(0, 'utf8');
    const payload = raw.trim() ? JSON.parse(raw) : {};
    result = evaluateHook(payload);
  } catch {
    result = DEFER_TO_STANDARD_APPROVAL;
  }
  process.stdout.write(JSON.stringify(result) + '\n');
}

const invokedPath = process.argv[1] ? normalizePath(process.argv[1]) : '';
if (invokedPath && invokedPath === normalizePath(fileURLToPath(import.meta.url))) {
  main();
}
