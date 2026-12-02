import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { CodexAppServerBridge } from '../plugins/codex-console/server/app-server-bridge.mjs';
import { ConsoleDB } from '../plugins/codex-console/server/console-db.mjs';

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
