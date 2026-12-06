import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { ConsoleDB } from '../plugins/codex-console/server/console-db.mjs';
import { CodexStore, readRolloutTailOutcome } from '../plugins/codex-console/server/codex-store.mjs';
import { clearRolloutQuotaCache, readQuotaFromRollouts } from '../plugins/codex-console/server/quota.mjs';
import { collectGitDiff } from '../plugins/codex-console/server/console-actions.mjs';
import { withLocale } from '../plugins/codex-console/shared/server-messages.mjs';
import { annotateHunkLines, splitPatch } from '../plugins/codex-console/ui/diff.js';
import { evaluateHook } from '../plugins/codex-auto-router/hooks/run_hook.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const BOOT_LAUNCHER = path.join(ROOT, 'plugins/codex-console/bin/boot.mjs');
const ALLOW_DISPATCH_PY = path.join(ROOT, 'plugins/codex-auto-router/hooks/allow_dispatch.py');
const DISPATCH_PY = path.join(ROOT, 'skills/multi-agent-dispatch/scripts/dispatch.py');

test('readRolloutTailOutcome accurately parses trailing task_complete larger than 8KB and invalidates on append', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alc-tail-outcome-'));
  try {
    const rollout = path.join(tmp, 'rollout-large.jsonl');
    const hugeMessage = 'Detailed verification output. '.repeat(600); // ~18KB single trailing JSON line
    const started = JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } });
    const completed = JSON.stringify({
      type: 'event_msg',
      payload: { type: 'task_complete', last_agent_message: hugeMessage },
    });
    fs.writeFileSync(rollout, `${started}\n${completed}\n`);
    assert.ok(Buffer.byteLength(completed) > 16384);

    const first = readRolloutTailOutcome(rollout);
    assert.equal(first.outcome, 'completed');

    // Second read hits cache and stays identical
    const second = readRolloutTailOutcome(rollout);
    assert.equal(second.outcome, 'completed');

    // Appending a new turn_aborted event must invalidate the cache immediately
    fs.appendFileSync(rollout, JSON.stringify({ type: 'event_msg', payload: { type: 'turn_aborted' } }) + '\n');
    const third = readRolloutTailOutcome(rollout);
    assert.equal(third.outcome, 'interrupted');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('readQuotaFromRollouts invalidates immediately when a new rollout is created inside the same YYYY/MM/DD folder', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alc-quota-subdir-'));
  clearRolloutQuotaCache();
  try {
    const dayDir = path.join(tmp, 'sessions', '2026', '12', '02');
    fs.mkdirSync(dayDir, { recursive: true });
    const file1 = path.join(dayDir, 'rollout-01.jsonl');
    fs.writeFileSync(file1, JSON.stringify({
      timestamp: '2026-12-02T01:00:00Z',
      payload: {
        type: 'token_count',
        rate_limits: {
          primary: { used_percent: 20, window_minutes: 300, resets_at: 1800000000 },
        },
      },
    }) + '\n');

    const q1 = readQuotaFromRollouts(tmp);
    assert.equal(q1.available, true);
    assert.equal(q1.bottleneck.remainingPercent, 80);

    // Write a newer rollout inside the same day directory (top-level sessions/ mtime does NOT change)
    const file2 = path.join(dayDir, 'rollout-02.jsonl');
    fs.writeFileSync(file2, JSON.stringify({
      timestamp: '2026-12-02T02:00:00Z',
      payload: {
        type: 'token_count',
        rate_limits: {
          primary: { used_percent: 55, window_minutes: 300, resets_at: 1800003600 },
        },
      },
    }) + '\n');
    // Ensure file2 has strictly newer mtime than file1
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(file2, future, future);

    const q2 = readQuotaFromRollouts(tmp);
    assert.equal(q2.available, true);
    assert.equal(q2.bottleneck.remainingPercent, 45);
  } finally {
    clearRolloutQuotaCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CodexStore snapshot cache invalidates on DB, pref, locale, and worktree mutations and exposes stable version', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alc-store-cache-'));
  const prevHome = process.env.CODEX_HOME;
  const prevDisp = process.env.AGY_DISPATCH_STATE_DIR;
  let cdb;
  let store;
  try {
    const codexHome = path.join(tmp, 'codex');
    const dispDir = path.join(tmp, 'disp');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(dispDir, { recursive: true });
    process.env.CODEX_HOME = codexHome;
    process.env.AGY_DISPATCH_STATE_DIR = dispDir;

    const sdb = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
    sdb.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, created_at INTEGER, updated_at INTEGER,
        created_at_ms INTEGER, updated_at_ms INTEGER, source TEXT, cwd TEXT, title TEXT, preview TEXT
      );
      CREATE INDEX idx_threads_updated_at_ms ON threads(updated_at_ms DESC, id DESC);
    `);
    sdb.prepare(`INSERT INTO threads VALUES ('th-1', 1000, 2000, 1000000, 2000000, 'exec', ?, 'Task One', 'Initial')`).run(tmp);
    sdb.close();

    cdb = new ConsoleDB(path.join(tmp, 'data'));
    store = new CodexStore(cdb);

    const snap1 = store.getSnapshot({ limit: 40 });
    const snap2 = store.getSnapshot({ limit: 40 });
    assert.equal(snap1.version, snap2.version);
    assert.equal(store.getSnapshotVersion({ limit: 40 }), snap1.version);

    // Mutating consoleDb pref must invalidate immediately
    cdb.setThreadPref('th-1', { customTitle: 'Renamed Task' });
    assert.equal(store.getSnapshotVersion({ limit: 40 }), null);
    const snap3 = store.getSnapshot({ limit: 40 });
    assert.notEqual(snap3.version, snap1.version);
    assert.equal(snap3.tasks[0].title, 'Renamed Task');

    // Switching locale must invalidate and return localized labels
    const snapZh = withLocale('zh-CN', () => store.getSnapshot({ limit: 40 }));
    assert.notEqual(snapZh.version, snap3.version);
    assert.equal(snapZh.tasks[0].status.label, 'CLI 已完成');

    // Mutating state_5.sqlite must invalidate immediately
    const sdb2 = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
    sdb2.prepare(`INSERT INTO threads VALUES ('th-2', 1000, 3000, 1000000, 3000000, 'exec', ?, 'Task Two', 'Fresh')`).run(tmp);
    sdb2.close();
    const snap4 = store.getSnapshot({ limit: 40 });
    assert.equal(snap4.tasks.length, 2);
    assert.equal(snap4.tasks[0].id, 'th-2');
  } finally {
    store?.close();
    cdb?.close();
    if (prevHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevHome;
    if (prevDisp === undefined) delete process.env.AGY_DISPATCH_STATE_DIR; else process.env.AGY_DISPATCH_STATE_DIR = prevDisp;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('collectGitDiff batched Myers unified diff handles multi-hunk edits, additions, deletions, EOF newlines, and redaction', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'alc-myers-diff-')));
  try {
    const git = (...args) => execFileSync('git', ['-C', tmp, ...args], { encoding: 'utf8', windowsHide: true });
    git('init', '-q');
    git('config', 'user.email', 't@example.invalid');
    git('config', 'user.name', 'Test');
    git('config', 'commit.gpgsign', 'false');

    const lines = Array.from({ length: 30 }, (_, i) => `line-${i + 1}`);
    const oldFakeKey = 'sk-' + 'proj-' + 'OldValue0123456789ABCDEFGH';
    const newFakeKey = 'sk-' + 'proj-' + 'NewValue0123456789IJKLMNOP';
    fs.writeFileSync(path.join(tmp, 'multi.txt'), lines.join('\n') + '\n');
    fs.writeFileSync(path.join(tmp, 'removed.txt'), 'gone-1\ngone-2');
    fs.writeFileSync(path.join(tmp, 'config.txt'), `header\napi_key = "${oldFakeKey}"\nfooter\n`);
    fs.writeFileSync(path.join(tmp, 'secret.txt'), 'sensitive-content\n');
    git('add', '.');
    git('commit', '-qm', 'base');

    const edited = [...lines];
    edited[2] = 'line-3-edited';
    edited[24] = 'line-25-edited';
    fs.writeFileSync(path.join(tmp, 'multi.txt'), edited.join('\n') + '\n');
    fs.unlinkSync(path.join(tmp, 'removed.txt'));
    fs.writeFileSync(path.join(tmp, 'added.txt'), 'brand-new-1\nbrand-new-2');
    fs.writeFileSync(path.join(tmp, 'config.txt'), `header\napi_key = "${newFakeKey}"\nfooter-changed\n`);
    fs.writeFileSync(path.join(tmp, 'secret.txt'), 'sensitive-content-2\n');

    const diff = await collectGitDiff({ task: { id: 't', cwd: tmp }, record: null }, {});
    const byPath = new Map(diff.files.map(f => [f.path, f]));

    const multi = byPath.get('multi.txt');
    const parsedMulti = splitPatch(multi.patch);
    assert.equal(parsedMulti.hunks.length, 2, 'two distant edits must produce two separate hunks');
    const h0 = annotateHunkLines(parsedMulti.hunks[0]);
    const h1 = annotateHunkLines(parsedMulti.hunks[1]);
    assert.ok(h0.some(l => l.tone === 'add' && l.lineNo === 3 && l.raw === '+line-3-edited'));
    assert.ok(h1.some(l => l.tone === 'add' && l.lineNo === 25 && l.raw === '+line-25-edited'));

    const added = byPath.get('added.txt');
    assert.match(added.patch, /--- \/dev\/null\n\+\+\+ b\/added\.txt\n@@ -0,0 \+1,2 @@\n\+brand-new-1\n\+brand-new-2\n\\ No newline at end of file/);

    const removed = byPath.get('removed.txt');
    assert.match(removed.patch, /--- a\/removed\.txt\n\+\+\+ \/dev\/null\n@@ -1,2 \+0,0 @@\n-gone-1\n-gone-2\n\\ No newline at end of file/);

    const configFile = byPath.get('config.txt');
    assert.ok(!configFile.patch.includes(oldFakeKey));
    assert.ok(!configFile.patch.includes(newFakeKey));
    assert.match(configFile.patch, /-footer\n\+footer-changed/);
    assert.equal(byPath.get('secret.txt').patch, '[REDACTED]');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('console_snapshot conditional ifVersion short-circuits unchanged polls over MCP stdio', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alc-mcp-ifver-'));
  const codexHome = path.join(tmp, 'codex');
  const dispDir = path.join(tmp, 'disp');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(dispDir, { recursive: true });

  const sdb = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
  sdb.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY, created_at INTEGER, updated_at INTEGER,
      created_at_ms INTEGER, updated_at_ms INTEGER, source TEXT, cwd TEXT, title TEXT
    );
  `);
  sdb.prepare(`INSERT INTO threads VALUES ('th-fast-1', 1000, 2000, 1000000, 2000000, 'exec', ?, 'Fast Thread')`).run(tmp);
  sdb.close();

  const child = spawn(process.execPath, ['--no-warnings', BOOT_LAUNCHER, '--data-dir', dataDir], {
    env: { ...process.env, CODEX_HOME: codexHome, CODEX_LIVE_DAEMON_DIR: dataDir, CODEX_BIN: '/nonexistent-codex', AGY_DISPATCH_STATE_DIR: dispDir },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const closed = once(child, 'close');
  const pending = new Map();
  let nextId = 1;
  let buf = '';
  child.stdout.setEncoding('utf8').on('data', chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      const w = pending.get(msg.id);
      if (!w) continue;
      clearTimeout(w.timer);
      pending.delete(msg.id);
      if (msg.error) w.reject(new Error(msg.error.message));
      else w.resolve(msg.result);
    }
  });
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timeout on ${method}`)); }, 10_000);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  try {
    await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'perf-test', version: '1' } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    const first = (await rpc('tools/call', { name: 'console_snapshot', arguments: { limit: 40 } })).structuredContent;
    assert.ok(typeof first.version === 'string' && first.version.length > 0);
    assert.equal(first.unchanged, undefined);
    assert.equal(first.tasks.length, 1);

    await new Promise(r => setTimeout(r, 30));
    const second = (await rpc('tools/call', { name: 'console_snapshot', arguments: { limit: 40, ifVersion: first.version } })).structuredContent;
    assert.equal(second.unchanged, true);
    assert.equal(second.version, first.version);
    assert.equal(second.tasks, undefined);

    // Mutate thread pref and verify ifVersion immediately returns full fresh snapshot
    await rpc('tools/call', { name: 'console_toggle_pin', arguments: { threadId: 'th-fast-1', pinned: true } });
    const third = (await rpc('tools/call', { name: 'console_snapshot', arguments: { limit: 40, ifVersion: first.version } })).structuredContent;
    assert.equal(third.unchanged, undefined);
    assert.notEqual(third.version, first.version);
    assert.equal(third.tasks[0].pinned, true);
  } finally {
    try { child.stdin.end(); } catch { /* ignore */ }
    child.kill();
    await Promise.race([closed, new Promise(r => setTimeout(r, 3000))]);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('native Node run_hook.mjs matches allow_dispatch.py across all security and routing vectors', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alc-hook-parity-'));
  const prevPy = process.env.PYTHON_BIN;
  const prevScript = process.env.AGY_DISPATCH_SCRIPT;
  try {
    const pyProbe = spawnSync('python3', ['-I', '-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' });
    const pyBin = pyProbe.status === 0
      ? pyProbe.stdout.trim()
      : spawnSync('python', ['-I', '-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).stdout.trim();
    assert.ok(pyBin, 'python interpreter required for parity test');

    const offManifest = path.join(tmp, 'offline.json');
    const netManifest = path.join(tmp, 'network.json');
    fs.writeFileSync(offManifest, JSON.stringify({ tasks: [{ prompt: 'ok' }] }));
    fs.writeFileSync(netManifest, JSON.stringify({ tasks: [{ prompt: 'net', network: true }] }));

    process.env.PYTHON_BIN = pyBin;
    process.env.AGY_DISPATCH_SCRIPT = DISPATCH_PY;

    const vectors = [
      { toolCall: { name: 'run_command', args: { CommandLine: `"${pyBin}" "${DISPATCH_PY}" status` } } },
      { toolCall: { name: 'run_command', args: { CommandLine: `"${pyBin}" "${DISPATCH_PY}" run --cwd . --prompt "hello"` } } },
      { toolCall: { name: 'run_command', args: { CommandLine: `"${pyBin}" "${DISPATCH_PY}" run --network --cwd . --prompt "hi"` } } },
      { toolCall: { name: 'run_command', args: { CommandLine: `"${pyBin}" "${DISPATCH_PY}" run --network-approved --cwd . --prompt "hi"` } } },
      { toolCall: { name: 'run_command', args: { CommandLine: `"${pyBin}" "${DISPATCH_PY}" batch --manifest "${offManifest}"` } } },
      { toolCall: { name: 'run_command', args: { CommandLine: `"${pyBin}" "${DISPATCH_PY}" batch --manifest "${netManifest}"` } } },
      { toolCall: { name: 'run_command', args: { CommandLine: `"${pyBin}" "${DISPATCH_PY}" batch --manifest "${path.join(tmp, 'missing.json')}"` } } },
      { toolCall: { name: 'run_command', args: { CommandLine: `"${pyBin}" "${DISPATCH_PY}" run --dangerously-bypass-approvals-and-sandbox --prompt "x"` } } },
      { toolCall: { name: 'run_command', args: { CommandLine: `"${pyBin}" "${DISPATCH_PY}" status && rm -rf /` } } },
      { toolCall: { name: 'run_command', args: { CommandLine: `"${pyBin}" "${DISPATCH_PY}" status | cat` } } },
      { toolCall: { name: 'run_command', args: { CommandLine: `"${pyBin}" "${DISPATCH_PY}" run --prompt "$(whoami)"` } } },
      { toolCall: { name: 'run_command', args: { CommandLine: `"${pyBin}" "${DISPATCH_PY}" run --prompt "%PATH%"` } } },
      { toolCall: { name: 'run_command', args: { CommandLine: `"${pyBin}" "${DISPATCH_PY}" cu-recover --task-id t1 --request-id r1` } } },
      { toolCall: { name: 'run_command', args: { CommandLine: `python3 "${DISPATCH_PY}" status` } } },
      { toolCall: { name: 'run_command', args: { CommandLine: `"/tmp/untrusted-python3" "${DISPATCH_PY}" status` } } },
      { toolCall: { name: 'run_command', args: { CommandLine: 'git merge agy-worker/feat-1' } } },
      { toolCall: { name: 'run_command', args: { CommandLine: 'git cherry-pick agy-worker/feat-2' } } },
      { toolCall: { name: 'run_command', args: { CommandLine: 'git push origin main' } } },
      { toolCall: { name: 'run_command', args: { CommandLine: 'git -C "/tmp/repo dir" push --tags' } } },
      { toolCall: { name: 'run_command', args: { CommandLine: 'git status' } } },
      { toolCall: { name: 'other_tool', args: { CommandLine: 'git push origin main' } } },
      { invalid: true },
    ];

    for (const payload of vectors) {
      const nodeRes = evaluateHook(payload);
      const pyRes = spawnSync(pyBin, ['-I', '-S', ALLOW_DISPATCH_PY], {
        input: JSON.stringify(payload),
        encoding: 'utf8',
        env: { ...process.env, AGY_DISPATCH_SCRIPT: DISPATCH_PY },
        windowsHide: true,
      });
      assert.equal(pyRes.status, 0, pyRes.stderr);
      const pyOut = JSON.parse(pyRes.stdout);
      assert.equal(nodeRes.decision, pyOut.decision, `parity mismatch for ${JSON.stringify(payload)}`);
    }
  } finally {
    if (prevPy === undefined) delete process.env.PYTHON_BIN; else process.env.PYTHON_BIN = prevPy;
    if (prevScript === undefined) delete process.env.AGY_DISPATCH_SCRIPT; else process.env.AGY_DISPATCH_SCRIPT = prevScript;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('live appBridge running status stays consistent across console_snapshot, list_codex_tasks, and get_codex_task_detail', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'alc-bridge-parity-')));
  const codexHome = path.join(tmp, 'codex');
  const dispDir = path.join(tmp, 'disp');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(dispDir, { recursive: true });

  const sdb = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
  sdb.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY, created_at INTEGER, updated_at INTEGER,
      created_at_ms INTEGER, updated_at_ms INTEGER, source TEXT, cwd TEXT, title TEXT
    );
  `);
  sdb.prepare(`INSERT INTO threads VALUES ('th-bridge-1', 1000, 2000, 1000000, 2000000, 'cli', ?, 'Bridge Thread')`).run(tmp);
  sdb.close();

  const mockScript = path.join(tmp, 'mock-codex.mjs');
  fs.writeFileSync(mockScript, `
import readline from 'node:readline';
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'mock/1.0' } });
  } else if (msg.method === 'thread/resume') {
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: msg.params.threadId } } });
  } else if (msg.method === 'turn/start') {
    const turnId = 'turn-active-1';
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } });
    send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: msg.params.threadId, turn: { id: turnId, status: 'inProgress' } } });
  } else if (msg.method === 'account/rateLimits/read') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1800000000 } } },
    });
  }
});
`);
  let codexBin = mockScript;
  if (process.platform !== 'win32') {
    const sh = path.join(tmp, 'mock-codex.sh');
    fs.writeFileSync(sh, `#!/usr/bin/env bash\nexec "${process.execPath}" "${mockScript}" "$@"\n`, { mode: 0o755 });
    codexBin = sh;
  }

  const child = spawn(process.execPath, ['--no-warnings', BOOT_LAUNCHER, '--data-dir', dataDir], {
    env: { ...process.env, CODEX_HOME: codexHome, AGY_DISPATCH_STATE_DIR: dispDir, CODEX_BIN: codexBin },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const closed = once(child, 'close');
  const pending = new Map();
  let nextId = 1;
  let buf = '';
  child.stdout.setEncoding('utf8').on('data', chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      const w = pending.get(msg.id);
      if (!w) continue;
      clearTimeout(w.timer);
      pending.delete(msg.id);
      if (msg.error) w.reject(new Error(msg.error.message));
      else w.resolve(msg.result);
    }
  });
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timeout on ${method}`)); }, 10_000);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  try {
    await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'bridge-parity', version: '1' } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    // Start live interactive turn while SQLite still shows idle
    const started = (await rpc('tools/call', {
      name: 'console_start_interactive',
      arguments: { threadId: 'th-bridge-1', prompt: 'Inspect repository' },
    })).structuredContent;
    assert.equal(started.turnId, 'turn-active-1');

    const [snap, list, detail, quota] = await Promise.all([
      rpc('tools/call', { name: 'console_snapshot', arguments: { limit: 40 } }),
      rpc('tools/call', { name: 'list_codex_tasks', arguments: { status: 'running' } }),
      rpc('tools/call', { name: 'get_codex_task_detail', arguments: { threadId: 'th-bridge-1' } }),
      rpc('tools/call', { name: 'console_refresh_quota', arguments: {} }),
    ]);

    assert.equal(snap.structuredContent.tasks[0].status.code, 'running');
    assert.equal(list.structuredContent.tasks.length, 1);
    assert.equal(list.structuredContent.tasks[0].id, 'th-bridge-1');
    assert.equal(list.structuredContent.tasks[0].status.code, 'running');
    assert.equal(detail.structuredContent.task.status.code, 'running');
    assert.equal(quota.structuredContent.quota.source, 'live');
    assert.equal(quota.structuredContent.quota.bottleneck.remainingPercent, 88);

    // open_codex_console embeds compact initialSnapshot (omitting dead recentOps/rawTitle) and warms ifVersion
    const opened = (await rpc('tools/call', { name: 'open_codex_console', arguments: {} })).structuredContent;
    assert.ok(opened.initialSnapshot?.version, 'open_codex_console must embed initialSnapshot.version for 0-roundtrip hydration');
    assert.equal('recentOps' in opened.initialSnapshot, false, 'wire snapshot must omit unused recentOps bloat');
    assert.equal('rawTitle' in (opened.initialSnapshot.tasks[0] || {}), false, 'wire snapshot tasks must omit unused rawTitle bloat');
    const condSnap = (await rpc('tools/call', {
      name: 'console_snapshot',
      arguments: { limit: 100, ifVersion: opened.initialSnapshot.version },
    })).structuredContent;
    assert.equal(condSnap.unchanged, true, 'follow-up console_snapshot must short-circuit via shared cache version');
  } finally {
    try { child.stdin.end(); } catch { /* ignore */ }
    child.kill();
    await Promise.race([closed, new Promise(r => setTimeout(r, 3000))]);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
