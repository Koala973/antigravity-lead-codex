#!/usr/bin/env node
/**
 * Shared local bidirectional Codex app-server daemon.
 * Bound strictly to 127.0.0.1 with a 256-bit capability token stored at 0o600
 * in `<dataDir>/live-daemon.json`. Bridges CLI background waiters (`dispatch.py`)
 * and the Antigravity Lead Codex side-pane UI (`server/index.mjs`) onto the
 * same live `codex app-server --stdio` control plane.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { msg } from '../shared/server-messages.mjs';
import { CodexAppServerBridge } from './app-server-bridge.mjs';
import { buildExecEnv, resolveCodexBin } from './runner.mjs';

const BIND_HOST = '127.0.0.1';
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_IDLE_EXIT_MS = Number(process.env.CODEX_LIVE_DAEMON_IDLE_MS || 20 * 60 * 1000);

function parseArgs(argv) {
  let dataDir = process.env.CODEX_CONSOLE_DATA_DIR || path.join(os.homedir(), '.local', 'state', 'codex-console');
  let idleExitMs = DEFAULT_IDLE_EXIT_MS;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--data-dir' && argv[i + 1]) dataDir = argv[++i];
    else if (arg.startsWith('--data-dir=')) dataDir = arg.slice('--data-dir='.length);
    else if (arg === '--idle-ms' && argv[i + 1]) idleExitMs = Number(argv[++i]) || DEFAULT_IDLE_EXIT_MS;
    else if (arg.startsWith('--idle-ms=')) idleExitMs = Number(arg.slice('--idle-ms='.length)) || DEFAULT_IDLE_EXIT_MS;
  }
  return { dataDir: path.resolve(dataDir), idleExitMs };
}

function sha256Hex(text) {
  return createHash('sha256').update(String(text || '')).digest('hex');
}

function safeTokenMatch(provided, expectedHashHex) {
  if (!provided || typeof provided !== 'string') return false;
  const actual = Buffer.from(sha256Hex(provided), 'hex');
  const expected = Buffer.from(expectedHashHex, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      const err = new Error('Request payload exceeds maximum size');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  if (!total) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function writePrivateJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  if (process.platform !== 'win32') {
    try { fs.chmodSync(tmp, 0o600); } catch { /* ignore */ }
  }
  fs.renameSync(tmp, filePath);
}

