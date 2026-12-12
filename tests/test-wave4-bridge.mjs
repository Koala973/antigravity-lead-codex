import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { CodexAppServerBridge } from '../plugins/codex-console/server/app-server-bridge.mjs';
import { SharedLiveAppBridge } from '../plugins/codex-console/server/live-client.mjs';
import { startLiveDaemonServer } from '../plugins/codex-console/server/live-daemon.mjs';
import { ConsoleDB } from '../plugins/codex-console/server/console-db.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DISPATCH_PY = path.join(ROOT, 'skills/multi-agent-dispatch/scripts/dispatch.py');

function writeMockAppServer(dir) {
  const logFile = path.join(dir, 'rpc-log.jsonl');
  const scriptPath = path.join(dir, 'mock-codex.mjs');
  fs.writeFileSync(scriptPath, `
import fs from 'node:fs';
import readline from 'node:readline';

const logFile = ${JSON.stringify(logFile)};
const log = (obj) => fs.appendFileSync(logFile, JSON.stringify(obj) + '\\n');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

if (process.argv[2] !== 'app-server') {
  console.error('unexpected subcommand');
  process.exit(2);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log(msg);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'mock-codex/0.171.0' } });
    return;
  }
  if (msg.method === 'initialized') return;
  if (msg.method === 'thread/resume') {
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: msg.params.threadId } } });
    return;
  }
  if (msg.method === 'thread/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-new-1' } } });
    return;
  }
  if (msg.method === 'turn/start') {
    const threadId = msg.params.threadId;
    const turnId = 'turn-live-1';
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } });
    send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress' } } });
    send({
      jsonrpc: '2.0',
      method: 'turn/plan/updated',
      params: {
        threadId,
        turnId,
        explanation: 'Stepped plan',
        plan: [
          { step: 'Inspect files', status: 'completed' },
          { step: 'Run tests', status: 'inProgress' },
        ],
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'thread/tokenUsage/updated',
      params: {
        threadId,
        turnId,
        tokenUsage: {
          modelContextWindow: 200000,
          last: { inputTokens: 60000, cachedInputTokens: 48000, outputTokens: 500, reasoningOutputTokens: 100, totalTokens: 60500 },
          total: { inputTokens: 100000, cachedInputTokens: 80000, outputTokens: 1200, reasoningOutputTokens: 300, totalTokens: 101200 },
        },
      },
    });
    // Emit a command approval request and a user-input request
    send({
      jsonrpc: '2.0',
      id: 701,
      method: 'item/commandExecution/requestApproval',
      params: {
        threadId,
        turnId,
        itemId: 'item-cmd-1',
        startedAtMs: Date.now(),
        command: 'npm test',
        cwd: '/repo',
        reason: 'Run unit test suite',
      },
    });
    send({
      jsonrpc: '2.0',
      id: 702,
      method: 'item/tool/requestUserInput',
      params: {
        threadId,
        turnId,
        itemId: 'item-ask-1',
        isBlocking: true,
        questions: [
          { id: 'q1', header: 'Target', question: 'Which mode?', options: [{ label: 'fast', description: 'Quick run' }] },
        ],
      },
    });
    send({
      jsonrpc: '2.0',
      id: 703,
      method: 'execCommandApproval',
      params: {
        threadId,
        turnId,
        itemId: 'item-legacy-1',
        command: 'echo legacy',
        cwd: '/repo',
        reason: 'Legacy command approval mapping check',
      },
    });
    return;
  }
  if (msg.method === 'turn/steer') {
    send({ jsonrpc: '2.0', id: msg.id, result: { turnId: msg.params.expectedTurnId } });
    return;
  }
  if (msg.method === 'turn/interrupt') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: msg.params.turnId, status: 'interrupted' } } });
    return;
  }
  if (msg.id !== undefined && msg.result !== undefined) {
    // Client responded to our server-initiated approval/input request
    return;
  }
});
`);
  return { scriptPath, logFile };
}

