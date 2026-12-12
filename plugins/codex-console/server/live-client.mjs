import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { CodexAppServerBridge } from './app-server-bridge.mjs';
import { consoleError } from '../shared/server-messages.mjs';

const SYNC_TTL_MS = 250;

function candidateDaemonDirs(dataDir) {
  const dirs = [];
  if (process.env.CODEX_LIVE_DAEMON_DIR) {
    dirs.push(path.resolve(process.env.CODEX_LIVE_DAEMON_DIR));
  }
  if (dataDir) {
    dirs.push(path.resolve(dataDir));
  }
  if (!process.env.CODEX_LIVE_DAEMON_DIR) {
    dirs.push(path.join(os.homedir(), '.local', 'state', 'codex-console'));
  }
  return [...new Set(dirs)];
}

function readDaemonInfo(dataDir) {
  for (const dir of candidateDaemonDirs(dataDir)) {
    const infoPath = path.join(dir, 'live-daemon.json');
    try {
      if (!fs.existsSync(infoPath)) continue;
      const parsed = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
      if (parsed && typeof parsed.port === 'number' && typeof parsed.token === 'string') {
        return parsed;
      }
    } catch {
      // Try next candidate directory
    }
  }
  return null;
}

function daemonRequest(info, method, pathname, body = null, timeoutMs = 4500) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port: info.port,
      path: pathname,
      method,
      timeout: timeoutMs,
      headers: {
        Authorization: `Bearer ${info.token}`,
        ...(payload ? {
          'Content-Type': 'application/json',
          'Content-Length': payload.length,
        } : {}),
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          if (res.statusCode >= 200 && res.statusCode < 300 && parsed.ok !== false) {
            resolve(parsed);
          } else {
            const err = consoleError(parsed.code || 'daemon_error', '{0}', parsed.error || `HTTP ${res.statusCode}`);
            reject(err);
          }
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error('live-daemon request timed out'));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export class SharedLiveAppBridge {
  constructor({
    dataDir = null,
    getCodexBin,
    consoleDb = null,
    clientVersion = '2.1.0',
    envBuilder,
  } = {}) {
    this.dataDir = dataDir ? path.resolve(dataDir) : null;
    this.local = new CodexAppServerBridge({
      getCodexBin,
      consoleDb,
      clientVersion,
      envBuilder,
    });
    this._remoteStates = {};
    this._remoteRevision = 0;
    this._lastSyncMs = 0;
    this._syncPromise = null;
  }

  async syncRemote({ force = false } = {}) {
    const info = readDaemonInfo(this.dataDir);
    if (!info) {
      if (Object.keys(this._remoteStates).length > 0) {
        this._remoteStates = {};
        this._remoteRevision += 1;
      }
      return;
    }
    const now = Date.now();
    if (!force && now - this._lastSyncMs < SYNC_TTL_MS) return;
    if (this._syncPromise) return this._syncPromise;

    this._syncPromise = (async () => {
      try {
        const res = await daemonRequest(info, 'GET', '/states', null, 1500);
        this._remoteStates = res.states && typeof res.states === 'object' ? res.states : {};
        this._remoteRevision = Number(res.revision) || 0;
        this._lastSyncMs = Date.now();
      } catch {
        this._remoteStates = {};
      } finally {
        this._syncPromise = null;
      }
    })();

    return this._syncPromise;
  }

  isConnected() {
    return this.local.isConnected() || Object.values(this._remoteStates).some(s => s?.connected);
  }

  getRevision() {
    return `${this.local.getRevision()}:${this._remoteRevision}`;
  }

  async queryRateLimits(timeoutMs = 5500) {
    if (this.local.isConnected()) {
      const localRes = await this.local.queryRateLimits(timeoutMs);
      if (localRes) return localRes;
    }
    const info = readDaemonInfo(this.dataDir);
    if (info) {
      try {
        const res = await daemonRequest(info, 'POST', '/quota', { timeoutMs }, timeoutMs + 1000);
        return res.rateLimits || null;
      } catch {
        return null;
      }
    }
    return null;
  }

  getThreadBridgeState(threadId) {
    return this.local.getThreadBridgeState(threadId) || this._remoteStates[threadId] || null;
  }

  getAllBridgeStates() {
    return {
      ...this._remoteStates,
      ...this.local.getAllBridgeStates(),
    };
  }

  getActiveCount() {
    let remoteActive = 0;
    const localStates = this.local.getAllBridgeStates();
    for (const [tid, st] of Object.entries(this._remoteStates)) {
      if (localStates[tid]) continue;
      if (st?.connected && (st.activeTurnId || (st.pendingApprovals?.length || 0) > 0)) {
        remoteActive += 1;
      }
    }
    return this.local.getActiveCount() + remoteActive;
  }

  async startOrResumeInteractiveTurn(input) {
    const params = this.local.resolveTurnOptions(input);
    const info = readDaemonInfo(this.dataDir);
    if (info && params?.threadId && this._remoteStates[params.threadId]) {
      const res = await daemonRequest(info, 'POST', '/turn/start', params, 15_000);
      await this.syncRemote({ force: true });
      return res;
    }
    return this.local.startResolvedTurn(params);
  }

  async steerActiveTurn({ threadId, input }) {
    if (this.local.getThreadBridgeState(threadId)) {
      return this.local.steerActiveTurn({ threadId, input });
    }
    const info = readDaemonInfo(this.dataDir);
    if (info) {
      const res = await daemonRequest(info, 'POST', '/turn/steer', { threadId, input }, 10_000);
      await this.syncRemote({ force: true });
      return res;
    }
    return this.local.steerActiveTurn({ threadId, input });
  }

  async respondApproval(params) {
    if (this.local.getThreadBridgeState(params.threadId)) {
      return this.local.respondApproval(params);
    }
    const info = readDaemonInfo(this.dataDir);
    if (info) {
      const res = await daemonRequest(info, 'POST', '/turn/respond', params, 10_000);
      await this.syncRemote({ force: true });
      return res;
    }
    return this.local.respondApproval(params);
  }

  async interruptTurn({ threadId }) {
    if (this.local.getThreadBridgeState(threadId)) {
      return this.local.interruptTurn({ threadId });
    }
    const info = readDaemonInfo(this.dataDir);
    if (info) {
      const res = await daemonRequest(info, 'POST', '/turn/interrupt', { threadId }, 8_000);
      await this.syncRemote({ force: true });
      return res;
    }
    return this.local.interruptTurn({ threadId });
  }

  shutdownAll() {
    this.local.shutdownAll();
  }
}
