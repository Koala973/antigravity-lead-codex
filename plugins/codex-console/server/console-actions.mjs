import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { z } from 'zod';
import { buildExecEnv, openWorkspaceFile, redactWorkspaceText, resolvePythonBin, updateDispatchTaskStatus } from './runner.mjs';
import { redactSensitiveText } from './console-db.mjs';
import { VALID_EFFORTS } from './engine-config.mjs';
import { safeGitArgs } from './git-args.mjs';
import { pathHasSymlink, pathWithin, realPath, samePath, sameResolvedPath, stripExtendedPathPrefix } from './path-utils.mjs';
import { consoleError, msg } from '../shared/server-messages.mjs';

const exec = promisify(execFile);

function execNoStdin(bin, args, { env, timeout = 15_000, maxBuffer = 2 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const chunks = [];
    const errChunks = [];
    let total = 0;
    let errTotal = 0;
    let settled = false;
    const done = (err, stdout = '', stderr = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve({ stdout, stderr });
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      done(new Error(`timeout executing ${bin}`));
    }, timeout);
    timer.unref?.();
    child.stdout.on('data', chunk => {
      total += chunk.length;
      if (total <= maxBuffer) chunks.push(chunk);
    });
    child.stderr.on('data', chunk => {
      errTotal += chunk.length;
      if (errTotal <= 65536) errChunks.push(chunk);
    });
    child.on('error', err => done(err));
    child.on('close', code => {
      const out = Buffer.concat(chunks).toString('utf8');
      const errOut = Buffer.concat(errChunks).toString('utf8');
      if (code === 0) done(null, out, errOut);
      else done(new Error(`${bin} exited with code ${code}: ${errOut.slice(0, 300)}`));
    });
  });
}
const pathError = () => consoleError('unsafe_path', 'The path is outside the registered workspace or is unsafe.');
const MAX_FILE_BYTES = 128 * 1024;
const MAX_TOTAL_BYTES = 512 * 1024;
const PAGE_BYTES = 64 * 1024;
const LAZY_FILE_THRESHOLD = 20;
const MAX_MYERS_EDITS = 1500;
const sensitiveFile = /(?:^|\/)(?:\.env(?:\..*)?|\.ssh|\.aws|\.kube|\.gnupg|\.docker|\.npmrc|\.netrc|\.pypirc|\.git-credentials|auth\.json|(?:[^/]*(?:credentials?|secrets?|tokens?|passwords?|private[-_]?key)[^/]*)|id_(?:rsa|ed25519|dsa|ecdsa)[^/]*|[^/]+\.(?:pem|key|p12|pfx|jks|kdbx))(?=\/|$)/i;
const BINARY_EXT = /\.(?:png|jpe?g|gif|webp|ico|bmp|tiff?|avif|pdf|zip|gz|tar|tgz|bz2|xz|7z|rar|mp4|mov|avi|mkv|webm|mp3|wav|flac|ogg|woff2?|ttf|otf|eot|rgb|bin|exe|dll|so|dylib|sqlite3?|db|pyc|class|wasm)$/i;

async function git(cwd, args, allowed = [0], maxBuffer = 4 * 1024 * 1024) {
  const opts = { cwd, env: buildExecEnv(), timeout: 15000, maxBuffer, encoding: 'buffer', windowsHide: true };
  try {
    const result = await exec('git', safeGitArgs(args, ['--no-optional-locks', '--literal-pathspecs']), opts);
    return { bytes: result.stdout, code: 0 };
  } catch (err) {
    if (allowed.includes(err.code)) return { bytes: err.stdout, code: err.code };
    throw consoleError('git_command_failed', 'Could not inspect the registered Git workspace.');
  }
}

function gitWithStdin(cwd, args, stdinBuffer, maxBuffer = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', safeGitArgs(args, ['--no-optional-locks', '--literal-pathspecs']), {
      cwd,
      env: buildExecEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const chunks = [];
    let total = 0;
    let settled = false;
    const done = (err, bytes) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve({ bytes, code: 0 });
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      done(consoleError('git_command_failed', 'Could not inspect the registered Git workspace.'));
    }, 15_000);
    timer.unref?.();
    child.stdout.on('data', chunk => {
      total += chunk.length;
      if (total <= maxBuffer) chunks.push(chunk);
    });
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.on('error', () => done(consoleError('git_command_failed', 'Could not inspect the registered Git workspace.')));
    child.on('close', code => {
      if (code === 0) done(null, Buffer.concat(chunks));
      else done(consoleError('git_command_failed', 'Could not inspect the registered Git workspace.'));
    });
    child.stdin.end(stdinBuffer);
  });
}

function directory(raw) {
  const clean = stripExtendedPathPrefix(raw);
  if (!clean || !path.isAbsolute(clean) || !fs.statSync(clean, { throwIfNoEntry: false })?.isDirectory() || pathHasSymlink(clean)) throw pathError();
  // Authorize the physical location, not an OS-specific alias such as an 8.3 name.
  return realPath(clean);
}

function taskContext(store, threadId) {
  const matches = store._loadDispatchTasks().filter(r => r.session_id === threadId || r.task_id === threadId);
  if (matches.length > 1) throw consoleError('ambiguous_session', 'A full registered thread or task ID is required.');
  if (matches.length) {
    const record = matches[0];
    return { task: { id: record.session_id || record.task_id, cwd: record.original_cwd || record.repo_root },
      record, stateDir: path.dirname(store.dispatchFile) };
  }
  const { task } = store.resolveThread(threadId);
  if (!task || task.id !== threadId) throw consoleError('session_not_found', 'A full registered thread or task ID is required.');
  return { task, record: null };
}

function worktreeLocation(stateDir, record) {
  const id = managedId(record);
  if (!record.repo_root || !path.isAbsolute(record.repo_root)) throw pathError();
  const slug = path.basename(record.repo_root).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'repo';
  return path.join(stateDir, 'worktrees', slug, id);
}

function workspace({ task, record, stateDir }) {
  if (record?.worktree_path && !samePath(worktreeLocation(stateDir, record), record.worktree_path)) throw pathError();
  const cwd = directory(record?.worktree_path || record?.workdir || task.cwd);
  if (record && !record.worktree_path && record.repo_root && !pathWithin(directory(record.repo_root), cwd)) throw pathError();
  return cwd;
}

function managedId(record) {
  if (!/^[A-Za-z0-9][\w.-]{0,127}$/.test(record?.task_id ?? '') || record.task_id.endsWith('.')) throw pathError();
  return record.task_id;
}

// Older clients select a directory. Match it to a stored task before opening anything.
export function inspectContext(store, { threadId, cwd }) {
  if (threadId) {
    const ctx = taskContext(store, threadId);
    if (cwd && (!path.isAbsolute(cwd) || !samePath(cwd, workspace(ctx)))) throw pathError();
    return { ...ctx, cwd: workspace(ctx) };
  }
  if (!cwd || !path.isAbsolute(cwd)) throw pathError();
  for (const record of store._loadDispatchTasks()) {
    const known = record.worktree_path || record.workdir || record.original_cwd || record.repo_root;
    if (known && samePath(known, cwd)) {
      const ctx = { task: { cwd: known }, record, stateDir: path.dirname(store.dispatchFile) };
      return { ...ctx, cwd: workspace(ctx) };
    }
  }
  if (fs.existsSync(store.stateDbPath)) {
    const db = new DatabaseSync(store.stateDbPath, { readOnly: true });
    try {
      const cleanCwd = stripExtendedPathPrefix(cwd);
      const extCwd = process.platform === 'win32' && /^[A-Za-z]:\\/.test(cleanCwd) ? '\\\\?\\' + cleanCwd : cleanCwd;
      const row = db.prepare('SELECT cwd FROM threads WHERE cwd = ? OR cwd = ? OR cwd = ? LIMIT 1').get(cwd, cleanCwd, extCwd);
      if (row) return { task: row, record: null, cwd: directory(row.cwd) };
    } finally { db.close(); }
  }
  throw pathError();
}

