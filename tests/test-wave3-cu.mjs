import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { CuStore } from '../plugins/codex-console/server/cu-store.mjs';
import { recoverCuRepair } from '../plugins/codex-console/server/cu-dispatch.mjs';
import { samePath } from '../plugins/codex-console/server/path-utils.mjs';
import { resolvePythonBin } from '../plugins/codex-console/server/runner.mjs';

const exec = promisify(execFile);
const self = fileURLToPath(import.meta.url);
const root = path.dirname(path.dirname(self));
const plugin = path.join(root, 'plugins', 'codex-console');
const dispatcher = path.join(root, 'skills', 'multi-agent-dispatch', 'scripts', 'dispatch.py');
const workerEntry = path.join(plugin, 'server', 'cu-worker.mjs');
const require = createRequire(path.join(plugin, 'package.json'));
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const nodeFlags = ['--no-warnings', ...(process.versions.node.startsWith('22.') ? ['--experimental-sqlite'] : [])];
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==';
const sha256 = value => createHash('sha256').update(value).digest('hex');

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true }).trim();
}

function commit(cwd, message) {
  git(cwd, '-c', 'user.name=CU Test', '-c', 'user.email=cu-test@example.invalid', 'commit', '--allow-empty', '-qm', message);
}

async function connect(entry, env = {}, args = []) {
  const client = new Client({ name: 'cu-integration-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [...nodeFlags, entry, ...args], env: { ...process.env, ...env }, stderr: 'inherit',
  });
  try {
    await client.connect(transport, { timeout: 5_000 });
  } catch (error) {
    await transport.close();
    throw error;
  }
  return client;
}

function connectWorker(port, token) {
  return connect(workerEntry, { CODEX_CU_WORKER_PORT: String(port), CODEX_CU_WORKER_TOKEN: token });
}

async function call(client, name, args) {
  const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 5_000 });
  assert.ok(!response.isError, `${name} failed: ${JSON.stringify(response.structuredContent ?? response.content)}`);
  return response.structuredContent;
}

async function rejectCall(client, name, args, code) {
  const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 5_000 });
  assert.equal(response.isError, true, `${name} should have been rejected`);
  if (code) assert.equal(response.structuredContent?.code, code, JSON.stringify(response.structuredContent));
}

// A plan whose second step is a sensitive interaction: the store must convert it to a
// manual step and force a host-side confirmation before the worker may complete.
function plan(headSha, key) {
  return {
    headSha, idempotencyKey: key, targetType: 'browser', baseUrl: 'http://127.0.0.1:4280/',
    steps: [
      { action: 'navigate', path: '/' },
      { action: 'interact', instruction: 'Complete the local login and 2FA.' },
      { action: 'observe', instruction: 'Read the local status label.' },
    ],
    assertions: ['The status label reads Ready.'],
  };
}

// A plan with no sensitive step, used to exercise the plain claim/start lease path.
function simplePlan(headSha, key) {
  return {
    headSha, idempotencyKey: key, targetType: 'browser', baseUrl: 'http://127.0.0.1:4280/',
    steps: [
      { action: 'navigate', path: '/' },
      { action: 'observe', instruction: 'Read the local status label.' },
    ],
    assertions: ['Ready.'],
  };
}

const lease = request => ({ requestId: request.requestId, headSha: request.headSha, leaseToken: request.leaseToken });

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function waitFor(read, timeoutMs = 6_000) {
  const until = Date.now() + timeoutMs;
  do {
    const value = await read();
    if (value) return value;
    await delay(150);
  } while (Date.now() < until);
  assert.fail('Timed out waiting for the CU integration fixture.');
}

function records(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
}