export async function startLiveDaemonServer({
  dataDir,
  idleExitMs = DEFAULT_IDLE_EXIT_MS,
  codexBinOverride = null,
} = {}) {
  const resolvedDataDir = path.resolve(
    dataDir || process.env.CODEX_CONSOLE_DATA_DIR || path.join(os.homedir(), '.local', 'state', 'codex-console')
  );
  fs.mkdirSync(resolvedDataDir, { recursive: true, mode: 0o700 });
  const infoPath = path.join(resolvedDataDir, 'live-daemon.json');

  const token = randomBytes(32).toString('base64url');
  const tokenHash = sha256Hex(token);
  const effectiveCodexBin = codexBinOverride || resolveCodexBin() || 'codex';
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');

  const bridge = new CodexAppServerBridge({
    getCodexBin: () => effectiveCodexBin,
    consoleDb: null,
    envBuilder: () => buildExecEnv(),
  });

  let lastRequestAtMs = Date.now();
  let closing = false;
  // A turn has no active id yet while its body, thread or initial RPC is pending.
  let inFlightTurns = 0;
  const busy = () => inFlightTurns > 0 || bridge.getActiveCount() > 0;

  const sendJson = (res, status, payload) => {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'close',
    });
    res.end(JSON.stringify(payload));
  };

  const server = http.createServer({ headersTimeout: 10_000 }, async (req, res) => {
    lastRequestAtMs = Date.now();
    if (req.headers.origin) {
      sendJson(res, 403, { ok: false, error: 'Cross-origin requests are forbidden.' });
      return;
    }
    const auth = req.headers.authorization || '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!safeTokenMatch(bearer, tokenHash)) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized live-daemon request.' });
      return;
    }

    const url = new URL(req.url || '/', `http://${BIND_HOST}`);
    if (closing) {
      sendJson(res, 503, { ok: false, error: msg('Live daemon is shutting down.') });
      return;
    }
    const turnRequest = req.method === 'POST' && url.pathname.startsWith('/turn/');
    if (turnRequest) inFlightTurns++;
    try {
      if (req.method === 'GET' && url.pathname === '/health') {
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          codexPid: bridge.getPid(),
          connected: bridge.isConnected(),
          activeCount: bridge.getActiveCount(),
          inFlightTurns,
          revision: bridge.getRevision(),
          codexBin: effectiveCodexBin,
          codexHome,
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/states') {
        const threadId = url.searchParams.get('threadId');
        if (threadId) {
          sendJson(res, 200, {
            ok: true,
            revision: bridge.getRevision(),
            codexPid: bridge.getPid(),
            state: bridge.getThreadBridgeState(threadId),
          });
        } else {
          sendJson(res, 200, {
            ok: true,
            revision: bridge.getRevision(),
            codexPid: bridge.getPid(),
            activeCount: bridge.getActiveCount(),
            states: bridge.getAllBridgeStates(),
          });
        }
        return;
      }

      if (req.method === 'POST') {
        const body = await readJsonBody(req);

        if (url.pathname === '/ensure') {
          await bridge.ensureConnected();
          sendJson(res, 200, {
            ok: true,
            codexPid: bridge.getPid(),
            connected: bridge.isConnected(),
          });
          return;
        }

        if (url.pathname === '/turn/start') {
          const started = await bridge.startOrResumeInteractiveTurn({
            threadId: body.threadId || null,
            cwd: body.cwd || null,
            prompt: body.prompt || '',
            model: body.model || '',
            effort: body.effort || '',
            serviceTier: body.serviceTier || '',
            approvalPolicy: body.approvalPolicy || 'on-request',
            sandbox: body.sandbox || 'workspace-write',
            networkAccess: body.networkAccess !== false,
            developerInstructions: body.developerInstructions || null,
            enableAskBrain: body.enableAskBrain !== false,
            autoApproveRoutine: Boolean(body.autoApproveRoutine),
            outputSchema: body.outputSchema || null,
          });
          sendJson(res, 200, { ok: true, ...started });
          return;
        }

        if (url.pathname === '/turn/wait') {
          const settled = await bridge.waitForTurnSettlement({
            threadId: body.threadId,
            timeoutMs: Math.min(30_000, Math.max(200, Number(body.timeoutMs) || 5_000)),
            idleTimeoutMs: Number(body.idleTimeoutMs) || 0,
            interruptOnTimeout: Boolean(body.interruptOnTimeout),
          });
          const ev = bridge.getThreadEvents(body.threadId, Number(body.afterSeq) || 0);
          sendJson(res, 200, {
            ok: true,
            ...settled,
            events: ev.events,
            nextSeq: ev.nextSeq,
            codexPid: ev.pid,
          });
          return;
        }

        if (url.pathname === '/turn/events') {
          const ev = bridge.getThreadEvents(body.threadId, Number(body.afterSeq) || 0);
          const st = bridge.getThreadBridgeState(body.threadId);
          sendJson(res, 200, {
            ok: true,
            ...ev,
            state: st,
          });
          return;
        }

        if (url.pathname === '/turn/respond') {
          const responded = await bridge.respondApproval({
            threadId: body.threadId,
            requestId: body.requestId || 'latest',
            decision: body.decision || 'accept',
            answers: body.answers || null,
            answer: body.answer ?? null,
            scope: body.scope || 'turn',
          });
          sendJson(res, 200, { ok: true, ...responded });
          return;
        }

        if (url.pathname === '/turn/steer') {
          const steered = await bridge.steerActiveTurn({
            threadId: body.threadId,
            input: body.input || body.message || '',
          });
          sendJson(res, 200, { ok: true, ...steered });
          return;
        }

        if (url.pathname === '/turn/interrupt') {
          const interrupted = await bridge.interruptTurn({
            threadId: body.threadId,
          });
          sendJson(res, 200, { ok: true, ...interrupted });
          return;
        }

        if (url.pathname === '/quota') {
          const rateLimits = await bridge.queryRateLimits(Number(body.timeoutMs) || 5500);
          sendJson(res, 200, { ok: true, rateLimits });
          return;
        }

        if (url.pathname === '/shutdown') {
          // Recheck after reading the body. A new turn may have arrived since /health.
          const stopping = !busy();
          sendJson(res, 200, { ok: true, stopping });
          if (stopping) shutdown();
          return;
        }
      }

      sendJson(res, 404, { ok: false, error: `Unknown endpoint: ${req.method} ${url.pathname}` });
    } catch (err) {
      sendJson(res, err.statusCode || 400, {
        ok: false,
        code: err.code || 'daemon_error',
        error: err.displayMessage || err.message || String(err),
      });
    } finally {
      if (turnRequest) inFlightTurns--;
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, BIND_HOST, resolve);
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  const metadata = {
    pid: process.pid,
    port,
    host: BIND_HOST,
    token,
    codexBin: effectiveCodexBin,
    codexHome,
    startedAtMs: Date.now(),
  };
  writePrivateJson(infoPath, metadata);

  const idleTimer = idleExitMs > 0
    ? setInterval(() => {
        if (closing) return;
        if (busy()) {
          lastRequestAtMs = Date.now();
          return;
        }
        if (Date.now() - lastRequestAtMs >= idleExitMs) {
          shutdown();
        }
      }, Math.min(15_000, Math.max(1000, Math.floor(idleExitMs / 4))))
    : null;
  idleTimer?.unref?.();

  function shutdown() {
    if (closing) return;
    closing = true;
    if (idleTimer) clearInterval(idleTimer);
    try {
      const current = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
      if (current?.pid === process.pid && current?.port === port) {
        fs.unlinkSync(infoPath);
      }
    } catch { /* ignore */ }
    try { bridge.shutdownAll(); } catch { /* ignore */ }
    try { server.close(); } catch { /* ignore */ }
  }

  return {
    port,
    token,
    infoPath,
    bridge,
    shutdown,
  };
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (invokedDirectly) {
  const opts = parseArgs(process.argv.slice(2));
  startLiveDaemonServer(opts).then(({ shutdown }) => {
    process.on('SIGINT', () => { shutdown(); process.exit(0); });
    process.on('SIGTERM', () => { shutdown(); process.exit(0); });
    process.on('exit', () => { shutdown(); });
  }).catch(err => {
    console.error('[codex-live-daemon] fatal:', err?.message || err);
    process.exit(1);
  });
}