function utf8Prefix(bytes, size) {
  if (bytes.length <= size) return bytes.toString('utf8');
  let end = size;
  while (end && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.toString('utf8', 0, end);
}

function readBytes(fd, position, size) {
  const bytes = Buffer.alloc(size);
  const count = fs.readSync(fd, bytes, 0, size, position);
  return bytes.subarray(0, count);
}

function parsePorcelainStatus(bytes) {
  const map = new Map();
  const parts = bytes.toString('utf8').split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    const rawXy = entry.slice(0, 2);
    const xy = rawXy.trim() || 'M';
    const file = entry.slice(3);
    if (file) map.set(file, xy);
    if (rawXy[0] === 'R' || rawXy[0] === 'C') i++;
  }
  return map;
}

function splitDiffLines(text) {
  if (!text) return { lines: [], noNewline: false };
  const noNewline = !text.endsWith('\n');
  const body = noNewline ? text : text.slice(0, -1);
  return { lines: body.split('\n'), noNewline };
}

function formatHunkRange(start, count) {
  return count === 1 ? String(start) : `${start},${count}`;
}

function myersEditOps(aLines, bLines) {
  const n = aLines.length;
  const m = bLines.length;
  if (!n && !m) return [];
  if (!n) return bLines.map((line, j) => ({ op: '+', aIdx: 0, bIdx: j, text: line }));
  if (!m) return aLines.map((line, i) => ({ op: '-', aIdx: i, bIdx: 0, text: line }));

  const maxD = Math.min(n + m, MAX_MYERS_EDITS);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  const trace = [];
  let foundD = -1;

  for (let d = 0; d <= maxD; d++) {
    const snap = new Int32Array(2 * d + 1);
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1];
      } else {
        x = v[offset + k - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && aLines[x] === bLines[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      snap[k + d] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    trace.push(snap);
    if (foundD >= 0) break;
  }

  if (foundD < 0) {
    // Fallback for massive divergent edits: single replace block in O(N+M)
    const ops = [];
    for (let i = 0; i < n; i++) ops.push({ op: '-', aIdx: i, bIdx: 0, text: aLines[i] });
    for (let j = 0; j < m; j++) ops.push({ op: '+', aIdx: n, bIdx: j, text: bLines[j] });
    return ops;
  }

  const rev = [];
  let x = n;
  let y = m;
  for (let d = foundD; d > 0; d--) {
    const prev = trace[d - 1];
    const prevD = d - 1;
    const k = x - y;
    const prevK = (k === -d || (k !== d && prev[k - 1 + prevD] < prev[k + 1 + prevD])) ? k + 1 : k - 1;
    const prevX = prev[prevK + prevD];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      rev.push({ op: ' ', aIdx: x, bIdx: y, text: aLines[x] });
    }
    if (x === prevX) {
      y--;
      rev.push({ op: '+', aIdx: x, bIdx: y, text: bLines[y] });
    } else {
      x--;
      rev.push({ op: '-', aIdx: x, bIdx: y, text: aLines[x] });
    }
  }
  while (x > 0 && y > 0) {
    x--;
    y--;
    rev.push({ op: ' ', aIdx: x, bIdx: y, text: aLines[x] });
  }
  rev.reverse();
  return rev;
}