// This file doubles as the fixture "Codex" subprocess when the dispatcher launches a
// managed run. It receives the granted task credential through the environment and
// exercises the real worker MCP path before emitting a blocked structured report.
async function fixtureWorker(configPath, args) {
  const port = process.env.CODEX_CU_WORKER_PORT;
  const token = process.env.CODEX_CU_WORKER_TOKEN;
  assert.deepEqual(Object.keys(process.env).filter(key => key.startsWith('CODEX_CU_')).sort(),
    ['CODEX_CU_WORKER_PORT', 'CODEX_CU_WORKER_TOKEN']);
  const worktree = process.cwd();
  const data = [];
  for await (const line of process.stdin) data.push(line);
  const prompt = Buffer.concat(data).toString('utf8');
  const resuming = args[1] === 'resume';
  if (resuming) commit(worktree, 'fixture repair');
  const head = git(worktree, 'rev-parse', 'HEAD');
  const worker = await connectWorker(port, token);
  try {
    const submission = await call(worker, 'cu_request_verify', plan(head, head));
    assert.equal(submission.status, 'pending');
    fs.appendFileSync(path.join(path.dirname(configPath), 'fixture-worker.jsonl'),
      JSON.stringify({ args, worktree, prompt, requestId: submission.requestId, head, token }) + '\n', { mode: 0o600 });
  } finally {
    await worker.close();
  }
  fs.writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify({
    status: 'blocked', summary: 'blocked_waiting_cu', files_modified: [], commands_run: [],
    verification_passed: true, risks_or_followups: [], notes_for_orchestrator: 'Await local UI verification.',
  }));
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'fixture-session' }));
}

