import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { z } from 'zod';
import {
  CuError, capability, cuToolError, dispatchGrant, dispatchRevoke, hostTools, id, operatorConfirmation,
  parseToolArgs, registerCuTools, target, workerTools,
} from './cu-contract.mjs';
import { dispatchTaskReader, dispatchTaskResolver, recoverCuRepair, resumeCuTask, workerEntry } from './cu-dispatch.mjs';
import { CuStore, normalizeTarget } from './cu-store.mjs';

const bindHost = '127.0.0.1';
const maxRequestBytes = 128 * 1024;
const configSchema = z.object({
  port: z.number().int().min(1024).max(65535),
  dispatchToken: capability,
  operatorTokenHash: z.string().regex(/^[0-9a-f]{64}$/),
  workers: z.array(z.object({ taskId: id, changeKey: id, target }).strict()).min(1).max(128),
}).strict();
const tokenHash = token => createHash('sha256').update(token).digest('hex');

function readConfig(file) {
  if (!file) return null;
  try {
    const config = configSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
    const scopes = new Map();
    for (const worker of config.workers) {
      if (scopes.has(worker.taskId)) throw new Error('Duplicate task scope');
      scopes.set(worker.taskId, { ...worker, target: normalizeTarget(worker.target) });
    }
    const dispatchTokenHash = tokenHash(config.dispatchToken);
    if (dispatchTokenHash === config.operatorTokenHash) throw new Error('Dispatcher and operator identities must differ');
    return { ...config, dispatchTokenHash, scopes };
  } catch {
    throw new CuError('config_invalid', 'The private CU Bridge configuration is invalid.');
  }
}

async function readBody(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > maxRequestBytes) throw new CuError('request_too_large', 'The request is too large.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new CuError('invalid_arguments', 'Invalid CU relay request.');
  }
}

function matchesSecret(hash, expected) {
  return hash && timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(expected, 'hex'));
}

function makeRelay(config, authenticate, handle) {
  return http.createServer({ requestTimeout: 15_000, headersTimeout: 5_000 }, async (request, response) => {
    const send = (status, payload) => response.writeHead(status, {
      'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close',
    }).end(JSON.stringify(payload));
    if (request.method !== 'POST' ||
        request.headers.host !== bindHost + ':' + config.port || request.headers.origin ||
        request.headers['content-type'] !== 'application/json') {
      send(404, { code: 'not_found', message: 'Unknown CU relay endpoint.' });
      return;
    }
    const authorization = request.headers.authorization;
    const token = capability.safeParse(authorization?.slice(7));
    const hash = authorization?.startsWith('Bearer ') && token.success ? tokenHash(token.data) : null;
    const role = authenticate(request.url, hash);
    if (!role) {
      send(401, { code: 'unauthorized', message: 'This CU relay operation requires its assigned credential.' });
      return;
    }
    try {
      const body = await readBody(request);
      // The credential can expire or be revoked while the body is arriving.
      if (role !== authenticate(request.url, hash)) {
        send(401, { code: 'unauthorized', message: 'The CU credential is no longer valid.' });
        return;
      }
      send(200, { value: handle(request.url, role, body) });
    } catch (error) {
      send(400, cuToolError(error).structuredContent);
    }
  });
}

const workerEnvelope = z.object({ name: z.string(), args: z.unknown() }).strict();