function buildUnifiedDiff(name, originalText, currentText, context = 3) {
  if (originalText === null && currentText === null) return '';
  const quote = s => /[\s"\\]/.test(s) ? JSON.stringify(s) : s;
  const before = quote('a/' + name);
  const after = quote('b/' + name);
  const header = [
    'diff --git ' + before + ' ' + after,
    '--- ' + (originalText !== null ? before : '/dev/null'),
    '+++ ' + (currentText !== null ? after : '/dev/null'),
  ];
  if (originalText === currentText) return header.join('\n') + '\n';

  const a = originalText !== null ? splitDiffLines(originalText) : null;
  const b = currentText !== null ? splitDiffLines(currentText) : null;
  if (a === null) {
    if (!b.lines.length) return header.join('\n') + '\n';
    const out = [...header, `@@ -0,0 +${formatHunkRange(1, b.lines.length)} @@`];
    for (const line of b.lines) out.push('+' + line);
    if (b.noNewline) out.push('\\ No newline at end of file');
    return out.join('\n') + '\n';
  }
  if (b === null) {
    if (!a.lines.length) return header.join('\n') + '\n';
    const out = [...header, `@@ -${formatHunkRange(1, a.lines.length)} +0,0 @@`];
    for (const line of a.lines) out.push('-' + line);
    if (a.noNewline) out.push('\\ No newline at end of file');
    return out.join('\n') + '\n';
  }

  let prefix = 0;
  const minLen = Math.min(a.lines.length, b.lines.length);
  while (prefix < minLen && a.lines[prefix] === b.lines[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    a.lines[a.lines.length - 1 - suffix] === b.lines[b.lines.length - 1 - suffix]
  ) {
    suffix++;
  }
  // If trailing newline status differs on an identical last line, keep that last line inside the diff middle.
  if (a.noNewline !== b.noNewline && suffix > 0) suffix--;
  if (a.noNewline !== b.noNewline && prefix === a.lines.length && prefix === b.lines.length && prefix > 0) {
    prefix--;
  }

  const aMid = a.lines.slice(prefix, a.lines.length - suffix);
  const bMid = b.lines.slice(prefix, b.lines.length - suffix);
  const midOps = myersEditOps(aMid, bMid);

  const ops = [];
  for (let i = 0; i < prefix; i++) ops.push({ op: ' ', aIdx: i, bIdx: i, text: a.lines[i] });
  for (const item of midOps) {
    ops.push({ op: item.op, aIdx: item.aIdx + prefix, bIdx: item.bIdx + prefix, text: item.text });
  }
  const aSufStart = a.lines.length - suffix;
  const bSufStart = b.lines.length - suffix;
  for (let i = 0; i < suffix; i++) {
    ops.push({ op: ' ', aIdx: aSufStart + i, bIdx: bSufStart + i, text: a.lines[aSufStart + i] });
  }
  // Handle identical line text with differing EOF newline as a replace of the final line.
  if (a.noNewline !== b.noNewline && ops.length && ops[ops.length - 1].op === ' ') {
    const last = ops.pop();
    ops.push({ op: '-', aIdx: last.aIdx, bIdx: last.bIdx, text: last.text });
    ops.push({ op: '+', aIdx: last.aIdx + 1, bIdx: last.bIdx, text: last.text });
  }

  const changeRanges = [];
  let idx = 0;
  while (idx < ops.length) {
    if (ops[idx].op === ' ') {
      idx++;
      continue;
    }
    const start = idx;
    while (idx < ops.length && ops[idx].op !== ' ') idx++;
    changeRanges.push([start, idx]);
  }
  if (!changeRanges.length) return header.join('\n') + '\n';

  const groups = [];
  for (const [start, end] of changeRanges) {
    const hStart = Math.max(0, start - context);
    const hEnd = Math.min(ops.length, end + context);
    const prev = groups[groups.length - 1];
    if (prev && hStart <= prev[1]) {
      prev[1] = hEnd;
    } else {
      groups.push([hStart, hEnd]);
    }
  }

  const lastAIdx = a.lines.length - 1;
  const lastBIdx = b.lines.length - 1;
  const out = [...header];
  for (const [gStart, gEnd] of groups) {
    const slice = ops.slice(gStart, gEnd);
    let oldCount = 0;
    let newCount = 0;
    let firstA = null;
    let firstB = null;
    const body = [];
    for (const item of slice) {
      if (item.op === ' ') {
        if (firstA === null) firstA = item.aIdx;
        if (firstB === null) firstB = item.bIdx;
        oldCount++;
        newCount++;
        body.push(' ' + item.text);
        if (a.noNewline && b.noNewline && item.aIdx === lastAIdx && item.bIdx === lastBIdx) {
          body.push('\\ No newline at end of file');
        }
      } else if (item.op === '-') {
        if (firstA === null) firstA = item.aIdx;
        if (firstB === null) firstB = item.bIdx;
        oldCount++;
        body.push('-' + item.text);
        if (a.noNewline && item.aIdx === lastAIdx) body.push('\\ No newline at end of file');
      } else {
        if (firstA === null) firstA = item.aIdx;
        if (firstB === null) firstB = item.bIdx;
        newCount++;
        body.push('+' + item.text);
        if (b.noNewline && item.bIdx === lastBIdx) body.push('\\ No newline at end of file');
      }
    }
    const oldStart = oldCount === 0 ? (firstA ?? 0) : (firstA ?? 0) + 1;
    const newStart = newCount === 0 ? (firstB ?? 0) : (firstB ?? 0) + 1;
    out.push(`@@ -${formatHunkRange(oldStart, oldCount)} +${formatHunkRange(newStart, newCount)} @@`);
    out.push(...body);
  }
  return out.join('\n') + '\n';
}

async function batchReadBaseBlobs(dir, base, names) {
  const result = new Map(); // name -> { omit?: true, tooLarge?: true, bytes?: Buffer }
  if (!base || !names.length) return result;

  const lsTree = await git(dir, ['ls-tree', '-l', '-z', base, '--', ...names]);
  const blobByName = new Map();
  const fetchShas = [];
  for (const entry of lsTree.bytes.toString('utf8').split('\0')) {
    if (!entry) continue;
    const tabIdx = entry.indexOf('\t');
    if (tabIdx < 0) continue;
    const meta = entry.slice(0, tabIdx);
    const relPath = entry.slice(tabIdx + 1);
    const match = /^100(?:644|755) blob ([a-f0-9]+)\s+(\d+)$/.exec(meta);
    if (!match) {
      result.set(relPath, { omit: true });
      continue;
    }
    const sha = match[1];
    const size = Number(match[2]);
    if (size > MAX_FILE_BYTES) {
      result.set(relPath, { tooLarge: true });
      continue;
    }
    blobByName.set(relPath, sha);
    fetchShas.push(sha);
  }
  if (!blobByName.size) return result;

  const uniqueFetchShas = [...new Set(fetchShas)];
  const bytesBySha = new Map();
  if (uniqueFetchShas.length) {
    const batchInput = Buffer.from(uniqueFetchShas.join('\n') + '\n', 'utf8');
    const maxBuf = Math.max(4 * 1024 * 1024, uniqueFetchShas.length * (MAX_FILE_BYTES + 128));
    const batchOut = await gitWithStdin(dir, ['cat-file', '--batch'], batchInput, maxBuf);
    const buf = batchOut.bytes;
    let pos = 0;
    while (pos < buf.length) {
      const nl = buf.indexOf(10, pos);
      if (nl < 0) break;
      const headerLine = buf.subarray(pos, nl).toString('utf8');
      pos = nl + 1;
      const parts = headerLine.split(' ');
      if (parts.length >= 3 && parts[1] === 'blob') {
        const size = Number(parts[2]);
        if (Number.isFinite(size) && size >= 0 && pos + size <= buf.length) {
          bytesBySha.set(parts[0], buf.subarray(pos, pos + size));
          pos += size + 1; // skip trailing LF delimiter
        } else {
          break;
        }
      }
    }
  }

  for (const [relPath, sha] of blobByName) {
    if (result.has(relPath)) continue;
    const bytes = bytesBySha.get(sha);
    if (bytes) result.set(relPath, { bytes });
  }
  return result;
}

function computeFilePatchFromBytes(dir, name, baseEntry) {
  if (sensitiveFile.test(name) || redactWorkspaceText(name) !== name) return { patch: '[REDACTED]' };
  if (/[\x00-\x1f\\]/.test(name) || path.isAbsolute(name) || name.split('/').includes('..')) throw pathError();
  if (BINARY_EXT.test(name)) return { patch: msg('Binary file.'), binary: true };
  const file = path.join(dir, name);
  let current = null;
  const handle = openWorkspaceFile(dir, name);
  if (handle) {
    try { current = readBytes(handle.fd, 0, MAX_FILE_BYTES + 1); }
    finally { fs.closeSync(handle.fd); }
  } else if (fs.lstatSync(file, { throwIfNoEntry: false })) {
    return { patch: msg('File contents omitted.') };
  }

  let original = null;
  if (baseEntry) {
    if (baseEntry.omit) return { patch: msg('File contents omitted.') };
    if (baseEntry.tooLarge) return { patch: msg('File exceeds the preview limit.'), truncated: true };
    original = baseEntry.bytes ?? null;
  }
  if (current?.includes(0) || original?.includes(0)) return { patch: msg('Binary file.'), binary: true };
  if (!current && !original) return { patch: '' };
  const limited = current?.length > MAX_FILE_BYTES;
  // Redact before diffing so partial hunks cannot expose credentials from either side.
  const origText = original === null ? null : redactWorkspaceText(utf8Prefix(original, MAX_FILE_BYTES));
  const curText = current === null ? null : redactWorkspaceText(utf8Prefix(current, MAX_FILE_BYTES));
  return {
    patch: buildUnifiedDiff(name, origText, curText, 3),
    truncated: Boolean(limited),
  };
}

export async function collectGitDiff(ctx, { maxFiles = 100, maxPatchBytes = 64000, summaryOnly, filePath } = {}) {
  const dir = workspace(ctx);
  const base = ctx.record?.base_sha || (await git(dir, ['rev-parse', '--verify', 'HEAD'], [0, 128])).bytes.toString().trim();
  if (base && !/^[a-f0-9]{4,64}$/i.test(base)) throw consoleError('invalid_diff_base', 'Diff base must be a Git commit SHA.');

  if (filePath) {
    const needsBaseRead =
      !sensitiveFile.test(filePath) &&
      redactWorkspaceText(filePath) === filePath &&
      !BINARY_EXT.test(filePath) &&
      !/[\x00-\x1f\\]/.test(filePath) &&
      !path.isAbsolute(filePath) &&
      !filePath.split('/').includes('..');
    const [statusRes, baseMap] = await Promise.all([
      git(dir, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', filePath]),
      needsBaseRead ? batchReadBaseBlobs(dir, base, [filePath]) : Promise.resolve(new Map()),
    ]);
    const statusMap = parsePorcelainStatus(statusRes.bytes);
    const result = computeFilePatchFromBytes(dir, filePath, baseMap.get(filePath) || null);
    const bytes = Buffer.from(result.patch);
    const patch = utf8Prefix(bytes, maxPatchBytes);
    const truncated = Boolean(result.truncated || bytes.length > maxPatchBytes);
    return {
      files: [{
        path: redactWorkspaceText(filePath),
        xy: statusMap.get(filePath) || 'M',
        absPath: path.join(dir, filePath),
        binary: Boolean(result.binary),
        patch,
        truncated,
      }],
      totalFiles: 1,
      truncated,
    };
  }

  const [tracked, untracked, statusRes] = await Promise.all([
    git(dir, base ? ['diff', '--relative', '--no-renames', '--name-only', '-z', base, '--', '.']
      : ['ls-files', '--cached', '-z', '--', '.']),
    git(dir, ['ls-files', '--others', '--exclude-standard', '-z', '--', '.']),
    git(dir, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.']),
  ]);
  const statusMap = parsePorcelainStatus(statusRes.bytes);

  const names = [...new Set([tracked, untracked].flatMap(list => list.bytes.toString().split('\0').filter(Boolean)))].sort();
  const slice = names.slice(0, maxFiles);
  const useLazy = summaryOnly === true || (summaryOnly === undefined && names.length > LAZY_FILE_THRESHOLD);
  if (useLazy) {
    return {
      files: slice.map(name => ({
        path: redactWorkspaceText(name),
        xy: statusMap.get(name) || 'M',
        absPath: path.join(dir, name),
        binary: BINARY_EXT.test(name),
        lazy: true,
        patch: '',
        truncated: false,
      })),
      totalFiles: names.length,
      lazy: true,
      truncated: names.length > slice.length,
    };
  }

  const eligibleForBase = slice.filter(name =>
    !sensitiveFile.test(name) &&
    redactWorkspaceText(name) === name &&
    !BINARY_EXT.test(name) &&
    !/[\x00-\x1f\\]/.test(name) &&
    !path.isAbsolute(name) &&
    !name.split('/').includes('..')
  );
  const baseMap = await batchReadBaseBlobs(dir, base, eligibleForBase);

  const files = [];
  let remaining = MAX_TOTAL_BYTES;
  for (let i = 0; i < slice.length; i++) {
    if (!remaining) break;
    const name = slice[i];
    const result = computeFilePatchFromBytes(dir, name, baseMap.get(name) || null);
    const bytes = Buffer.from(result.patch);
    const limit = Math.min(maxPatchBytes, remaining);
    const patch = utf8Prefix(bytes, limit);
    files.push({
      path: redactWorkspaceText(name),
      xy: statusMap.get(name) || 'M',
      absPath: path.join(dir, name),
      binary: Boolean(result.binary),
      patch,
      truncated: Boolean(result.truncated || bytes.length > limit),
    });
    remaining -= Buffer.byteLength(patch);
  }
  return { files, totalFiles: names.length, truncated: names.length > files.length || files.some(f => f.truncated) };
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function stopVerifiedExternalDispatch(store, runner, record) {
  if (process.platform === 'win32') return null;
  if (!record || record.status !== 'running') return null;
  const pid = Number(record.pid);
  if (!Number.isInteger(pid) || pid <= 1) return null;
  let cmdLine = '';
  try {
    const res = await exec('ps', ['-o', 'command=', '-p', String(pid)], { timeout: 2000, encoding: 'utf8' });
    cmdLine = (res.stdout || '').trim();
  } catch {
    return null;
  }
  if (!cmdLine) return null;
  const looksLikeWorker = /(?:^|[\/\s])codex(?:\s|$)|dispatch\.py\b/i.test(cmdLine);
  const identifiers = [record.task_id, record.session_id, record.run_dir, record.worktree_path]
    .filter(v => typeof v === 'string' && v.length >= 4);
  const matchesTask = identifiers.some(token => cmdLine.includes(token));
  if (!looksLikeWorker || !matchesTask) return null;

  try { process.kill(-pid, 'SIGTERM'); } catch {
    try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
  }
  await new Promise(resolve => setTimeout(resolve, 250));
  if (isPidAlive(pid)) {
    try { process.kill(-pid, 'SIGKILL'); } catch {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  }
  updateDispatchTaskStatus({
    dispatchFile: store.dispatchFile,
    taskId: record.task_id,
    status: 'stopped',
    clearPid: true,
    pythonBin: runner?.pythonBin,
  });
  return { stopped: true, alreadyFinished: false };
}

function normalizeRelWarmupPath(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleaned || /[\x00-\x1f]/.test(cleaned)) return null;
  const parts = cleaned.split('/').filter(Boolean);
  if (!parts.length || parts.some(p => p === '.' || p === '..' || p === '.git')) return null;
  return parts.join('/');
}

function readWarmupManifest(store, id) {
  const runDir = path.join(path.dirname(store.dispatchFile), 'runs', id);
  const handle = openWorkspaceFile(runDir, 'warmup.json');
  if (!handle) return [];
  try {
    const size = Math.min(Number(handle.stat.size) || 0, 64 * 1024);
    if (!size) return [];
    const bytes = readBytes(handle.fd, 0, size);
    const parsed = JSON.parse(bytes.toString('utf8'));
    if (!Array.isArray(parsed?.warmed)) return [];
    return parsed.warmed
      .map(item => ({
        path: normalizeRelWarmupPath(item?.path),
        strategy: typeof item?.strategy === 'string' ? item.strategy : '',
      }))
      .filter(item => item.path);
  } catch {
    return [];
  } finally {
    fs.closeSync(handle.fd);
  }
}

function isWarmedStatusEntry(filePath, warmedPaths) {
  if (!warmedPaths.length) return false;
  const norm = String(filePath || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!norm) return false;
  return warmedPaths.some(w => norm === w || norm.startsWith(w + '/'));
}

function hasNonWarmedDirtyEntries(statusBytes, warmedPaths) {
  if (!statusBytes?.length) return false;
  const parts = statusBytes.toString('utf8').split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    const rawXy = entry.slice(0, 2);
    const file = entry.slice(3);
    if (rawXy[0] === 'R' || rawXy[0] === 'C') i++;
    if ((rawXy === '??' || rawXy === '!!') && isWarmedStatusEntry(file, warmedPaths)) {
      continue;
    }
    return true;
  }
  return false;
}

function cleanupWarmedWorktreeEntries(worktreeDir, warmedItems) {
  if (!warmedItems.length) return;
  const realWt = realPath(worktreeDir);
  for (const item of warmedItems) {
    const target = path.resolve(realWt, item.path);
    const rel = path.relative(realWt, target);
    if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) continue;
    const lstat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!lstat) continue;
    if (item.strategy === 'symlink' || item.strategy === 'junction') {
      // Never recursively remove symlink/junction targets (they point into the main repository).
      try {
        if (lstat.isSymbolicLink()) {
          fs.unlinkSync(target);
        } else if (process.platform === 'win32' && item.strategy === 'junction' && lstat.isDirectory()) {
          fs.rmdirSync(target);
        }
      } catch { /* ignore */ }
      continue;
    }
    if (['cow_clone', 'reflink', 'copy', 'file_copy'].includes(item.strategy)) {
      if (lstat.isSymbolicLink()) continue;
      try {
        const realTarget = realPath(target);
        if (!pathWithin(realWt, realTarget) || samePath(realWt, realTarget)) continue;
        fs.rmSync(target, { recursive: true, force: true });
      } catch { /* ignore */ }
    }
  }
}

async function cleanWorktree(store, runner, ctx, confirmUnmerged, confirmDirty = false, appBridge = null) {
  const { record, task } = ctx;
  const id = managedId(record);
  const repo = directory(record.repo_root);
  const expected = worktreeLocation(path.dirname(store.dispatchFile), record);
  const branch = 'agy-worker/' + id;
  if (record.isolation !== 'worktree' || !record.worktree_path || !samePath(expected, record.worktree_path) ||
      record.branch !== branch || samePath(repo, expected)) throw pathError();
  if (record.status === 'running' || record.status === 'waiting_brain' ||
      appBridge?.getThreadBridgeState?.(task.id)?.activeTurnId ||
      [...runner.activeOps.values()].some(e => e.taskId === id || e.threadId === task.id)) {
    throw consoleError('WORKTREE_ACTIVE', 'Stop the active task before cleaning its worktree.');
  }
  const dir = directory(expected);
  const list = async () => (await git(repo, ['worktree', 'list', '--porcelain', '-z'])).bytes.toString().split('\0\0').map(row => row.split('\0'));
  const ref = 'refs/heads/' + branch;
  const entries = await list();
  if (samePath(entries[0][0].slice(9), dir) || !entries.some(row =>
    samePath(row[0].slice(9), dir) && row.includes('branch ' + ref))) throw pathError();
  const sha = (await git(dir, ['rev-parse', '--verify', 'HEAD'])).bytes.toString().trim();
  const warmedItems = readWarmupManifest(store, id);
  const warmedPaths = warmedItems.map(item => item.path);
  const dirty = (await git(dir, ['status', '--porcelain=v1', '-z', '--ignored', '--untracked-files=all', '--ignore-submodules=none'])).bytes;
  const flags = (await git(dir, ['ls-files', '-v', '-z'])).bytes.toString().split('\0');
  const isDirty = Boolean(hasNonWarmedDirtyEntries(dirty, warmedPaths) || flags.some(row => /^[a-zS] /.test(row)));
  if (isDirty && !confirmDirty) throw consoleError('WORKTREE_DIRTY', 'The worktree contains local files or changes.');
  const merged = (await git(repo, ['merge-base', '--is-ancestor', sha, 'HEAD'], [0, 1])).code === 0;
  if (!merged && !confirmUnmerged) return { requiresConfirmation: true, branch, ...(isDirty ? { dirty: true } : {}) };
  cleanupWarmedWorktreeEntries(dir, warmedItems);
  await git(repo, ['worktree', 'remove', ...(confirmDirty ? ['--force'] : []), '--', dir]);
  if ((await list()).some(row => row.includes('branch ' + ref))) throw pathError();
  // Delete only the revision inspected above, even if a competing writer moved the branch.
  await git(repo, ['update-ref', '-d', ref, sha]);
  updateDispatchTaskStatus({
    dispatchFile: store.dispatchFile,
    taskId: id,
    status: 'cleaned',
    pythonBin: runner.pythonBin,
  });
  return { cleaned: true, branch };
}

function resolveEventsDir(store, record) {
  if (!record) return null;
  const id = managedId(record);
  const baseDir = path.join(path.dirname(store.dispatchFile), 'runs', id);
  if (!record.run_dir || !samePath(baseDir, record.run_dir)) throw pathError();
  if (fs.existsSync(baseDir) && pathHasSymlink(baseDir)) throw pathError();
  if (record.active_run_dir && typeof record.active_run_dir === 'string') {
    if (samePath(baseDir, record.active_run_dir)) {
      return { id, dir: baseDir, turnTag: 'root' };
    }
    if (pathWithin(baseDir, record.active_run_dir) && !pathHasSymlink(record.active_run_dir)) {
      return { id, dir: record.active_run_dir, turnTag: path.relative(baseDir, record.active_run_dir) };
    }
  }
  try {
    const turns = fs.readdirSync(baseDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith('turn-'))
      .map(entry => ({ name: entry.name, full: path.join(baseDir, entry.name) }))
      .filter(entry => !pathHasSymlink(entry.full))
      .sort((a, b) => b.name.localeCompare(a.name));
    if (turns.length) {
      if (record.status === 'running') {
        return { id, dir: turns[0].full, turnTag: turns[0].name };
      }
      const withEvents = turns.find(t => fs.existsSync(path.join(t.full, 'events.jsonl')));
      if (withEvents) return { id, dir: withEvents.full, turnTag: withEvents.name };
    }
  } catch {
    // Base directory not created yet; fall back cleanly.
  }
  return { id, dir: baseDir, turnTag: 'root' };
}

function readEvents(store, record, cursor) {
  const target = resolveEventsDir(store, record);
  if (!target) {
    return { cursor: null, events: [], reset: Boolean(cursor), hasMore: false };
  }
  const { id, dir, turnTag } = target;
  const file = path.join(dir, 'events.jsonl');
  const handle = openWorkspaceFile(dir, 'events.jsonl');
  if (!handle) {
    if (fs.lstatSync(file, { throwIfNoEntry: false }) || (fs.existsSync(dir) && pathHasSymlink(dir))) throw pathError();
    return { cursor: null, events: [], reset: Boolean(cursor), hasMore: false };
  }
  try {
    const { fd, stat } = handle;
    const size = Number(stat.size);
    const identity = [id, turnTag, stat.dev, stat.ino, stat.birthtimeNs].join('/');
    const stamp = offset => createHash('sha256').update(identity).update(readBytes(fd, Math.max(0, offset - 128), Math.min(offset, 128))).digest('hex').slice(0, 24);
    let offset = cursor?.offset ?? 0;
    const reset = Boolean(cursor && (offset > size || cursor.stamp !== stamp(offset)));
    if (reset) offset = 0;
    let skipping = !reset && Boolean(cursor?.skipping);
    const bytes = readBytes(fd, offset, Math.min(size - offset, PAGE_BYTES));
    const events = [];
    let i = 0;
    while (i < bytes.length && events.length < 100) {
      let end = bytes.indexOf(10, i);
      if (end < 0 && (offset + bytes.length < size || record.status === 'running')) {
        if (i === 0 && bytes.length === PAGE_BYTES) { skipping = true; i = bytes.length; }
        break;
      }
      if (end < 0) end = bytes.length;
      if (!skipping) {
        try {
          const item = JSON.parse(bytes.toString('utf8', i, end));
          if (typeof item?.type === 'string') {
            const text = item.text || item.message || item.error?.message || item.item?.text || item.item?.command || item.item?.aggregated_output;
            events.push({ type: redactWorkspaceText(item.type).slice(0, 100), ...(typeof text === 'string' && { text: redactWorkspaceText(text).slice(0, 3000) }) });
          }
        } catch { /* Incomplete or non-event lines do not enter the live log. */ }
      }
      skipping = false;
      i = Math.min(end + 1, bytes.length);
    }
    offset += i;
    return { cursor: { offset, stamp: stamp(offset), skipping }, events, reset, hasMore: offset < size };
  } finally { fs.closeSync(handle.fd); }
}

async function diagnostics(store, runner, db) {
  const health = store.getHealth();
  const failures = db.db.prepare("SELECT op_type, status, started_at, duration_ms FROM console_ops WHERE status IN ('failed','timed_out','interrupted') ORDER BY started_at DESC LIMIT 20").all();
  const types = new Set(['spawn_worker', 'dispatch_review', 'dispatch_resume', 'exec_resume', 'queue_send', 'readonly_ask', 'diagnose_blocker']);
  return { bundle: {
    os: { platform: process.platform, arch: process.arch, release: os.release().match(/^\d+(?:\.\d+)*/)?.[0] ?? null },
    nodeVersion: process.version, codexVersion: await runner.codexVersion(),
    schema: { stateDbExists: health.stateDbExists, compatible: health.stateDbExists ? !(health.schemaWarning || health.dbError) : null,
      hasWarning: Boolean(health.schemaWarning), hasError: Boolean(health.dbError) },
    recentFailures: failures.map(f => ({ opType: types.has(f.op_type) ? f.op_type : 'other', status: f.status,
      startedAt: Number(f.started_at) || null, durationMs: Number(f.duration_ms) || 0 })),
    config: { ui: db.getUiPrefs(), maxConcurrentOps: runner.maxConcurrentOps },
  } };
}

export const diffLimits = {
  maxFiles: z.number().int().min(1).max(200).optional(),
  maxPatchBytes: z.number().int().min(1).max(MAX_FILE_BYTES).optional(),
  summaryOnly: z.boolean().optional(),
  filePath: z.string().min(1).max(512).optional(),
};

function validateManagedWorktreeBranch(store, runner, ctx) {
  const { record, task } = ctx;
  if (!record || record.isolation !== 'worktree' || !record.worktree_path || !record.repo_root) {
    throw consoleError('managed_worktree_required', 'Managed worktree branch is required for this operation.');
  }
  const id = managedId(record);
  const repo = directory(record.repo_root);
  const expected = worktreeLocation(path.dirname(store.dispatchFile), record);
  const branch = 'agy-worker/' + id;
  if (!samePath(expected, record.worktree_path) || record.branch !== branch || samePath(repo, expected)) {
    throw consoleError('managed_worktree_required', 'Managed worktree branch is required for this operation.');
  }
  if (record.status === 'running' || [...runner.activeOps.values()].some(e => e.taskId === id || e.threadId === task.id)) {
    throw consoleError('WORKTREE_ACTIVE', 'Stop the active task before cleaning its worktree.');
  }
  return { id, repo, worktreeDir: directory(expected), branch, record };
}

async function revertFile(ctx, { filePath, confirmRevert }) {
  if (confirmRevert !== true) {
    throw consoleError('revert_confirmation', 'File revert requires explicit confirmation (confirmRevert: true).');
  }
  const raw = String(filePath || '').replace(/\\/g, '/').trim();
  if (!raw || raw.startsWith('/') || raw.startsWith('-') || /[\x00-\x1f]/.test(raw)) {
    throw consoleError('invalid_revert_path', 'Invalid file path for revert.');
  }
  const parts = raw.split('/').filter(Boolean);
  if (!parts.length || parts.some(p => p === '.' || p === '..' || p === '.git')) {
    throw consoleError('invalid_revert_path', 'Invalid file path for revert.');
  }
  const rel = parts.join('/');
  const dir = workspace(ctx);
  const target = path.resolve(dir, rel);
  const checkRel = path.relative(dir, target);
  if (!checkRel || checkRel === '..' || checkRel.startsWith('..' + path.sep) || path.isAbsolute(checkRel)) {
    throw consoleError('unsafe_revert_path', 'Cannot revert a file outside the registered workspace.');
  }
  const parentDir = path.dirname(target);
  if (fs.existsSync(parentDir)) {
    if (pathHasSymlink(parentDir)) {
      throw consoleError('unsafe_revert_path', 'Cannot revert a file outside the registered workspace.');
    }
    const realParent = realPath(parentDir);
    if (!pathWithin(dir, realParent)) {
      throw consoleError('unsafe_revert_path', 'Cannot revert a file outside the registered workspace.');
    }
  }

  const tracked = (await git(dir, ['ls-files', '--error-unmatch', '--', rel], [0, 1])).code === 0;
  if (tracked) {
    const inHead = (await git(dir, ['cat-file', '-e', `HEAD:${rel}`], [0, 128])).code === 0;
    if (inHead) {
      await git(dir, ['checkout', 'HEAD', '--', rel]);
    } else {
      await git(dir, ['rm', '-f', '--', rel]);
    }
    return { reverted: true, filePath: rel, tracked: true };
  }

  const lstat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (lstat) {
    if (lstat.isSymbolicLink()) {
      fs.unlinkSync(target);
    } else {
      const realTarget = realPath(target);
      if (!sameResolvedPath(target, realTarget) || !pathWithin(dir, realTarget)) {
        throw consoleError('unsafe_revert_path', 'Cannot revert a file outside the registered workspace.');
      }
      fs.rmSync(target, { recursive: lstat.isDirectory(), force: true });
    }
  }
  return { reverted: true, filePath: rel, tracked: false };
}

async function mergeManagedBranch(store, runner, ctx, { confirmMerge }) {
  if (confirmMerge !== true) {
    throw consoleError('merge_confirmation', 'Merging a managed branch requires explicit confirmation (confirmMerge: true).');
  }
  const { repo, branch } = validateManagedWorktreeBranch(store, runner, ctx);
  const statusBytes = (await git(repo, ['status', '--porcelain=v1', '-z'])).bytes;
  if (statusBytes.length > 0) {
    throw consoleError('main_repo_dirty', 'Main repository has uncommitted changes; commit or stash before merging.');
  }
  const targetBranch = (await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).bytes.toString('utf8').trim();
  const opts = { cwd: repo, env: buildExecEnv(), timeout: 30_000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8', windowsHide: true };
  try {
    await exec('git', safeGitArgs(['merge', '--no-ff', '--no-edit', branch], ['--no-optional-locks']), opts);
  } catch (err) {
    try {
      await exec('git', safeGitArgs(['merge', '--abort']), opts);
    } catch { /* ignore */ }
    throw consoleError('merge_failed', 'Merge failed: {0}', redactSensitiveText((err.stderr || err.stdout || err.message || '').trim()).slice(0, 400));
  }
  const commitSha = (await git(repo, ['rev-parse', '--verify', 'HEAD'])).bytes.toString('utf8').trim();
  return { merged: true, branch, targetBranch, commitSha };
}

async function createManagedPr(store, runner, ctx, { confirmPushPr, title, body, base, draft = false }) {
  if (confirmPushPr !== true) {
    throw consoleError('pr_confirmation', 'Creating a pull request pushes the branch and requires explicit confirmation (confirmPushPr: true).');
  }
  const { repo, branch, record } = validateManagedWorktreeBranch(store, runner, ctx);
  if (base && (base.startsWith('-') || /[\x00-\x1f\s]/.test(base))) {
    throw consoleError('unsafe_path', 'The path is outside the registered workspace or is unsafe.');
  }
  const opts = { cwd: repo, env: buildExecEnv(), timeout: 20_000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8', windowsHide: true };
  try {
    await exec('gh', ['auth', 'status'], opts);
  } catch {
    throw consoleError('gh_unavailable', 'GitHub CLI (gh) is not installed or not authenticated.');
  }
  try {
    await exec('git', safeGitArgs(['push', '-u', 'origin', `refs/heads/${branch}:refs/heads/${branch}`]), { ...opts, timeout: 45_000 });
  } catch (err) {
    throw consoleError('git_push_failed', 'Failed to push branch {0}: {1}', branch, redactSensitiveText((err.stderr || err.message || '').trim()).slice(0, 400));
  }
  const prTitle = (title || '').trim() || `codex: ${record.task_id}`;
  const prBody = (body || '').trim() || `Managed Codex worktree branch \`${branch}\`.`;
  const ghArgs = ['pr', 'create', '--head', branch, '--title', prTitle, '--body', prBody];
  if (base?.trim()) ghArgs.push('--base', base.trim());
  if (draft) ghArgs.push('--draft');
  try {
    const res = await exec('gh', ghArgs, { ...opts, timeout: 30_000 });
    const out = (res.stdout || '').trim();
    const urlMatch = out.match(/https?:\/\/\S+/);
    const url = urlMatch ? urlMatch[0] : out;
    return { created: true, branch, url, title: prTitle };
  } catch (err) {
    throw consoleError('pr_create_failed', 'Failed to create Pull Request: {0}', redactSensitiveText((err.stderr || err.message || '').trim()).slice(0, 400));
  }
}

async function listWorkspacePorts(workspaceDir) {
  const realDir = realPath(workspaceDir);
  const env = buildExecEnv();
  const ports = [];

  if (process.platform === 'win32') {
    const winListeners = new Map(); // pid -> [{ port, host }]
    try {
      const ns = await execNoStdin('netstat.exe', ['-ano'], {
        env, timeout: 5000, maxBuffer: 2 * 1024 * 1024,
      });
      for (const rawLine of String(ns.stdout || '').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line.startsWith('TCP')) continue;
        const parts = line.split(/\s+/);
        if (parts.length < 5) continue;
        const isListening = parts[3].toUpperCase() === 'LISTENING' || parts[2] === '0.0.0.0:0' || parts[2] === '[::]:0';
        if (!isListening) continue;
        const m = parts[1].match(/^(.*):(\d+)$/);
        if (!m) continue;
        const host = m[1].replace(/^\[|\]$/g, '') || '127.0.0.1';
        const port = Number(m[2]);
        const pid = Number(parts[4]);
        if (!Number.isInteger(pid) || pid <= 4 || !Number.isInteger(port) || port <= 0) continue;
        if (pid === process.pid || pid === process.ppid) continue;
        const list = winListeners.get(pid) || [];
        if (!list.some(item => item.port === port)) {
          list.push({ port, host });
          winListeners.set(pid, list);
        }
      }
    } catch {
      return { cwd: realDir, ports };
    }
    if (!winListeners.size) return { cwd: realDir, ports };
    let rows = [];
    const pidList = [...winListeners.keys()].filter(p => Number.isInteger(p) && p > 4);
    if (pidList.length) {
      // Fast path (~35ms, zero WMI/PowerShell): query ProcessCommandLineInformation (class 60) via native Win32 API
      const py = resolvePythonBin();
      if (py) {
        try {
          const pyScript = [
            'import ctypes, json, os, sys',
            'from ctypes import wintypes',
            'k32 = ctypes.windll.kernel32',
            'nt = ctypes.windll.ntdll',
            'k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]',
            'k32.OpenProcess.restype = wintypes.HANDLE',
            'k32.CloseHandle.argtypes = [wintypes.HANDLE]',
            'k32.CloseHandle.restype = wintypes.BOOL',
            'nt.NtQueryInformationProcess.argtypes = [wintypes.HANDLE, ctypes.c_ulong, ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong)]',
            'nt.NtQueryInformationProcess.restype = ctypes.c_long',
            'class UNICODE_STRING(ctypes.Structure):',
            '  _fields_ = [("Length", ctypes.c_ushort), ("MaximumLength", ctypes.c_ushort), ("Buffer", ctypes.c_void_p)]',
            'out = []',
            'for raw in sys.argv[1:]:',
            '  pid = int(raw)',
            '  h = k32.OpenProcess(0x1000, False, pid)',
            '  if not h: continue',
            '  try:',
            '    ret = ctypes.c_ulong(0)',
            '    buf = ctypes.create_string_buffer(65552)',
            '    st = nt.NtQueryInformationProcess(h, 60, buf, len(buf), ctypes.byref(ret))',
            '    if st != 0 and ret.value > len(buf) and ret.value <= 262144:',
            '      buf = ctypes.create_string_buffer(ret.value)',
            '      st = nt.NtQueryInformationProcess(h, 60, buf, len(buf), ctypes.byref(ret))',
            '    if st == 0:',
            '      us = UNICODE_STRING.from_buffer(buf)',
            '      if us.Length and us.Buffer:',
            '        cmd = ctypes.wstring_at(us.Buffer, us.Length // 2)',
            '        out.append({"ProcessId": pid, "Name": "", "CommandLine": cmd})',
            '  finally:',
            '    k32.CloseHandle(h)',
            'print(json.dumps(out))',
          ].join('\n');
          const res = await execNoStdin(py, ['-c', pyScript, ...pidList.map(String)], {
            env, timeout: 5000, maxBuffer: 4 * 1024 * 1024,
          });
          const rawJson = String(res.stdout || '').trim();
          const parsed = rawJson ? JSON.parse(rawJson) : [];
          if (Array.isArray(parsed)) rows = parsed;
        } catch { /* fall through to PowerShell fallback */ }
      }
      // Fallback for console-only Windows installs without Python
      if (!rows.length) {
        try {
          const winEnv = { ...env };
          for (const k of ['SYSTEMDRIVE', 'COMPUTERNAME', 'ALLUSERSPROFILE', 'PSModulePath']) {
            if (process.env[k]) winEnv[k] = process.env[k];
          }
          const psScript = [
            '$list = @()',
            "foreach ($p in ([wmisearcher]'SELECT ProcessId,Name,CommandLine FROM Win32_Process').Get()) {",
            '  if ($p.CommandLine) { $list += [pscustomobject]@{ ProcessId = [int]$p.ProcessId; Name = [string]$p.Name; CommandLine = [string]$p.CommandLine } }',
            '}',
            'ConvertTo-Json -InputObject $list -Compress',
          ].join('\n');
          const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
          const res = await execNoStdin('powershell.exe', ['-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-EncodedCommand', encoded], {
            env: winEnv, timeout: 25_000, maxBuffer: 4 * 1024 * 1024,
          });
          const rawJson = String(res.stdout || '').trim();
          const parsed = rawJson ? JSON.parse(rawJson) : [];
          rows = Array.isArray(parsed) ? parsed : [parsed];
        } catch {
          // Port metadata inspection unavailable on this host
        }
      }
    }
    const cmdMatchesWorkspace = (cmdLine) => {
      if (!cmdLine) return false;
      const normCmd = cmdLine.replace(/\//g, '\\').toLowerCase();
      const normDir = realDir.replace(/\//g, '\\').toLowerCase();
      const dirBoundary = normDir.endsWith('\\') ? normDir : `${normDir}\\`;
      if (normCmd.includes(dirBoundary) || normCmd.endsWith(normDir)) return true;
      // Extract quoted or unquoted Windows path tokens and resolve 8.3 short names (e.g. RUNNER~1)
      const tokenRe = /"([^"]+)"|(\S+)/g;
      let tm;
      while ((tm = tokenRe.exec(cmdLine)) !== null) {
        const rawTok = (tm[1] || tm[2] || '').trim();
        if (!/^[A-Za-z]:[\\/]/.test(rawTok)) continue;
        try {
          if (fs.existsSync(rawTok) && pathWithin(realDir, realPath(rawTok))) return true;
        } catch { /* ignore unreadable token */ }
      }
      return false;
    };
    for (const row of rows) {
      const pid = Number(row?.ProcessId);
      const cmd = String(row?.CommandLine || '');
      if (!Number.isInteger(pid) || !winListeners.has(pid)) continue;
      if (!cmdMatchesWorkspace(cmd)) continue;
      for (const item of winListeners.get(pid)) {
        ports.push({
          pid,
          port: item.port,
          host: item.host,
          command: redactSensitiveText(String(row.Name || cmd).slice(0, 120)),
          cwd: realDir,
        });
      }
    }
    ports.sort((a, b) => a.port - b.port);
    return { cwd: realDir, ports };
  }

  // POSIX (macOS / Linux): enumerate listening TCP sockets with lsof, falling back to ss on Linux
  const listeners = new Map(); // pid -> [{ port, host, procName }]
  const addListener = (pid, port, host, procName) => {
    if (!Number.isInteger(pid) || pid <= 1 || !Number.isInteger(port) || port <= 0) return;
    if (pid === process.pid || pid === process.ppid) return;
    const list = listeners.get(pid) || [];
    if (!list.some(item => item.port === port)) {
      list.push({ port, host: host || '*', procName: procName || '' });
      listeners.set(pid, list);
    }
  };
  try {
    const res = await exec('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pcn'], {
      env, timeout: 5000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8',
    });
    let curPid = null;
    let curCmd = '';
    for (const rawLine of String(res.stdout || '').split('\n')) {
      if (!rawLine) continue;
      const tag = rawLine[0];
      const val = rawLine.slice(1);
      if (tag === 'p') {
        curPid = Number(val);
        curCmd = '';
      } else if (tag === 'c') {
        curCmd = val;
      } else if (tag === 'n' && Number.isInteger(curPid) && curPid > 1) {
        const m = val.match(/^(.*):(\d+)$/);
        if (m) addListener(curPid, Number(m[2]), m[1], curCmd);
      }
    }
  } catch {
    // Try ss fallback on Linux below
  }

  if (!listeners.size && process.platform === 'linux') {
    try {
      const res = await exec('ss', ['-ltnpH'], {
        env, timeout: 5000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8',
      });
      for (const rawLine of String(res.stdout || '').split('\n')) {
        const line = rawLine.trim();
        if (!line) continue;
        const cols = line.split(/\s+/);
        const addr = cols[3] || '';
        const am = addr.match(/^(.*):(\d+)$/);
        if (!am) continue;
        const port = Number(am[2]);
        const host = am[1] || '*';
        const procRe = /"([^"]+)",pid=(\d+)/g;
        let pm;
        while ((pm = procRe.exec(line)) !== null) {
          addListener(Number(pm[2]), port, host, pm[1]);
        }
      }
    } catch { /* ignore */ }
  }

  if (!listeners.size) return { cwd: realDir, ports: [] };
  const pids = [...listeners.keys()];
  const cwdByPid = new Map();
  const cmdByPid = new Map();

  // Read process cwd via /proc on Linux or batch lsof on macOS
  if (process.platform === 'linux') {
    for (const pid of pids) {
      try {
        cwdByPid.set(pid, fs.realpathSync(`/proc/${pid}/cwd`));
      } catch { /* permission denied or exited */ }
    }
  } else {
    try {
      const res = await exec('lsof', ['-a', '-p', pids.join(','), '-d', 'cwd', '-Fn'], {
        env, timeout: 4000, maxBuffer: 1024 * 1024, encoding: 'utf8',
      });
      let p = null;
      for (const line of String(res.stdout || '').split('\n')) {
        if (!line) continue;
        if (line[0] === 'p') p = Number(line.slice(1));
        else if (line[0] === 'n' && Number.isInteger(p)) cwdByPid.set(p, line.slice(1));
      }
    } catch { /* ignore */ }
  }

  try {
    const res = await exec('ps', ['-o', 'pid=,command=', '-p', pids.join(',')], {
      env, timeout: 3000, maxBuffer: 1024 * 1024, encoding: 'utf8',
    });
    for (const line of String(res.stdout || '').split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(.+)$/);
      if (m) cmdByPid.set(Number(m[1]), m[2].trim());
    }
  } catch { /* ignore */ }

  for (const [pid, items] of listeners) {
    const procCwd = cwdByPid.get(pid) || '';
    const cmdLine = cmdByPid.get(pid) || '';
    let ownsWorkspace = false;
    if (procCwd) {
      try {
        ownsWorkspace = pathWithin(realDir, realPath(procCwd));
      } catch {
        ownsWorkspace = false;
      }
    }
    if (!ownsWorkspace && cmdLine && cmdLine.includes(realDir)) {
      ownsWorkspace = true;
    }
    if (!ownsWorkspace) continue;
    for (const item of items) {
      ports.push({
        pid,
        port: item.port,
        host: item.host,
        command: redactSensitiveText((cmdLine || item.procName || 'process').slice(0, 140)),
        cwd: procCwd || realDir,
      });
    }
  }
  ports.sort((a, b) => a.port - b.port);
  return { cwd: realDir, ports };
}