if (process.argv[2] === '--fixture-worker') {
  await fixtureWorker(process.argv[3], process.argv.slice(4));
} else {
  test('CU repair recovery resolves state and worktree filesystem aliases', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-alias-'));
    try {
      const state = path.join(tmp, 'state');
      const worktree = path.join(tmp, 'worktree');
      const stateAlias = path.join(tmp, 'state-alias');
      const worktreeAlias = path.join(tmp, 'worktree-alias');
      const taskId = 'demo';
      const repairId = 'a'.repeat(32);
      const head = 'b'.repeat(40);
      const sessionId = 'fixture-session';
      const run = path.join(state, 'runs', taskId, 'cu-' + repairId);
      fs.mkdirSync(run, { recursive: true });
      fs.mkdirSync(worktree);
      fs.symlinkSync(state, stateAlias, process.platform === 'win32' ? 'junction' : 'dir');
      fs.symlinkSync(worktree, worktreeAlias, process.platform === 'win32' ? 'junction' : 'dir');
      fs.writeFileSync(path.join(state, 'state.json'), JSON.stringify({ tasks: {
        [taskId]: { status: 'blocked', cu_run_id: 'another-run' },
      } }));
      fs.writeFileSync(path.join(run, 'result.json'), JSON.stringify({
        task_id: taskId, cu_run_id: repairId, session_id: sessionId, workdir: worktreeAlias,
        expected_head: head, sandbox: 'workspace-write', network: false, approval_policy: 'never',
        exit_code: 0, report: { status: 'blocked', verification_passed: true },
      }));
      assert.equal(recoverCuRepair({
        task_id: taskId, repair_run_id: repairId, thread_id: sessionId,
        worktree_path: fs.realpathSync.native(worktree), head_sha: head, repair_until: 2_000,
      }, { AGY_DISPATCH_STATE_DIR: stateAlias }, 1_000), 'blocked');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('managed worker credential, tool isolation, operator confirmation and scoped repair rounds converge',
    { timeout: 25_000 }, async t => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-wave3-'));
      const clients = [];
      t.after(async () => {
        try {
          await Promise.all(clients.map(client => client.close()));
        } finally {
          await fs.promises.rm(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
        }
      });
      const dataDir = path.join(tmp, 'console');
      const repo = path.join(tmp, 'fixture repository');
      const stateDir = path.join(tmp, 'dispatch state');
      const configPath = path.join(tmp, 'private-cu.json');
      const fixtureDispatch = path.join(tmp, 'fixture_dispatch.py');
      const trace = path.join(tmp, 'fixture-worker.jsonl');
      fs.mkdirSync(repo);
      git(repo, 'init', '-q');
      commit(repo, 'committed application');

      const dispatchToken = randomBytes(32).toString('base64url');
      const operatorToken = randomBytes(32).toString('base64url');
      const operatorTokenHash = sha256(operatorToken);
      const target = { type: 'browser', origin: 'http://127.0.0.1:4280', paths: ['/'] };
      const config = {
        port: await freePort(), dispatchToken, operatorTokenHash,
        workers: [{ taskId: 'demo', changeKey: 'fixture', target }],
      };
      fs.writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });

      const py = value => JSON.stringify(value);
      fs.writeFileSync(fixtureDispatch, `import importlib.util, sys
spec = importlib.util.spec_from_file_location("cu_dispatch_fixture", ${py(dispatcher)})
dispatch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dispatch)
real_run = dispatch.run_subprocess_with_timeout
dispatch.get_codex_bin = lambda: sys.executable
def fixture_run(cmd, **kwargs):
    return real_run([${py(process.execPath)}, "--no-warnings", ${py(self)}, "--fixture-worker", ${py(configPath)}, *cmd[1:]], **kwargs)
dispatch.run_subprocess_with_timeout = fixture_run
raise SystemExit(dispatch.main())
`);

      const env = {
        ...process.env, CODEX_CU_CONFIG: configPath, AGY_DISPATCH_STATE_DIR: stateDir, AGY_DISPATCH_SCRIPT: fixtureDispatch,
      };

      const host = await connect(path.join(plugin, 'server', 'index.mjs'), env, ['--data-dir', dataDir]);
      clients.push(host);

      const names = async client => (await client.listTools()).tools
        .map(tool => tool.name).filter(name => name.startsWith('cu_')).sort();

      // Tool-list isolation: the host and the worker expose disjoint CU tool sets.
      assert.deepEqual(await names(host), ['cu_claim_pending', 'cu_submit_evidence']);

      const outsider = await connectWorker(config.port, randomBytes(32).toString('base64url'));
      clients.push(outsider);
      assert.deepEqual(await names(outsider), ['cu_cancel_request', 'cu_get_status', 'cu_request_verify']);
      await rejectCall(outsider, 'cu_claim_pending', { action: 'claim' });

      const relay = (token, name, args) => fetch(`http://127.0.0.1:${config.port}/cu/worker`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ name, args }),
      });
      assert.equal((await relay(randomBytes(32).toString('base64url'), 'cu_get_status', { requestId: randomUUID() })).status, 401);

      const operator = (route, body) => fetch(`http://127.0.0.1:${config.port}${route}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${operatorToken}` },
        body: JSON.stringify(body),
      });

      // The dispatcher path grants a short-lived task-scoped worker credential.
      await exec(resolvePythonBin(), [fixtureDispatch, 'run', '--cwd', repo, '--task-id', 'demo',
        '--isolation', 'worktree', '--sandbox', 'workspace-write', '--approval-policy', 'on-request',
        '--network', '--network-approved', '--cu', '--prompt', 'Verify the local interface.'],
        { env: { ...env, CODEX_CU_DISPATCH_PORT: String(config.port), CODEX_CU_DISPATCH_TOKEN: dispatchToken }, windowsHide: true, timeout: 8_000 });

      const [first] = records(trace);
      assert.ok(first, 'The real dispatcher launched the managed worker MCP client.');

      for (let round = 0; round < 3; round++) {
        const [current] = records(trace).slice(round);
        assert.ok(current, `Missing worker request for round ${round + 1}`);
        assert.equal((await relay(current.token, 'cu_get_status', { requestId: current.requestId })).status, 401);

        // Claiming auto-pauses at the sensitive login step before any lease is issued.
        const claimed = await call(host, 'cu_claim_pending', { action: 'claim' });
        assert.ok(claimed.request, 'A pending verification should be claimable.');
        const req = claimed.request;
        assert.equal(req.requestId, current.requestId);
        assert.equal(req.headSha, current.head);
        assert.equal(req.status, 'waiting_user');
        assert.equal(req.waitingStep, 2);
        assert.equal(req.waitingReason, 'login');
        assert.equal(req.leaseToken, null);

        // A caller cannot self-complete: `userCompleted` is not part of the schema, and an
        // unissued receipt is rejected.
        await rejectCall(host, 'cu_claim_pending', {
          action: 'resume_waiting', requestId: req.requestId, headSha: req.headSha, userCompleted: true,
        });
        await rejectCall(host, 'cu_claim_pending', {
          action: 'resume_waiting', requestId: req.requestId, headSha: req.headSha,
          confirmationReceipt: randomBytes(32).toString('base64url'), leaseSeconds: 120,
        }, 'confirmation_invalid');

        // The host-side operator confirms the step through the private relay.
        const confirmRes = await operator('/cu/operator/confirm', { requestId: req.requestId, headSha: req.headSha, step: 2 });
        assert.equal(confirmRes.status, 200);
        const { value: receipt } = await confirmRes.json();
        assert.ok(receipt.confirmationReceipt);

        const resumeArgs = {
          action: 'resume_waiting', requestId: req.requestId, headSha: req.headSha,
          confirmationReceipt: receipt.confirmationReceipt, leaseSeconds: 120,
        };
        const resumed = await call(host, 'cu_claim_pending', resumeArgs);
        assert.equal(resumed.request.status, 'running');
        assert.ok(resumed.request.leaseToken);
        // The receipt is single-use: replaying it is rejected.
        await rejectCall(host, 'cu_claim_pending', resumeArgs, 'state_invalid');

        const l = { requestId: req.requestId, headSha: req.headSha, leaseToken: resumed.request.leaseToken };

        // A passing result requires at least one captured observation.
        await rejectCall(host, 'cu_submit_evidence', { ...l, outcome: 'passed', assertionResults: [true], evidence: [] }, 'evidence_required');

        // Fail with redacted, provenance-bound evidence to queue a scoped repair.
        const resultArgs = { ...l, outcome: 'failed', failedStep: 3, summary: 'Missing Ready label.\npassword=never-export-this',
          evidence: [
            { kind: 'screenshot', requestId: req.requestId, headSha: req.headSha, captureId: resumed.request.captureId,
              capturedAt: resumed.request.captureStartedAt, step: 3, pngBase64: png },
            { kind: 'console_log', requestId: req.requestId, headSha: req.headSha, captureId: resumed.request.captureId,
              capturedAt: resumed.request.captureStartedAt, step: 3, text: 'cookie=session-value' },
          ] };
        const failed = await call(host, 'cu_submit_evidence', resultArgs);
        assert.equal(failed.evidence.length, 2);
        const metadata = JSON.parse(fs.readFileSync(failed.evidence[1].filePath, 'utf8'));
        assert.deepEqual(metadata, { kind: 'console_log', requestId: req.requestId, headSha: req.headSha,
          captureId: resumed.request.captureId, capturedAt: resumed.request.captureStartedAt,
          step: 3, sha256: sha256('cookie=session-value') });
        assert.match(failed.result.summary, /password=\[REDACTED\]/);
        assert.doesNotMatch(JSON.stringify(failed), /never-export-this/);
        assert.equal(failed.repair.status, round < 2 ? 'queued' : 'limit_reached');
        assert.equal(failed.repair.round, round < 2 ? round + 1 : null);

        if (round === 2) break;

        // The repair round commits a new HEAD and requests re-verification through the same dispatcher path.
        const repairStatus = await waitFor(() => {
          const db = new DatabaseSync(path.join(dataDir, 'console.sqlite'), { readOnly: true });
          try {
            const row = db.prepare('SELECT repair_status FROM cu_requests WHERE id = ?').get(req.requestId);
            return ['queued', 'dispatching'].includes(row.repair_status) ? null : row.repair_status;
          } finally {
            db.close();
          }
        });
        assert.equal(repairStatus, 'blocked');
        const next = records(trace)[round + 1];
        assert.ok(next, `Missing worker request for repair ${round + 1}`);
        assert.ok(next.head !== current.head, 'A repair round must commit a new HEAD');
      }

      const runs = records(trace);
      assert.equal(runs.length, 3);
      assert.equal(new Set(runs.map(run => run.token)).size, runs.length);
      for (const run of runs.slice(1)) {
        assert.ok(samePath(run.worktree, first.worktree), `Expected ${run.worktree} to match ${first.worktree}`);
        assert.ok(run.args.includes('sandbox_mode="workspace-write"'), JSON.stringify(run.args));
        assert.ok(run.args.includes('sandbox_workspace_write.network_access=false'));
        assert.ok(run.args.includes('approval_policy="never"'));
        assert.ok(run.args.includes('fixture-session'));
        const report = JSON.parse(run.prompt.split(/\r?\n/)[1]);
        assert.equal(report.failedStep, 3);
        assert.doesNotMatch(run.prompt, /never-export-this|session-value|pngBase64|filePath/);
      }
    });

  test('store enforces provenance, confirmation, HEAD and read-only boundaries', () => {
    const scenario = (sandbox = 'workspace-write') => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-state-'));
      let now = 1_000_000;
      const target = { type: 'browser', origin: 'http://127.0.0.1:4280', paths: ['/'] };
      const task = { taskId: 'demo', threadId: 'thread', cwd: dir, gitDir: path.join(dir, 'git'),
        headSha: '1'.repeat(40), status: 'completed', sandbox, target };
      const state = new CuStore(dir, () => ({ ...task }), () => now);
      return { dir, state, task, headSha: task.headSha, now: () => now, setNow: v => { now = v; } };
    };

    // Sensitive-step auto-pause, one-time confirmation, and evidence provenance.
    {
      const { dir, state, headSha } = scenario();
      try {
        const scope = { taskId: 'demo', changeKey: 'change' };
        const req = state.request(scope, plan(headSha, 'first'));
        const paused = state.claim({ action: 'claim', leaseSeconds: 15 }).request;
        assert.equal(paused.status, 'waiting_user');
        assert.equal(paused.waitingStep, 2);
        assert.equal(paused.waitingReason, 'login');

        assert.throws(() => state.claim({
          action: 'resume_waiting', requestId: req.requestId, headSha,
          confirmationReceipt: randomBytes(32).toString('base64url'), leaseSeconds: 15,
        }), { code: 'confirmation_invalid' });

        const { confirmationReceipt } = state.handoff({ requestId: req.requestId, headSha, step: 2 }, true);
        const running = state.claim({
          action: 'resume_waiting', requestId: req.requestId, headSha, confirmationReceipt, leaseSeconds: 15,
        }).request;
        assert.equal(running.status, 'running');
        assert.ok(running.captureId);
        assert.throws(() => state.claim({
          action: 'resume_waiting', requestId: req.requestId, headSha, confirmationReceipt, leaseSeconds: 15,
        }), { code: 'state_invalid' });

        const l = lease(running);
        assert.throws(() => state.submit({ ...l, outcome: 'passed', assertionResults: [true], evidence: [] }),
          { code: 'evidence_required' });
        assert.throws(() => state.submit({ ...l, outcome: 'failed', failedStep: 3, summary: 'Missing label', evidence: [] }),
          { code: 'evidence_required' });
        assert.throws(() => state.submit({ ...l, outcome: 'passed', assertionResults: [true], evidence: [
          { kind: 'console_log', requestId: req.requestId, headSha, captureId: running.captureId,
            capturedAt: running.captureStartedAt - 1, step: 3, text: 'stale observation' },
        ] }), { code: 'evidence_scope_invalid' });
        assert.throws(() => state.submit({ ...l, outcome: 'passed', assertionResults: [true], evidence: [
          { kind: 'console_log', requestId: req.requestId, headSha, captureId: running.captureId,
            capturedAt: running.captureStartedAt, step: 2, text: 'manual-step evidence' },
        ] }), { code: 'evidence_scope_invalid' });
      } finally {
        state.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // Lease expiry, HEAD drift, cancellation and read-only repair denial.
    {
      const { dir, state, task, setNow } = scenario('read-only');
      try {
        const scope = { taskId: 'demo', changeKey: 'change' };
        const first = state.request(scope, simplePlan(task.headSha, 'first'));
        const claimed = state.claim({ action: 'claim', leaseSeconds: 15 }).request;
        assert.equal(claimed.status, 'claimed');
        setNow(1_000_000 + 15_001);
        assert.throws(() => state.claim({ ...lease(claimed), action: 'start', leaseSeconds: 15 }), { code: 'lease_expired' });
        assert.equal(state.getStatus(scope, { requestId: first.requestId }).status, 'expired');

        const second = state.request(scope, simplePlan(task.headSha, 'second'));
        const secondLease = state.claim({ action: 'claim', leaseSeconds: 120 }).request;
        task.headSha = '2'.repeat(40);
        assert.throws(() => state.claim({ ...lease(secondLease), action: 'start', leaseSeconds: 120 }), { code: 'head_changed' });
        assert.equal(state.getStatus(scope, { requestId: second.requestId }).status, 'expired');

        const third = state.request(scope, simplePlan(task.headSha, 'third'));
        assert.equal(state.cancel(scope, { requestId: third.requestId }).status, 'cancelled');
        assert.equal(state.cancel(scope, { requestId: third.requestId }).status, 'cancelled');

        const fourth = state.request(scope, simplePlan(task.headSha, 'fourth'));
        const authorized = state.claim({ action: 'claim', leaseSeconds: 120 }).request;
        const running = state.claim({ ...lease(authorized), action: 'start', leaseSeconds: 120 }).request;
        const failure = state.submit({ ...lease(running), outcome: 'failed', failedStep: 2, summary: 'Page missing', evidence: [
          { kind: 'dom', requestId: running.requestId, headSha: running.headSha, captureId: running.captureId,
            capturedAt: running.captureStartedAt, step: 2, text: 'Page not found' },
        ] });
        assert.equal(failure.repair.status, 'not_authorized');
        assert.equal(state.reserveRepair(), null);
      } finally {
        state.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // Unsafe targets, idempotency conflicts, HEAD mismatch and cross-task isolation.
    {
      const { dir, state, task, headSha } = scenario();
      try {
        const scope = { taskId: 'demo', changeKey: 'change' };
        assert.throws(() => state.request(scope, { ...plan(headSha, 'u'), baseUrl: 'https://example.org/' }), { code: 'unsafe_target' });
        assert.throws(() => state.request(scope, { ...plan(headSha, 'other-origin'), baseUrl: 'http://127.0.0.1:4281/' }),
          { code: 'unsafe_target' });
        task.target = { type: 'desktop', appId: 'allowed-app' };
        assert.throws(() => state.request(scope, { headSha, idempotencyKey: 'other-app', targetType: 'desktop',
          appId: 'other-app', steps: [{ action: 'observe', instruction: 'Read status.' }], assertions: ['Ready.'] }),
        { code: 'unsafe_target' });
        task.target = { type: 'browser', origin: 'http://127.0.0.1:4280', paths: ['/'] };
        assert.throws(() => state.request(scope, { ...plan('0'.repeat(40), 'h'), idempotencyKey: 'head-mismatch' }), { code: 'head_changed' });

        const req = state.request(scope, plan(headSha, 'k'));
        assert.equal(state.request(scope, plan(headSha, 'k')).requestId, req.requestId);
        assert.throws(() => state.request(scope, { ...plan(headSha, 'k'), assertions: ['Changed'] }), { code: 'idempotency_conflict' });

        assert.throws(() => state.getStatus({ taskId: 'other', changeKey: 'change' }, { requestId: req.requestId }),
          { code: 'request_not_found' });
        assert.throws(() => state.cancel({ taskId: 'other', changeKey: 'change' }, { requestId: req.requestId }),
          { code: 'request_not_found' });
      } finally {
        state.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });
}