export function registerCuHost(server, {
  dataDir, env = process.env, now = Date.now, resolveTask = dispatchTaskResolver(env), dispatchRepair = resumeCuTask,
}) {
  const config = readConfig(env.CODEX_CU_CONFIG);
  const readTask = dispatchTaskReader(env);
  const store = new CuStore(dataDir, taskId => {
    const task = resolveTask(taskId);
    const scope = config?.scopes.get(taskId);
    if (config && (!scope || JSON.stringify(task.target) !== JSON.stringify(scope.target))) {
      throw new CuError('target_changed', 'The task target no longer matches the host authorization.');
    }
    return task;
  }, now);
  const issued = new Map();
  const tokens = new Map();
  const repairs = new Map();
  let closed = false;
  let started = false;
  let timer;

  function activeRun(taskId, runId) {
    const task = readTask(taskId);
    return task?.status === 'running' && task.cu_run_id === runId && task.isolation === 'worktree' &&
      ['codex', 'auto'].includes(task.backend);
  }

  function revoke(grant) {
    if (grant) tokens.delete(grant.hash);
  }

  function authenticate(route, hash) {
    if (closed || !hash) return null;
    if (route === '/cu/dispatch/grant' || route === '/cu/dispatch/revoke') {
      return matchesSecret(hash, config.dispatchTokenHash) ? 'dispatcher' : null;
    }
    if (route === '/cu/operator/handoff' || route === '/cu/operator/confirm') {
      return matchesSecret(hash, config.operatorTokenHash) ? 'operator' : null;
    }
    if (route !== '/cu/worker') return null;
    const grant = tokens.get(hash);
    if (!grant) return null;
    if (grant.expiresAt <= now() || !activeRun(grant.scope.taskId, grant.runId)) {
      revoke(grant);
      return null;
    }
    return grant;
  }

  function notify(request) {
    server.sendLoggingMessage({
      level: 'info', logger: 'cu-bridge',
      data: { event: 'verification_pending', requestId: request.requestId, taskId: request.taskId },
    }).catch(() => { /* the MCP host may be disconnected */ });
  }

  const relay = config ? makeRelay(config, authenticate, (route, role, body) => {
    if (role === 'operator') {
      return store.handoff(parseToolArgs({ schema: operatorConfirmation }, body), route === '/cu/operator/confirm');
    }
    if (role === 'dispatcher') {
      const granting = route === '/cu/dispatch/grant';
      const args = parseToolArgs({ schema: granting ? dispatchGrant : dispatchRevoke }, body);
      const scope = config.scopes.get(args.taskId);
      const previous = issued.get(args.taskId);
      if (!granting) {
        if (previous?.runId === args.runId) revoke(previous);
        return { revoked: true };
      }
      if (!scope || previous?.runId === args.runId || !activeRun(args.taskId, args.runId)) {
        throw new CuError('grant_denied', 'This managed run is not authorized for a CU worker credential.');
      }
      revoke(previous);
      const token = randomBytes(32).toString('base64url');
      const grant = {
        scope, runId: args.runId, hash: tokenHash(token), expiresAt: now() + args.timeoutSeconds * 1000,
      };
      issued.set(args.taskId, grant);
      tokens.set(grant.hash, grant);
      return { token, target: scope.target, workerEntry, node: process.execPath };
    }
    const envelope = workerEnvelope.safeParse(body);
    if (!envelope.success || !Object.hasOwn(workerTools, envelope.data.name)) {
      throw new CuError('tool_unavailable', 'This endpoint only accepts CU worker tools.');
    }
    const { name, args } = envelope.data;
    const input = parseToolArgs(workerTools[name], args);
    if (name === 'cu_get_status') return store.getStatus(role.scope, input);
    if (name === 'cu_cancel_request') {
      const result = store.cancel(role.scope, input);
      if (result.status === 'cancelled') revoke(role);
      return result;
    }
    const request = store.request(role.scope, input);
    if (request.status === 'pending') notify(request);
    return request;
  }) : null;

  function scheduleRepairs() {
    if (closed || !started || repairs.size) return;
    for (const work of store.interruptedRepairs()) {
      const status = recoverCuRepair(work, env, now());
      if (status) store.finishRepair(work.id, status);
    }
    const work = store.reserveRepair();
    if (!work) return;
    if (!config?.scopes.has(work.taskId)) {
      store.finishRepair(work.requestId, 'not_authorized');
      return;
    }
    let repair;
    try {
      repair = dispatchRepair(work, { port: config.port, token: config.dispatchToken }, env);
    } catch {
      store.finishRepair(work.requestId, 'dispatch_failed');
      return;
    }
    repairs.set(work.runId, repair);
    repair.result.catch(() => 'dispatch_failed').then(status => {
      repairs.delete(work.runId);
      if (!closed) store.finishRepair(work.requestId, status);
    });
  }

  function tick() {
    try { scheduleRepairs(); } catch { /* a transient read error leaves the repair durable */ }
  }

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    process.stdin.off('end', close);
    for (const repair of repairs.values()) repair.stop();
    relay?.close();
    relay?.closeAllConnections();
    tokens.clear();
    issued.clear();
    store.close();
  }

  registerCuTools(server, hostTools, (name, args) => {
    if (name === 'cu_claim_pending') return store.claim(args);
    const result = store.submit(args);
    if (result.repair?.status === 'queued') queueMicrotask(tick);
    return result;
  });

  return {
    async start() {
      if (started || closed) return;
      if (relay) {
        await new Promise((resolve, reject) => {
          relay.once('error', reject);
          relay.listen(config.port, bindHost, () => {
            relay.off('error', reject);
            resolve();
          });
        });
        store.recoverLeases();
        process.stdin.once('end', close);
      }
      started = true;
      timer = setInterval(tick, 1000);
      timer.unref();
      tick();
    },
    close,
  };
}