async function stopWorkspacePort(ctx, { pid, confirmStop }) {
  if (confirmStop !== true) {
    throw consoleError('stop_port_confirmation', 'Stopping a port process requires explicit confirmation (confirmStop: true).');
  }
  const dir = workspace(ctx);
  const scanned = await listWorkspacePorts(dir);
  const matched = scanned.ports.find(item => item.pid === pid);
  if (!matched || pid === process.pid || pid === process.ppid) {
    throw consoleError('port_not_owned', 'Process {0} does not belong to the registered workspace.', pid);
  }
  if (process.platform === 'win32') {
    await exec('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 5000, windowsHide: true });
  } else {
    try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
    await new Promise(resolve => setTimeout(resolve, 250));
    if (isPidAlive(pid)) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  }
  return { stopped: true, pid, port: matched.port };
}

export function registerConsoleActions(server, { store, runner, consoleDb, appBridge = null, guarded, ok, meta }) {
  const thread = { threadId: z.string().min(1).max(256) };
  const cursor = z.object({ offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), stamp: z.string().regex(/^[a-f0-9]{24}$/), skipping: z.boolean() });
  function register(name, title, shape, handler) {
    server.registerTool(name, { title, inputSchema: z.object(shape).strict(), _meta: meta },
      guarded(async args => ok(msg(title), await handler(args))));
  }
  register('console_diff', 'Workspace diff', { ...thread, ...diffLimits },
    ({ threadId, ...opts }) => collectGitDiff(taskContext(store, threadId), opts));
  register('console_stop', 'Stop managed operation', thread, async ({ threadId }) => {
    const { task, record } = taskContext(store, threadId);
    if (appBridge?.getThreadBridgeState?.(task.id)?.activeTurnId) {
      const interrupted = await appBridge.interruptTurn({ threadId: task.id });
      if (interrupted?.interrupted) return { stopped: true, alreadyFinished: false, bridgeInterrupted: true };
    }
    const result = runner.stopManagedTask({ threadId: task.id, taskId: record?.task_id });
    if (result.stopped) return { stopped: result.stopped, alreadyFinished: result.alreadyFinished };
    if (record?.status === 'running') {
      const external = await stopVerifiedExternalDispatch(store, runner, record);
      if (external) return external;
      throw consoleError('operation_not_owned', 'This runner does not own the active process.');
    }
    return { stopped: result.stopped, alreadyFinished: result.alreadyFinished };
  });
  register('console_clean_worktree', 'Clean managed worktree', { ...thread, confirmUnmerged: z.boolean().optional(), confirmDirty: z.boolean().optional() },
    ({ threadId, confirmUnmerged, confirmDirty }) => cleanWorktree(store, runner, taskContext(store, threadId), confirmUnmerged, confirmDirty, appBridge));
  register('console_review', 'Review workspace changes.', {
    ...thread,
    mode: z.enum(['standard', 'adversarial']).optional(),
    model: z.string().min(1).max(160).optional(),
    effort: z.enum(VALID_EFFORTS).optional(),
    serviceTier: z.enum(['auto', 'standard', 'fast', 'priority', 'flex']).optional(),
    idleTimeoutSec: z.number().int().min(0).max(3600).optional(),
  }, ({ threadId, mode, model, effort, serviceTier, idleTimeoutSec }) => {
    const ctx = taskContext(store, threadId);
    return {
      op: runner.startReview({
        threadId: ctx.task.id,
        taskId: ctx.record && managedId(ctx.record),
        cwd: workspace(ctx),
        mode,
        model,
        effort,
        serviceTier,
        idleTimeoutSec,
      }),
    };
  });
  register('console_events', 'Task events', { ...thread, cursor: cursor.nullable().optional() },
    ({ threadId, cursor }) => readEvents(store, taskContext(store, threadId).record, cursor));
  register('console_diagnostics', 'Diagnostics bundle', {}, () => diagnostics(store, runner, consoleDb));
  register('console_revert_file', 'Revert file changes', {
    ...thread,
    filePath: z.string().min(1).max(512),
    confirmRevert: z.boolean(),
  }, ({ threadId, filePath, confirmRevert }) => revertFile(taskContext(store, threadId), { filePath, confirmRevert }));
  register('console_merge_branch', 'Merge managed branch', {
    ...thread,
    confirmMerge: z.boolean(),
  }, ({ threadId, confirmMerge }) => mergeManagedBranch(store, runner, taskContext(store, threadId), { confirmMerge }));
  register('console_create_pr', 'Create Pull Request', {
    ...thread,
    confirmPushPr: z.boolean(),
    title: z.string().min(1).max(200).optional(),
    body: z.string().max(16000).optional(),
    base: z.string().min(1).max(120).optional(),
    draft: z.boolean().optional(),
  }, ({ threadId, confirmPushPr, title, body, base, draft }) =>
    createManagedPr(store, runner, taskContext(store, threadId), { confirmPushPr, title, body, base, draft }));
  register('console_list_ports', 'List listening ports', thread,
    ({ threadId }) => listWorkspacePorts(workspace(taskContext(store, threadId))));
  register('console_stop_port', 'Stop port process', {
    ...thread,
    pid: z.number().int().min(2).max(4194304),
    confirmStop: z.boolean(),
  }, ({ threadId, pid, confirmStop }) => stopWorkspacePort(taskContext(store, threadId), { pid, confirmStop }));
}
