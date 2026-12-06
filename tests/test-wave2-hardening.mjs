import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { buildExecEnv, CodexRunner } from '../plugins/codex-console/server/runner.mjs';
import { ConsoleDB, redactSensitiveText } from '../plugins/codex-console/server/console-db.mjs';
import { CodexStore, computeEffectiveStatus, STALE_IN_PROGRESS_MS } from '../plugins/codex-console/server/codex-store.mjs';
import { withLocale } from '../plugins/codex-console/shared/server-messages.mjs';
import { parseNodeVersion, sqliteFlagsForVersion } from '../plugins/codex-console/bin/boot.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const BOOT_LAUNCHER = path.join(ROOT, 'plugins', 'codex-console', 'bin', 'boot.mjs');
const IS_WIN = process.platform === 'win32';

function makeCodexWrapper(tmp, jsBody) {
  const scriptPath = path.join(tmp, `fake-codex-${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(scriptPath, jsBody);
  if (IS_WIN) {
    return scriptPath;
  }
  const shPath = scriptPath.replace(/\.mjs$/, '.sh');
  fs.writeFileSync(shPath, `#!/usr/bin/env bash\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
  return shPath;
}

async function connectMcp(env, dataDir) {
  const child = spawn(process.execPath, ['--no-warnings', BOOT_LAUNCHER, '--data-dir', dataDir], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const closed = once(child, 'close');
  const pending = new Map();
  let nextId = 1;
  let buf = '';
  let stderr = '';

  child.stderr.setEncoding('utf8').on('data', c => { stderr += c; });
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
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timeout on ${method}: ${stderr}`));
    }, 10_000);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  await rpc('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'wave2-test', version: '2.0.0' },
  });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  const call = (name, args = {}) => rpc('tools/call', { name, arguments: args });
  return {
    rpc,
    call,
    async data(name, args = {}) {
      const res = await call(name, args);
      assert.ok(!res.isError, res.content?.[0]?.text || 'tool call error');
      return res.structuredContent;
    },
    async close() {
      try { child.stdin.end(); } catch { /* ignore */ }
      child.kill();
      await Promise.race([closed, new Promise(r => setTimeout(r, 3000))]);
    },
  };
}

function testBootVersionFlagsAndMcpConfig() {
  const mcpConfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugins/codex-console/mcp_config.json'), 'utf8'));
  assert.equal(mcpConfig.mcpServers.codex_console.command, 'node', 'mcp_config.json must not depend on bash');
  assert.ok(mcpConfig.mcpServers.codex_console.args.some(a => a.includes('bin/boot.mjs')));

  assert.deepEqual(sqliteFlagsForVersion(parseNodeVersion('v22.5.0')), ['--no-warnings', '--experimental-sqlite']);
  assert.deepEqual(sqliteFlagsForVersion(parseNodeVersion('v22.12.0')), ['--no-warnings', '--experimental-sqlite']);
  assert.deepEqual(sqliteFlagsForVersion(parseNodeVersion('v22.13.0')), ['--no-warnings']);
  assert.deepEqual(sqliteFlagsForVersion(parseNodeVersion('v24.15.0')), ['--no-warnings']);
  assert.equal(sqliteFlagsForVersion(parseNodeVersion('v20.18.0')), null);
  assert.equal(sqliteFlagsForVersion(parseNodeVersion('v22.4.0')), null);
}

function testHookConfigAndLauncherAndInstallSecurity() {
  const hooksJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugins/codex-auto-router/hooks.json'), 'utf8'));
  const entry = hooksJson['allow-multi-agent-dispatch'];
  assert.equal(entry.enabled, true, 'codex-auto-router hook must be enabled by default');
  const cmd = entry.PreToolUse[0].hooks[0].command;
  assert.ok(!cmd.includes('./hooks/'), 'hooks.json command must not rely on CWD-relative ./hooks/');
  assert.ok(cmd.includes('${PLUGIN_ROOT}'), 'hooks.json command must use ${PLUGIN_ROOT}');

  // Real hook launcher contract test via stdin/stdout
  const runHook = path.join(ROOT, 'plugins/codex-auto-router/hooks/run_hook.mjs');
  const dispatchPath = path.join(ROOT, 'skills/multi-agent-dispatch/scripts/dispatch.py');
  const python = spawnSync('python', ['-I', '-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' });
  assert.equal(python.status, 0, python.stderr);
  const executable = python.stdout.trim();
  const invoke = payload => {
    const res = spawnSync(process.execPath, [runHook], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env: { ...process.env, PYTHON_BIN: executable, AGY_DISPATCH_SCRIPT: dispatchPath },
      windowsHide: true,
    });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };

  assert.equal(
    invoke({ toolCall: { name: 'run_command', args: { CommandLine: 'git push origin main' } } }).decision,
    'force_ask'
  );
  assert.equal(
    invoke({ toolCall: { name: 'run_command', args: { CommandLine: 'git -C "/tmp/my repo" push origin HEAD' } } }).decision,
    'force_ask'
  );
  assert.equal(
    invoke({ toolCall: { name: 'run_command', args: { CommandLine: 'git merge agy-worker/feat-1' } } }).decision,
    'ask'
  );
  assert.equal(
    invoke({ toolCall: { name: 'run_command', args: { CommandLine: `"${executable}" "${dispatchPath}" cu-recover --task-id t1 --request-id r1` } } }).decision,
    'allow'
  );
  assert.equal(
    invoke({ toolCall: { name: 'run_command', args: { CommandLine: `"${executable}" "${dispatchPath}" run --cwd . --prompt "hi"` } } }).decision,
    'allow'
  );
  assert.equal(
    invoke({ toolCall: { name: 'run_command', args: { CommandLine: `"${executable}" "${dispatchPath}" run --network --cwd . --prompt "hi"` } } }).decision,
    'allow'
  );
  assert.equal(
    invoke({ toolCall: { name: 'run_command', args: { CommandLine: `"${executable}" "${dispatchPath}" reply --task-id t1 --answer "use 32"` } } }).decision,
    'allow'
  );
  assert.equal(invoke({ invalid: true }).decision, 'ask');
  assert.equal(invoke({ toolCall: { name: 'run_command', args: { CommandLine: `python "${dispatchPath}" status` } } }).decision, 'ask');

  // Verify install.sh passes CSRF token via stdin (-K -) and never -H argv
  const installSh = fs.readFileSync(path.join(ROOT, 'scripts/install.sh'), 'utf8');
  assert.doesNotMatch(installSh, /-H\s+"x-codeium-csrf-token:/, 'install.sh must not pass CSRF token on curl -H argv');
  assert.match(installSh, /curl\s+-sf\s+-K\s+-/);

  // Verify optional router AGENTS.md aligns with reactive orchestration rules when present
  const agentsPath = path.join(ROOT, 'plugins/codex-auto-router/rules/AGENTS.md');
  if (fs.existsSync(agentsPath)) {
    const agentsMd = fs.readFileSync(agentsPath, 'utf8');
    assert.match(agentsMd, /WaitMsBeforeAsync/);
    assert.match(agentsMd, /waiting_brain/);
    assert.match(agentsMd, /git push/);
  }
}

function testEnvWhitelistAndRedaction() {
  const prev = {
    ANTIGRAVITY_CSRF_TOKEN: process.env.ANTIGRAVITY_CSRF_TOKEN,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    GH_TOKEN: process.env.GH_TOKEN,
    AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
  };
  try {
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-secret-value';
    process.env.OPENAI_API_KEY = 'sk-' + 'proj-' + 'SecretValue0123456789ABCDEF';
    process.env.GH_TOKEN = 'ghp_' + '0123456789abcdef0123456789abcdef0123';
    process.env.AWS_SECRET_ACCESS_KEY = 'aws-secret-value';

    const env = buildExecEnv();
    assert.equal(env.ANTIGRAVITY_CSRF_TOKEN, undefined);
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.GH_TOKEN, undefined);
    assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  const fakeKey = 'sk-' + 'proj-' + 'AbCdEf0123456789GhIjKlMnOpQrSt';
  const fakeGh = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6';
  const scrubbed = redactSensitiveText(`err ${fakeKey} token=${fakeGh} x-codeium-csrf-token: mysecret123`);
  assert.ok(!scrubbed.includes(fakeKey));
  assert.ok(!scrubbed.includes(fakeGh));
  assert.ok(!scrubbed.includes('mysecret123'));
}

function testSchemaDetectionAndOrderingStability() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alc-w2-schema-'));
  const prevHome = process.env.CODEX_HOME;
  const prevDisp = process.env.AGY_DISPATCH_STATE_DIR;
  let cdb;
  try {
    const codexHome = path.join(tmp, 'codex');
    fs.mkdirSync(codexHome, { recursive: true });
    process.env.CODEX_HOME = codexHome;
    process.env.AGY_DISPATCH_STATE_DIR = path.join(tmp, 'disp');

    // 1. State DB missing required columns must emit explicit schemaWarning (NOT silent 0 tasks)
    const badDb = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
    badDb.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT)');
    badDb.close();

    cdb = new ConsoleDB(path.join(tmp, 'data'));
    const store = new CodexStore(cdb);
    const snapBad = store.getSnapshot();
    assert.equal(snapBad.connected, false);
    assert.ok(snapBad.schemaWarning, 'missing columns must surface schemaWarning');
    assert.match(snapBad.schemaWarning, /updated_at/);

    // 2. Corrupted SQLite file must surface explicit dbError
    fs.writeFileSync(path.join(codexHome, 'state_5.sqlite'), 'not a sqlite file');
    const snapCorrupt = store.getSnapshot();
    assert.equal(snapCorrupt.connected, false);
    assert.ok(snapCorrupt.dbError, 'corrupted DB must surface dbError');

    // 3. Unified COALESCE(updated_at_ms, updated_at * 1000) ordering & zero fallback (no Date.now() jitter)
    fs.unlinkSync(path.join(codexHome, 'state_5.sqlite'));
    const goodDb = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
    goodDb.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, created_at INTEGER, updated_at INTEGER,
        created_at_ms INTEGER, updated_at_ms INTEGER, source TEXT, cwd TEXT, title TEXT
      );
    `);
    goodDb.prepare(`INSERT INTO threads VALUES ('t-null', NULL, NULL, NULL, NULL, 'exec', '/tmp/a', 'No Timestamp')`).run();
    goodDb.prepare(`INSERT INTO threads VALUES ('t-sec', 1000, 2000, NULL, NULL, 'exec', '/tmp/b', 'Sec Timestamp')`).run();
    goodDb.prepare(`INSERT INTO threads VALUES ('t-ms', 1000, 1500, 1000000, 3000000, 'exec', '/tmp/c', 'Ms Timestamp')`).run();
    goodDb.close();

    const snapGood = store.getSnapshot();
    assert.equal(snapGood.connected, true);
    assert.equal(snapGood.schemaWarning, null);
    assert.equal(snapGood.dbError, null);
    assert.deepEqual(snapGood.tasks.map(t => t.id), ['t-ms', 't-sec', 't-null']);
    assert.equal(snapGood.tasks[2].updatedAtMs, 0, 'missing timestamps must fall back to 0, never Date.now()');
    const goals = new DatabaseSync(store.goalsDbPath);
    goals.exec(`CREATE VIEW thread_goals AS SELECT 't-ms' AS thread_id, json('invalid') AS objective`);
    goals.close();
    const degraded = store.getSnapshot();
    assert.equal(degraded.schemaWarning, null);
    assert.match(degraded.dbError, /goals_1\.sqlite.*malformed JSON/i);
    assert.equal(degraded.connected, false);
    assert.deepEqual(degraded.tasks.map(task => task.id), snapGood.tasks.map(task => task.id));
    assert.throws(() => store.getThreadDetail('t-ms'), /goals_1\.sqlite.*malformed JSON/i);
  } finally {
    if (cdb) cdb.close();
    if (prevHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevHome;
    if (prevDisp === undefined) delete process.env.AGY_DISPATCH_STATE_DIR; else process.env.AGY_DISPATCH_STATE_DIR = prevDisp;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

async function testLeaderExitReleasesSlot() {
  if (IS_WIN) return;
  const runner = new CodexRunner(null);
  const result = await new Promise(resolve => runner._startManagedProcess({
    opId: 'leader-exit', bin: process.execPath, cwd: ROOT, env: buildExecEnv(), timeoutMs: 8000,
    args: ['-e', `const child = require('node:child_process').spawn(process.execPath,
      ['-e', "process.send('ready'); setTimeout(() => console.log('survived'), 3000)"],
      {stdio: ['ignore', 'inherit', 'inherit', 'ipc']});
      child.once('message', () => { console.log('ready'); process.exit(0) })`], onClose: resolve,
  }));
  assert.equal(result.status, 'succeeded', result.errorText);
  assert.equal(result.outputText, 'ready');
  assert.equal(runner.activeOps.size, 0);
}

async function testStopOpTimeoutConcurrencyAndHugeStdout() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alc-w2-proc-'));
  const codexHome = path.join(tmp, 'codex');
  const dispatchDir = path.join(tmp, 'dispatch');
  const pluginData = path.join(tmp, 'data');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(dispatchDir, { recursive: true });

  // Create minimal state_5.sqlite with one thread
  const sdb = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
  sdb.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY, created_at INTEGER, updated_at INTEGER,
      created_at_ms INTEGER, updated_at_ms INTEGER, source TEXT, cwd TEXT, title TEXT
    );
  `);
  sdb.prepare(`INSERT INTO threads VALUES ('01a90000-0000-7000-8000-000000000099', 1000, 2000, 1000000, 2000000, 'exec', ?, 'Long Task')`).run(tmp);
  sdb.close();

  // Fixture codex that sleeps 20s (for stopOp & timeout tests)
  const sleepCodex = makeCodexWrapper(tmp, `setTimeout(() => console.log('done'), 20000);`);

  // Fixture dispatch.py that emits 300KB+ stdout (exceeds 250KB buffer) while writing full JSON to --result-file
  const hugeDispatch = path.join(tmp, 'huge_dispatch.py');
  fs.writeFileSync(hugeDispatch, `import json, pathlib, sys
args = sys.argv[1:]
mode = args[args.index("--prompt") + 1] if "--prompt" in args else ""
if mode == "parse_fail":
    print("not json at all")
    sys.exit(0)
if mode == "sleep":
    import time; time.sleep(20)
    sys.exit(0)
payload = {
    "task_id": "huge-task-1",
    "session_id": "sess-huge-1",
    "branch": "agy-worker/huge-task-1",
    "report": {"status": "completed", "summary": "All 42 checks passed cleanly."}
}
if "--result-file" in args:
    rf = pathlib.Path(args[args.index("--result-file") + 1])
    rf.write_text(json.dumps(payload), encoding="utf-8")
# Emit >300KB of noisy stdout so 250KB stdout cap truncates it
print("X" * 300000)
`);

  let client;
  try {
    const env = {
      ...process.env,
      CODEX_HOME: codexHome,
      CODEX_BIN: sleepCodex,
      AGY_DISPATCH_STATE_DIR: dispatchDir,
      AGY_DISPATCH_SCRIPT: hugeDispatch,
      CODEX_CONSOLE_MAX_CONCURRENT_OPS: '1',
      CODEX_CONSOLE_READONLY_TIMEOUT_MS: '1200',
    };
    client = await connectMcp(env, pluginData);

    // 1. Verify console_stop_op is exposed to model + app
    const tools = (await client.rpc('tools/list')).tools;
    const stopTool = tools.find(t => t.name === 'console_stop_op');
    assert.ok(stopTool, 'console_stop_op must be registered');
    assert.deepEqual(stopTool._meta.ui.visibility, ['model', 'app']);

    // 2. Test manual stop via console_stop_op + concurrency limit enforcement
    const started = await client.data('spawn_codex_worker', { cwd: tmp, prompt: 'sleep' });
    assert.equal(started.op.status, 'running');
    // Second concurrent op must be rejected (maxConcurrentOps = 1)
    const blockedConcurrent = await client.call('spawn_codex_worker', { cwd: tmp, prompt: 'sleep' });
    assert.equal(blockedConcurrent.isError, true);
    assert.match(blockedConcurrent.content[0].text, /Background operation limit reached/);

    const stopRes = await client.data('console_stop_op', { opId: started.op.id });
    assert.equal(stopRes.stopped, true);
    assert.equal(stopRes.op.status, 'stopped');

    // Wait briefly for child close cleanup to release concurrency slot
    await new Promise(r => setTimeout(r, 300));

    // 3. Test 300KB+ stdout truncation -> reads full JSON from --result-file and marks binding COMPLETED (never blocked!)
    const hugeOp = await client.data('spawn_codex_worker', { cwd: tmp, prompt: 'huge', changeKey: 'chg-huge' });
    let op = hugeOp.op;
    for (let i = 0; i < 100 && op.status === 'running'; i++) {
      await new Promise(r => setTimeout(r, 50));
      ({ op } = await client.data('console_get_op', { opId: op.id }));
    }
    assert.equal(op.status, 'succeeded', op.errorText);
    assert.equal(op.meta.reportSource, 'result_file');
    assert.equal(op.meta.sessionId, 'sess-huge-1');
    const hugeBinding = (await client.data('manage_collab_binding', { action: 'list' })).bindings.find(b => b.changeKey === 'chg-huge');
    assert.equal(hugeBinding.status, 'completed', '300KB stdout must NOT misclassify succeeded task as blocked');

    // 4. Test genuine parse failure -> marks binding 'parse_error' (NEVER 'blocked')
    const parseOp = await client.data('spawn_codex_worker', { cwd: tmp, prompt: 'parse_fail', changeKey: 'chg-parse' });
    op = parseOp.op;
    for (let i = 0; i < 100 && op.status === 'running'; i++) {
      await new Promise(r => setTimeout(r, 50));
      ({ op } = await client.data('console_get_op', { opId: op.id }));
    }
    assert.equal(op.status, 'succeeded');
    const parseBinding = (await client.data('manage_collab_binding', { action: 'list' })).bindings.find(b => b.changeKey === 'chg-parse');
    assert.equal(parseBinding.status, 'parse_error', 'parse failure must mark parse_error, not blocked');

    // 5. Test real subprocess timeout (CODEX_CONSOLE_READONLY_TIMEOUT_MS = 1200ms)
    const toOp = await client.data('ask_codex_readonly', { threadId: '01a90000-0000-7000-8000-000000000099', prompt: 'hang' });
    op = toOp.op;
    for (let i = 0; i < 100 && op.status === 'running'; i++) {
      await new Promise(r => setTimeout(r, 100));
      ({ op } = await client.data('console_get_op', { opId: op.id }));
    }
    assert.equal(op.status, 'timed_out', `expected timed_out, got ${op.status}`);
    assert.match(op.errorText, /Execution exceeded 1s/);

    // 6. Verify console_get_op and console_respond_approval are exposed to Model + App (not hidden behind app-only)
    const toolsList = await client.rpc('tools/list', {});
    const getOpTool = toolsList.tools.find(item => item.name === 'console_get_op');
    const respondTool = toolsList.tools.find(item => item.name === 'console_respond_approval');
    assert.ok(getOpTool?._meta?.ui?.visibility?.includes('model'));
    assert.ok(respondTool?._meta?.ui?.visibility?.includes('model'));
  } finally {
    if (client) await client.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

function testStaleInProgressTurnDetection() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alc-w2-stale-'));
  const prevHome = process.env.CODEX_HOME;
  const prevDisp = process.env.AGY_DISPATCH_STATE_DIR;
  let cdb;
  try {
    const codexHome = path.join(tmp, 'codex');
    const dispDir = path.join(tmp, 'disp');
    const lockDir = path.join(codexHome, 'thread-writer-locks');
    fs.mkdirSync(lockDir, { recursive: true });
    fs.mkdirSync(dispDir, { recursive: true });
    process.env.CODEX_HOME = codexHome;
    process.env.AGY_DISPATCH_STATE_DIR = dispDir;

    const nowMs = Date.now();
    const staleMs = nowMs - STALE_IN_PROGRESS_MS - 120_000;
    const staleSec = Math.floor(staleMs / 1000);
    const freshMs = nowMs - 30_000;
    const freshSec = Math.floor(freshMs / 1000);

    // Dead PID that is guaranteed not to exist (use a high unused PID).
    const deadPid = 2_000_000_000;
    fs.writeFileSync(path.join(lockDir, '.coordination.lock'), '');
    fs.writeFileSync(path.join(lockDir, 't-locked-live.lock'), `pid=${process.pid} started_at=${staleSec}\n`);
    fs.writeFileSync(path.join(lockDir, 't-locked-dead.lock'), `pid=${deadPid} started_at=${staleSec}\n`);

    const stateDb = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
    stateDb.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER,
        created_at_ms INTEGER, updated_at_ms INTEGER, source TEXT, cwd TEXT, title TEXT,
        archived INTEGER DEFAULT 0
      );
      CREATE TABLE thread_spawn_edges (
        parent_thread_id TEXT, child_thread_id TEXT, status TEXT
      );
    `);
    const insThread = stateDb.prepare(`
      INSERT INTO threads (id, rollout_path, created_at, updated_at, created_at_ms, updated_at_ms, source, cwd, title, archived)
      VALUES (?, NULL, ?, ?, ?, ?, ?, '/tmp/repo', ?, ?)
    `);
    insThread.run('t-stale-orphan', staleSec, staleSec, staleMs, staleMs, 'exec', 'Stale review', 0);
    insThread.run('t-fresh-live', freshSec, freshSec, freshMs, freshMs, 'exec', 'Fresh review', 0);
    insThread.run('t-locked-live', staleSec, staleSec, staleMs, staleMs, 'exec', 'Long silent command', 0);
    insThread.run('t-locked-dead', staleSec, staleSec, staleMs, staleMs, 'exec', 'Crashed lock', 0);
    insThread.run('t-archived', freshSec, freshSec, freshMs, freshMs, 'exec', 'Archived thread', 1);
    insThread.run('t-explicit-int', freshSec, freshSec, freshMs, freshMs, 'exec', 'Explicitly interrupted', 0);
    insThread.run('t-dispatch-int', freshSec, freshSec, freshMs, freshMs, 'exec', 'Dispatch interrupted', 0);
    insThread.run('t-dispatch-dead', freshSec, freshSec, freshMs, freshMs, 'exec', 'Dispatch dead pid', 0);
    insThread.run('t-child-stale', staleSec, staleSec, staleMs, staleMs, '{"subagent":"review"}', 'Stale child', 0);
    stateDb.prepare(`INSERT INTO thread_spawn_edges VALUES ('t-stale-orphan', 't-child-stale', 'running')`).run();
    stateDb.close();

    const histDb = new DatabaseSync(path.join(codexHome, 'thread_history_1.sqlite'));
    histDb.exec(`
      CREATE TABLE thread_turns (
        thread_id TEXT, turn_id TEXT, rollout_ordinal INTEGER, status TEXT,
        error_json TEXT, started_at INTEGER, completed_at INTEGER, duration_ms INTEGER
      );
      CREATE TABLE thread_items (
        thread_id TEXT, turn_id TEXT, item_id TEXT, rollout_ordinal INTEGER,
        created_at_ms INTEGER, item_type TEXT, item_json TEXT
      );
    `);
    const insTurn = histDb.prepare(`INSERT INTO thread_turns VALUES (?, 'turn-1', 1, ?, NULL, ?, NULL, NULL)`);
    for (const [id, st, started] of [
      ['t-stale-orphan', 'inProgress', staleSec],
      ['t-fresh-live', 'inProgress', freshSec],
      ['t-locked-live', 'inProgress', staleSec],
      ['t-locked-dead', 'inProgress', staleSec],
      ['t-archived', 'inProgress', freshSec],
      ['t-explicit-int', 'interrupted', freshSec],
      ['t-dispatch-int', 'inProgress', freshSec],
      ['t-dispatch-dead', 'inProgress', freshSec],
      ['t-child-stale', 'inProgress', staleSec],
    ]) {
      insTurn.run(id, st, started);
    }
    histDb.prepare(`INSERT INTO thread_items VALUES ('t-stale-orphan', 'turn-1', 'i-1', 1, ?, 'commandExecution', ?)`)
      .run(staleMs, JSON.stringify({ command: 'git diff main', status: 'completed' }));
    histDb.close();

    fs.writeFileSync(path.join(dispDir, 'state.json'), JSON.stringify({
      tasks: {
        'disp-int': { task_id: 'disp-int', backend: 'codex', session_id: 't-dispatch-int', status: 'interrupted' },
        'disp-dead': { task_id: 'disp-dead', backend: 'codex', session_id: 't-dispatch-dead', status: 'running', pid: deadPid },
      },
    }));

    cdb = new ConsoleDB(path.join(tmp, 'data'));
    const store = new CodexStore(cdb);
    const snap = store.getSnapshot();
    const byId = new Map(snap.tasks.map(t => [t.id, t]));

    assert.equal(byId.get('t-stale-orphan').status.code, 'interrupted', 'stale orphan inProgress must not report running');
    assert.equal(byId.get('t-fresh-live').status.code, 'running', 'fresh inProgress must remain running');
    assert.equal(byId.get('t-locked-live').status.code, 'running', 'live writer lock must keep long-running turn active');
    assert.equal(byId.get('t-locked-dead').status.code, 'interrupted', 'dead writer lock PID must not keep stale turn running');
    assert.equal(byId.get('t-archived').status.code, 'archived', 'archived thread must never report running');
    assert.equal(byId.get('t-explicit-int').status.code, 'interrupted', 'explicit interrupted turn must report interrupted');
    assert.equal(byId.get('t-dispatch-int').status.code, 'interrupted', 'interrupted dispatch task must override inProgress turn');
    assert.equal(byId.get('t-dispatch-dead').status.code, 'interrupted', 'dead dispatch PID must downgrade running task to interrupted');
    assert.equal(snap.managedAgents.find(a => a.taskId === 'disp-dead').status, 'interrupted', 'managedAgents must also reflect dead dispatch PID');
    assert.equal(snap.stats.runningCount, 2, 'only genuinely live threads should count toward runningCount');

    const detail = withLocale('zh-CN', () => store.getThreadDetail('t-stale-orphan'));
    assert.equal(detail.task.status.code, 'interrupted');
    assert.equal(detail.task.status.label, '已中断');
    assert.equal(detail.progress.statusCode, 'interrupted');
    assert.equal(detail.progress.statusLabel, '已中断');
    assert.equal(detail.progress.currentAction, null, 'stale interrupted thread must not show a live currentAction');
    assert.equal(detail.childThreads[0].status.code, 'interrupted', 'stale child thread must also report interrupted');

    // Direct unit check: active console op keeps stale turn running
    assert.equal(
      computeEffectiveStatus({
        thread: { updated_at_ms: staleMs },
        latestTurn: { status: 'inProgress', started_at: staleSec },
        hasRunningOp: true,
        nowMs,
      }).code,
      'running'
    );
  } finally {
    if (cdb) cdb.close();
    if (prevHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevHome;
    if (prevDisp === undefined) delete process.env.AGY_DISPATCH_STATE_DIR;
    else process.env.AGY_DISPATCH_STATE_DIR = prevDisp;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function main() {
  testBootVersionFlagsAndMcpConfig();
  testAliasedEntrypoints();
  testHookConfigAndLauncherAndInstallSecurity();
  testEnvWhitelistAndRedaction();
  testSchemaDetectionAndOrderingStability();
  testStaleInProgressTurnDetection();
  await testLeaderExitReleasesSlot();
  await testStopOpTimeoutConcurrencyAndHugeStdout();
  console.log('[PASS] Wave 2 security, process-control, schema, and cross-platform hardening tests passed.');
}

function testAliasedEntrypoints() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alc-entry-'));
  const alias = path.join(tempDir, 'checkout');
  try {
    fs.symlinkSync(ROOT, alias, IS_WIN ? 'junction' : 'dir');
    const boot = path.join(alias, 'plugins/codex-console/bin/boot.mjs');
    const verify = path.join(alias, 'scripts/verify-mcp-handshake.mjs');
    const check = path.join(alias, 'scripts/check-version.mjs');
    for (const [args, expected] of [
      [[fs.realpathSync(verify), boot], /\[PASS\] MCP stdio handshake OK/],
      [[verify, boot], /\[PASS\] MCP stdio handshake OK/],
      [[check], /\[PASS\] All repository versions/],
    ]) {
      const result = spawnSync(process.execPath, args, {
        encoding: 'utf8', timeout: 20000, env: { ...process.env, CODEX_HOME: tempDir },
      });
      assert.equal(result.status, 0, result.stderr || result.error?.message);
      assert.match(result.stdout, expected);
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch(err => {
  console.error('[FAIL]', err);
  process.exitCode = 1;
});