test('CodexAppServerBridge replays turn/start, turn/plan/updated, tokenUsage, turn/steer, approvals, userInput, and disconnect cleanup', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wave4-bridge-'));
  const db = new ConsoleDB(path.join(tmp, 'data'));
  const { scriptPath, logFile } = writeMockAppServer(tmp);
  db.setUiPrefs({ defaultModel: 'gpt-5.4-codex', defaultEffort: 'high', fastMode: true });
  const bridge = new CodexAppServerBridge({
    getCodexBin: () => scriptPath,
    consoleDb: db,
    clientVersion: '2.1.0',
  });
  try {
    // 1. Start interactive turn on resumed thread
    const started = await bridge.startOrResumeInteractiveTurn({
      threadId: 'th-1',
      cwd: tmp,
      prompt: 'Fix the failing spec',
      approvalPolicy: 'on-request',
      sandbox: 'workspace-write',
    });
    assert.equal(started.threadId, 'th-1');
    assert.equal(started.turnId, 'turn-live-1');

    // Wait briefly for server notifications & approval requests to be processed
    for (let i = 0; i < 40; i++) {
      const st = bridge.getThreadBridgeState('th-1');
      if (st?.pendingApprovals?.length === 3 && st?.plan && st?.tokenUsage) break;
      await delay(20);
    }

    const state = bridge.getThreadBridgeState('th-1');
    assert.equal(state.connected, true);
    assert.equal(state.activeTurnId, 'turn-live-1');
    assert.equal(state.plan.steps.length, 2);
    assert.equal(state.plan.steps[1].status, 'inProgress');
    assert.equal(state.tokenUsage.contextPercent, 30);
    assert.equal(state.tokenUsage.cacheHitRate, 80);
    assert.equal(state.pendingApprovals.length, 3);
    assert.equal(state.pendingApprovals[0].kind, 'command');
    assert.equal(state.pendingApprovals[0].command, 'npm test');
    assert.equal(state.pendingApprovals[1].kind, 'userInput');
    assert.equal(state.pendingApprovals[2].method, 'execCommandApproval');
    assert.equal(bridge.getActiveCount(), 1);

    // 2. Steer active turn with expectedTurnId
    const steered = await bridge.steerActiveTurn({ threadId: 'th-1', input: 'Focus only on unit tests first' });
    assert.equal(steered.steered, true);
    assert.equal(steered.turnId, 'turn-live-1');

    // 3. Respond to v2 command approval, user input, and legacy execCommandApproval
    const approveRes = await bridge.respondApproval({ threadId: 'th-1', requestId: '701', decision: 'accept' });
    assert.equal(approveRes.responded, true);
    assert.equal(approveRes.liveBridge.pendingApprovals.length, 2);

    const inputRes = await bridge.respondApproval({ threadId: 'th-1', requestId: '702', answers: { q1: 'fast' } });
    assert.equal(inputRes.responded, true);
    assert.equal(inputRes.liveBridge.pendingApprovals.length, 1);

    const legacyRes = await bridge.respondApproval({ threadId: 'th-1', requestId: '703', decision: 'accept' });
    assert.equal(legacyRes.responded, true);
    assert.equal(legacyRes.liveBridge.pendingApprovals.length, 0);

    // Unknown approval ID throws approval_not_found
    await assert.rejects(
      () => bridge.respondApproval({ threadId: 'th-1', requestId: '999', decision: 'accept' }),
      err => err.code === 'approval_not_found',
    );

    // Verify exact JSON-RPC payloads received by mock app-server
    await delay(30);
    const records = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const turnStart = records.find(r => r.method === 'turn/start');
    assert.equal(turnStart.params.model, 'gpt-5.4-codex');
    assert.equal(turnStart.params.effort, 'high');
    assert.equal(turnStart.params.serviceTierForTurn, 'priority');
    const steerReq = records.find(r => r.method === 'turn/steer');
    assert.equal(steerReq.params.expectedTurnId, 'turn-live-1');
    assert.equal(steerReq.params.input[0].text, 'Focus only on unit tests first');
    const cmdResp = records.find(r => r.id === 701 && r.result);
    assert.deepEqual(cmdResp.result, { decision: 'accept' });
    const askResp = records.find(r => r.id === 702 && r.result);
    assert.deepEqual(askResp.result, { answers: { q1: { answers: ['fast'] } } });
    const legacyResp = records.find(r => r.id === 703 && r.result);
    assert.deepEqual(legacyResp.result, { decision: 'approved' });

    // 4. Interrupt turn
    const intRes = await bridge.interruptTurn({ threadId: 'th-1' });
    assert.equal(intRes.interrupted, true);
    assert.equal(bridge.getThreadBridgeState('th-1').activeTurnId, null);
    assert.equal(bridge.getActiveCount(), 0);

    // 5. Unexpected child exit cleans up bridge state cleanly
    bridge.child.kill('SIGKILL');
    for (let i = 0; i < 40 && bridge.child !== null; i++) await delay(20);
    assert.equal(bridge.child, null);
    assert.equal(bridge.getThreadBridgeState('th-1'), null);
    assert.deepEqual(bridge.getAllBridgeStates(), {});
  } finally {
    bridge.shutdownAll();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('daemon refuses a shutdown that races with a turn start or pending interaction', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wave4-switch-'));
  const daemon = await startLiveDaemonServer({ dataDir: tmp, idleExitMs: 0, codexBinOverride: process.execPath });
  const request = async endpoint => {
    const res = await fetch(`http://127.0.0.1:${daemon.port}${endpoint}`, {
      method: endpoint === '/health' ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + daemon.token },
    });
    return res.json();
  };
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.mock.method(daemon.bridge, 'startOrResumeInteractiveTurn', async () => {
    started.resolve();
    await release.promise;
    return { threadId: 'one' };
  });
  let active = 0;
  t.mock.method(daemon.bridge, 'getActiveCount', () => active);
  try {
    assert.equal((await request('/health')).activeCount, 0);
    const turn = request('/turn/start');
    await started.promise;
    try {
      assert.equal((await request('/health')).inFlightTurns, 1);
      assert.equal((await request('/shutdown')).stopping, false);
    } finally {
      release.resolve();
      await turn;
    }
    active = 1;
    assert.equal((await request('/shutdown')).stopping, false);
    assert.ok(fs.existsSync(daemon.infoPath));
    active = 0;
    assert.equal((await request('/shutdown')).stopping, true);
  } finally {
    daemon.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('headless daemon accepts resolved pairs without rechecking a different model catalog', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wave4-catalog-'));
  const previous = process.env.AGY_MODELS_CACHE_FILE;
  const cache = path.join(tmp, 'models.json');
  fs.writeFileSync(cache, JSON.stringify([{ slug: 'gpt-7', supported_efforts: ['high'] }]));
  process.env.AGY_MODELS_CACHE_FILE = cache;
  const bridge = new CodexAppServerBridge({ consoleDb: null });
  t.after(() => {
    if (previous === undefined) delete process.env.AGY_MODELS_CACHE_FILE;
    else process.env.AGY_MODELS_CACHE_FILE = previous;
    bridge.shutdownAll();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  t.mock.method(bridge, 'ensureConnected', async () => {});
  const rpc = t.mock.method(bridge, '_sendRpc', async () => ({ threadId: 'remote', turnId: 'turn' }));
  await bridge.startOrResumeInteractiveTurn({ prompt: 'Edit', model: 'gpt-7', effort: 'persistent' });
  const params = rpc.mock.calls.at(-1).arguments[1];
  assert.equal(params.model, 'gpt-7');
  assert.equal(params.effort, 'persistent');
  await assert.rejects(bridge.startOrResumeInteractiveTurn({ prompt: 'Edit', effort: 'persistent' }),
    /No listed model supports persistent/);
});

test('shared bridge resolves saved effort, explicit auto and compatible models identically before local or remote turns', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wave4-shared-'));
  const cache = path.join(tmp, 'models.json');
  fs.writeFileSync(cache, JSON.stringify([
    { slug: 'gpt-7-astra', supported_efforts: ['high'] },
    { slug: 'gpt-7-sol', supported_efforts: ['medium'] },
    { slug: 'gpt-6.3-astra', supported_efforts: ['persistent'] },
  ]));
  const previous = { ...process.env };
  process.env.AGY_MODELS_CACHE_FILE = cache;
  process.env.CODEX_LIVE_DAEMON_DIR = tmp;
  const db = new ConsoleDB(path.join(tmp, 'data'));
  db.setUiPrefs({ defaultModel: 'gpt-7-sol', defaultEffort: 'persistent', fastMode: true });
  const prefs = t.mock.method(db, 'getUiPrefs');
  const daemon = await startLiveDaemonServer({ dataDir: tmp, idleExitMs: 0, codexBinOverride: process.execPath });
  const shared = new SharedLiveAppBridge({ dataDir: tmp, consoleDb: db });
  t.after(() => {
    for (const key of ['CODEX_LIVE_DAEMON_DIR', 'AGY_MODELS_CACHE_FILE']) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    shared.shutdownAll();
    daemon.shutdown();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const turns = [];
  for (const bridge of [shared.local, daemon.bridge]) {
    t.mock.method(bridge, 'ensureConnected', async () => {});
    t.mock.method(bridge, '_sendRpc', async (method, params) => {
      if (method === 'turn/start') turns.push({ remote: bridge === daemon.bridge, ...params });
      return { threadId: params.threadId, turnId: 'turn' };
    });
  }
  daemon.bridge._ensureSession('remote');
  await shared.syncRemote({ force: true });
  for (const threadId of ['local', 'remote']) {
    for (const [effort, expected, model] of [[undefined, 'persistent', 'gpt-6.3-astra'],
      ['auto', undefined, 'gpt-7-sol'], ['medium', 'medium', 'gpt-7-sol']]) {
      const before = prefs.mock.callCount();
      await shared.startOrResumeInteractiveTurn({ threadId, prompt: 'Edit', effort });
      const sent = turns.at(-1);
      assert.equal(sent.remote, threadId === 'remote');
      assert.equal(sent.effort, expected);
      assert.equal(sent.model, model);
      assert.equal(sent.serviceTierForTurn, 'priority');
      assert.equal(prefs.mock.callCount(), before + 1);
    }
    await assert.rejects(shared.startOrResumeInteractiveTurn({ threadId, prompt: 'Edit', model: 'gpt-7-sol' }),
      /does not support persistent/);
  }
  assert.equal(turns.length, 6);
});

test('dispatch.py run + live-daemon + SharedLiveAppBridge + dispatch.py reply complete full ask_brain wakeup loop', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wave4-e2e-live-')));
  const repoDir = path.join(tmp, 'repo');
  const dispDir = path.join(tmp, 'disp');
  const daemonDir = path.join(dispDir, 'live-daemon');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(dispDir, { recursive: true });

  execFileSync('git', ['-C', repoDir, 'init', '-q', '-b', 'main'], { windowsHide: true });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.invalid'], { windowsHide: true });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { windowsHide: true });
  execFileSync('git', ['-C', repoDir, 'config', 'commit.gpgsign', 'false'], { windowsHide: true });
  execFileSync('git', ['-C', repoDir, 'config', 'core.autocrlf', 'false'], { windowsHide: true });
  fs.writeFileSync(path.join(repoDir, 'pool.js'), 'export const maxPool = 10;\n');
  fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({
    name: 'pool-fixture', scripts: { test: 'node --check pool.js' },
  }));
  execFileSync('git', ['-C', repoDir, 'add', '.'], { windowsHide: true });
  execFileSync('git', ['-C', repoDir, 'commit', '-qm', 'init'], { windowsHide: true });

  const mockCodexJs = path.join(tmp, 'mock-live-codex.mjs');
  fs.writeFileSync(mockCodexJs, `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

if (process.argv.includes('--version')) {
  console.log('codex-cli 0.171.0');
  process.exit(0);
}
if (process.argv[2] !== 'app-server') {
  process.exit(2);
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let activeThread = null;
let activeTurn = null;
let activeCwd = null;

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'mock/0.171.0' } });
    return;
  }
  if (msg.method === 'initialized') return;
  if (msg.method === 'command/exec') {
    const { command, cwd, timeoutMs, sandboxPolicy } = msg.params;
    assert.equal(sandboxPolicy.type, 'workspaceWrite');
    assert.ok(sandboxPolicy.writableRoots.includes(cwd));
    assert.equal(fs.realpathSync(cwd), fs.realpathSync(process.cwd()));
    assert.equal(sandboxPolicy.networkAccess, true);
    assert.ok(timeoutMs > 0 && timeoutMs <= 120000);
    const proc = spawnSync(command[0], command.slice(1), { cwd, timeout: timeoutMs, encoding: 'utf8' });
    send({ jsonrpc: '2.0', id: msg.id, result: {
      exitCode: proc.status, stdout: proc.stdout, stderr: proc.stderr,
    } });
    return;
  }
  if (msg.method === 'thread/start') {
    activeThread = '019-e2e-live-thread';
    activeCwd = msg.params.cwd;
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: activeThread } } });
    return;
  }
  if (msg.method === 'turn/start') {
    activeTurn = 'turn-e2e-1';
    activeCwd = msg.params.cwd || activeCwd;
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: activeTurn, status: 'inProgress' } } });
    send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: activeThread, turn: { id: activeTurn, status: 'inProgress' } } });
    // 1. Routine workspace command approval (should be auto-accepted by autoApproveRoutine!)
    send({
      jsonrpc: '2.0',
      id: 901,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: activeThread, turnId: activeTurn, itemId: 'cmd-1', command: 'npm test', cwd: activeCwd },
    });
    return;
  }
  if (msg.id === 901 && msg.result) {
    // Routine command was auto-accepted! Now call ask_brain dynamic tool to pause & wake Brain
    send({
      jsonrpc: '2.0',
      id: 902,
      method: 'item/tool/call',
      params: {
        threadId: activeThread,
        turnId: activeTurn,
        callId: 'call-ask-1',
        tool: 'ask_brain',
        arguments: {
          question: 'Should maxPool target 32 or 64?',
          context: 'pool.js currently sets maxPool = 10',
          options: ['32', '64'],
        },
      },
    });
    return;
  }
  if (msg.id === 902 && msg.result) {
    const answerText = msg.result.contentItems?.[0]?.text || '32';
    fs.writeFileSync(path.join(activeCwd, 'pool.js'), 'export const maxPool = ' + answerText.trim() + ';\\n');
    const reportJson = JSON.stringify({
      status: 'completed',
      summary: 'Updated maxPool to ' + answerText.trim() + ' after Brain confirmation.',
      files_modified: ['pool.js'],
      commands_run: ['npm test'],
      verification_passed: true,
      risks_or_followups: [],
      notes_for_orchestrator: 'Ready to merge.',
    });
    send({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: { threadId: activeThread, turnId: activeTurn, item: { id: 'msg-1', type: 'agentMessage', text: reportJson } },
    });
    send({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: activeThread, turn: { id: activeTurn, status: 'completed' } },
    });
  }
});
`);

  let codexBin = mockCodexJs;
  if (process.platform !== 'win32') {
    const sh = path.join(tmp, 'mock-live-codex.sh');
    fs.writeFileSync(sh, `#!/usr/bin/env bash\nexec "${process.execPath}" "${mockCodexJs}" "$@"\n`, { mode: 0o755 });
    codexBin = sh;
  }

  const pyProbe = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8', windowsHide: true });
  const pyBin = pyProbe.status === 0
    ? pyProbe.stdout.trim()
    : spawnSync('python', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8', windowsHide: true }).stdout.trim();

  const env = {
    ...process.env,
    AGY_DISPATCH_STATE_DIR: dispDir,
    CODEX_LIVE_DAEMON_DIR: daemonDir,
    CODEX_HOME: path.join(tmp, 'codex-home'),
    CODEX_BIN: codexBin,
    NODE_BIN: process.execPath,
  };

  const prevDaemonEnv = process.env.CODEX_LIVE_DAEMON_DIR;
  process.env.CODEX_LIVE_DAEMON_DIR = daemonDir;
  const sharedBridge = new SharedLiveAppBridge({
    dataDir: daemonDir,
    getCodexBin: () => codexBin,
  });

  try {
    // Step 1: Brain launches dispatch.py run -> pauses on ask_brain and returns waiting_brain
    const runRes = spawnSync(pyBin, [
      DISPATCH_PY, 'run',
      '--cwd', repoDir,
      '--task-id', 'pool-tune',
      '--title', 'Tune connection pool limit',
      '--context', 'Align pool limit with staging database cap.',
      '--files', 'pool.js',
      '--verify', 'npm test',
      '--prompt', 'Update maxPool in pool.js.',
    ], { encoding: 'utf8', env, timeout: 15_000, windowsHide: true });

    assert.equal(runRes.status, 0, runRes.stderr);
    const paused = JSON.parse(runRes.stdout);
    assert.equal(paused.status, 'waiting_brain');
    assert.equal(paused.session_id, '019-e2e-live-thread');
    assert.equal(paused.pending_interactions.length, 1);
    assert.equal(paused.pending_interactions[0].kind, 'askBrain');
    assert.match(paused.pending_interactions[0].question, /32 or 64/);

    // Step 2: Side-pane SharedLiveAppBridge sees the exact paused askBrain interaction live
    await sharedBridge.syncRemote({ force: true });
    const liveState = sharedBridge.getThreadBridgeState('019-e2e-live-thread');
    assert.ok(liveState?.connected);
    assert.equal(liveState.pendingApprovals.length, 1);
    assert.equal(liveState.pendingApprovals[0].kind, 'askBrain');

    // Step 3: Brain answers via dispatch.py reply -> resumes live turn and completes with diff excerpt
    const replyRes = spawnSync(pyBin, [
      DISPATCH_PY, 'reply',
      '--task-id', 'pool-tune',
      '--answer', '32',
    ], { encoding: 'utf8', env: { ...env, CODEX_BIN: process.execPath }, timeout: 15_000, windowsHide: true });

    assert.equal(replyRes.status, 0, replyRes.stderr);
    const completed = JSON.parse(replyRes.stdout);
    assert.equal(completed.status, 'completed');
    assert.equal(completed.report.verification_passed, true);
    assert.equal(completed.verification.executed, true);
    assert.equal(completed.verification.commands[0].exit_code, 0);
    assert.match(completed.verification.commands[0].output_excerpt, /node --check pool.js/);
    assert.match(completed.report.summary, /Updated maxPool to 32/);
    assert.match(completed.git_truth.key_diff_excerpt, /\+export const maxPool = 32;/);
  } finally {
    if (prevDaemonEnv === undefined) delete process.env.CODEX_LIVE_DAEMON_DIR;
    else process.env.CODEX_LIVE_DAEMON_DIR = prevDaemonEnv;
    try {
      const infoFile = path.join(daemonDir, 'live-daemon.json');
      if (fs.existsSync(infoFile)) {
        const info = JSON.parse(fs.readFileSync(infoFile, 'utf8'));
        try { process.kill(info.pid, 'SIGTERM'); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    await delay(150);
    sharedBridge.shutdownAll();
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    } catch { /* best effort on Windows handle release */ }
  }
});
