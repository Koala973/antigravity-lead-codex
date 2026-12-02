import { spawn } from 'node:child_process';
import os from 'node:os';
import { redactSensitiveText } from './console-db.mjs';
import { buildExecEnv, resolveCodexBin } from './runner.mjs';
import { consoleError } from '../shared/server-messages.mjs';

const IS_WIN = process.platform === 'win32';
const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const MAX_LINE_BUFFER_BYTES = 4 * 1024 * 1024;

function normalizeServiceTierForAppServer(raw, fastMode = false) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value && value !== 'auto') {
    if (value === 'standard') return 'default';
    if (value === 'fast') return 'priority';
    if (value === 'priority' || value === 'flex' || value === 'default') return value;
  }
  return fastMode ? 'priority' : null;
}

function normalizeApprovalForAppServer(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value === 'never' || value === 'on-request' || value === 'untrusted') return value;
  if (value === 'on-failure') return 'on-request';
  return null;
}

function toSandboxPolicy(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value === 'read-only') return { type: 'readOnly', networkAccess: false };
  if (value === 'workspace-write') return { type: 'workspaceWrite', networkAccess: false };
  return null;
}

function normalizeTokenUsage(tokenUsage) {
  if (!tokenUsage || typeof tokenUsage !== 'object') return null;
  const last = tokenUsage.last || {};
  const total = tokenUsage.total || {};
  const lastIn = Number(last.inputTokens || 0);
  const lastCached = Number(last.cachedInputTokens || 0);
  const totalIn = Number(total.inputTokens || lastIn || 0);
  const totalCached = Number(total.cachedInputTokens || lastCached || 0);
  const totalOut = Number(total.outputTokens || last.outputTokens || 0);
  const reasoningOut = Number(total.reasoningOutputTokens || last.reasoningOutputTokens || 0);
  const contextWindow = Number(tokenUsage.modelContextWindow || 0) || null;
  const contextTokens = lastIn || totalIn;
  const contextPercent = contextWindow && contextTokens > 0
    ? Math.min(100, Math.round((contextTokens / contextWindow) * 1000) / 10)
    : null;
  const cacheHitRate = totalIn > 0
    ? Math.min(100, Math.round((totalCached / totalIn) * 1000) / 10)
    : null;
  const lastCacheHitRate = lastIn > 0
    ? Math.min(100, Math.round((lastCached / lastIn) * 1000) / 10)
    : null;
  return {
    contextTokens,
    contextWindow,
    contextPercent,
    inputTokens: totalIn,
    cachedInputTokens: totalCached,
    outputTokens: totalOut,
    reasoningTokens: reasoningOut,
    cacheHitRate,
    lastCacheHitRate,
  };
}

function sanitizeApprovalItem(rpcId, method, params = {}) {
  const base = {
    requestId: String(rpcId),
    rpcId,
    method,
    threadId: params.threadId || null,
    turnId: params.turnId || null,
    itemId: params.itemId || null,
    startedAtMs: Number(params.startedAtMs) || Date.now(),
  };
  if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
    return {
      ...base,
      kind: 'command',
      command: params.command ? redactSensitiveText(String(params.command)) : '',
      cwd: params.cwd ? String(params.cwd) : '',
      reason: params.reason ? redactSensitiveText(String(params.reason)) : '',
      networkHost: params.networkApprovalContext?.host || null,
    };
  }
  if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
    return {
      ...base,
      kind: 'fileChange',
      reason: params.reason ? redactSensitiveText(String(params.reason)) : '',
      grantRoot: params.grantRoot ? String(params.grantRoot) : '',
    };
  }
  if (method === 'item/permissions/requestApproval') {
    return {
      ...base,
      kind: 'permissions',
      reason: params.reason ? redactSensitiveText(String(params.reason)) : '',
      rawPermissions: params.permissions || {},
      permissionsSummary: redactSensitiveText(JSON.stringify(params.permissions || {})).slice(0, 600),
    };
  }
  if (method === 'item/tool/requestUserInput') {
    const questions = Array.isArray(params.questions)
      ? params.questions.map(q => ({
          id: String(q.id || ''),
          header: String(q.header || ''),
          question: redactSensitiveText(String(q.question || '')),
          isOther: Boolean(q.isOther),
          isSecret: Boolean(q.isSecret),
          options: Array.isArray(q.options)
            ? q.options.map(opt => ({
                label: String(opt?.label || ''),
                description: String(opt?.description || ''),
              }))
            : [],
        }))
      : [];
    return {
      ...base,
      kind: 'userInput',
      isBlocking: params.isBlocking !== false,
      questions,
    };
  }
  return null;
}

function serializeApprovalForClient(item) {
  return {
    requestId: item.requestId,
    method: item.method,
    kind: item.kind,
    threadId: item.threadId,
    turnId: item.turnId,
    itemId: item.itemId,
    startedAtMs: item.startedAtMs,
    ...(item.command !== undefined ? { command: item.command } : {}),
    ...(item.cwd !== undefined ? { cwd: item.cwd } : {}),
    ...(item.reason !== undefined ? { reason: item.reason } : {}),
    ...(item.networkHost ? { networkHost: item.networkHost } : {}),
    ...(item.grantRoot !== undefined ? { grantRoot: item.grantRoot } : {}),
    ...(item.permissionsSummary !== undefined ? { permissionsSummary: item.permissionsSummary } : {}),
    ...(item.questions !== undefined ? { questions: item.questions, isBlocking: item.isBlocking } : {}),
  };
}

export class CodexAppServerBridge {
  constructor({
    getCodexBin = () => resolveCodexBin(),
    consoleDb = null,
    clientVersion = '2.1.0',
    envBuilder = () => buildExecEnv(),
    rpcTimeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  } = {}) {
    this.getCodexBin = getCodexBin;
    this.consoleDb = consoleDb;
    this.clientVersion = clientVersion;
    this.envBuilder = envBuilder;
    this.rpcTimeoutMs = rpcTimeoutMs;

    this.child = null;
    this.readyPromise = null;
    this.initialized = false;
    this.nextRpcId = 1;
    this.pendingRpc = new Map();
    this.sessions = new Map();
    this._buffer = '';
  }

  _ensureSession(threadId, cwd = null) {
    let session = this.sessions.get(threadId);
    if (!session) {
      session = {
        threadId,
        cwd: cwd || null,
        activeTurnId: null,
        turnStatus: 'idle',
        plan: null,
        tokenUsage: null,
        pendingApprovals: [],
        lastDeltaText: '',
        updatedAtMs: Date.now(),
      };
      this.sessions.set(threadId, session);
    } else if (cwd) {
      session.cwd = cwd;
    }
    return session;
  }

  _writeJson(payload) {
    if (!this.child || this.child.exitCode !== null || !this.child.stdin?.writable) {
      throw consoleError('app_server_disconnected', 'Failed to start Codex app-server: {0}', 'process is not running');
    }
    this.child.stdin.write(JSON.stringify(payload) + '\n');
  }

  _sendRpc(method, params = {}, timeoutMs = this.rpcTimeoutMs) {
    return new Promise((resolve, reject) => {
      const id = this.nextRpcId++;
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id);
        reject(consoleError('app_server_timeout', 'Codex app-server request timed out ({0}).', method));
      }, timeoutMs);
      timer.unref?.();
      this.pendingRpc.set(id, { resolve, reject, timer, method });
      try {
        this._writeJson({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pendingRpc.delete(id);
        reject(err);
      }
    });
  }

  _handleDisconnect(reason) {
    const err = consoleError('app_server_disconnected', 'Failed to start Codex app-server: {0}', reason || 'disconnected');
    for (const { timer, reject } of this.pendingRpc.values()) {
      clearTimeout(timer);
      reject(err);
    }
    this.pendingRpc.clear();
    this.child = null;
    this.readyPromise = null;
    this.initialized = false;
    this._buffer = '';
    this.sessions.clear();
  }

  _handleIncomingMessage(message) {
    if (!message || typeof message !== 'object') return;
    // 1. JSON-RPC response to our outgoing client request
    if (message.id !== undefined && message.method === undefined) {
      const waiter = this.pendingRpc.get(message.id);
      if (!waiter) return;
      clearTimeout(waiter.timer);
      this.pendingRpc.delete(message.id);
      if (message.error) {
        waiter.reject(consoleError(
          'app_server_rpc_error',
          'Failed to start Codex app-server: {0}',
          redactSensitiveText(message.error.message || JSON.stringify(message.error)),
        ));
      } else {
        waiter.resolve(message.result ?? {});
      }
      return;
    }

    // 2. Server-initiated request (approvals / user input)
    if (message.id !== undefined && typeof message.method === 'string') {
      const approval = sanitizeApprovalItem(message.id, message.method, message.params || {});
      if (approval && approval.threadId) {
        const session = this._ensureSession(approval.threadId);
        session.pendingApprovals = session.pendingApprovals.filter(item => item.requestId !== approval.requestId);
        session.pendingApprovals.push(approval);
        if (approval.turnId && !session.activeTurnId) session.activeTurnId = approval.turnId;
        session.updatedAtMs = Date.now();
        return;
      }
      // Reject unsupported server requests immediately so app-server never stalls
      try {
        this._writeJson({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32601, message: `Method not supported: ${message.method}` },
        });
      } catch { /* ignore */ }
      return;
    }

    // 3. Server notification
    if (typeof message.method === 'string') {
      const params = message.params || {};
      const threadId = params.threadId;
      if (!threadId) return;
      const session = this._ensureSession(threadId);
      session.updatedAtMs = Date.now();

      if (message.method === 'turn/started') {
        const turnId = params.turn?.id || params.turnId || null;
        if (turnId) session.activeTurnId = turnId;
        session.turnStatus = 'inProgress';
        session.lastDeltaText = '';
      } else if (message.method === 'turn/completed') {
        const turnId = params.turn?.id || params.turnId || null;
        if (!turnId || !session.activeTurnId || session.activeTurnId === turnId) {
          session.activeTurnId = null;
        }
        session.turnStatus = params.turn?.status || 'completed';
        if (turnId) {
          session.pendingApprovals = session.pendingApprovals.filter(item => item.turnId !== turnId);
        }
      } else if (message.method === 'turn/plan/updated') {
        session.plan = {
          turnId: params.turnId || session.activeTurnId || null,
          explanation: params.explanation ? redactSensitiveText(String(params.explanation)) : null,
          steps: Array.isArray(params.plan)
            ? params.plan.map(entry => ({
                step: redactSensitiveText(String(entry?.step || '')),
                status: String(entry?.status || 'pending'),
              }))
            : [],
          updatedAtMs: Date.now(),
        };
      } else if (message.method === 'thread/tokenUsage/updated') {
        const normalized = normalizeTokenUsage(params.tokenUsage);
        if (normalized) session.tokenUsage = normalized;
      } else if (message.method === 'item/agentMessage/delta' || message.method === 'agentMessage/delta') {
        const delta = typeof params.delta === 'string' ? params.delta : '';
        if (delta && session.lastDeltaText.length < 4000) {
          session.lastDeltaText += delta.slice(0, 4000 - session.lastDeltaText.length);
        }
      }
    }
  }

  async ensureConnected() {
    if (this.initialized && this.child && this.child.exitCode === null) return;
    if (this.readyPromise) return this.readyPromise;

    this.readyPromise = (async () => {
      const codexBin = this.getCodexBin?.() || 'codex';
      if (IS_WIN && /\.(cmd|bat)$/i.test(codexBin)) {
        throw consoleError('unsafe_windows_batch', 'Windows batch files cannot forward arguments safely. Use a native exe or .mjs entrypoint.');
      }
      const nodeEntry = /\.mjs$/i.test(codexBin);
      const spawnBin = nodeEntry ? process.execPath : codexBin;
      const spawnArgs = [...(nodeEntry ? [codexBin] : []), 'app-server', '--stdio'];

      let child;
      try {
        child = spawn(spawnBin, spawnArgs, {
          cwd: os.homedir(),
          env: this.envBuilder(),
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (err) {
        this.readyPromise = null;
        throw consoleError('app_server_spawn_failed', 'Failed to start Codex app-server: {0}', err.message);
      }

      this.child = child;
      this._buffer = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      let stderrTail = '';
      child.stderr.on('data', chunk => {
        stderrTail = (stderrTail + chunk).slice(-2000);
      });
      child.stdin.on('error', () => {
        if (this.child === child) this._handleDisconnect('stdin error');
      });
      child.on('error', err => {
        if (this.child === child) this._handleDisconnect(err.message);
      });
      child.on('close', (code, signal) => {
        if (this.child === child) {
          this._handleDisconnect(stderrTail.trim() || (signal ? `signal ${signal}` : `exit ${code}`));
        }
      });
      child.stdout.on('data', chunk => {
        if (this.child !== child) return;
        this._buffer += chunk;
        if (this._buffer.length > MAX_LINE_BUFFER_BYTES) {
          this._buffer = '';
          return;
        }
        let nl;
        while ((nl = this._buffer.indexOf('\n')) >= 0) {
          const line = this._buffer.slice(0, nl).trim();
          this._buffer = this._buffer.slice(nl + 1);
          if (!line) continue;
          try {
            this._handleIncomingMessage(JSON.parse(line));
          } catch {
            // Ignore non-JSON stdout lines from CLI banner
          }
        }
      });

      await this._sendRpc('initialize', {
        clientInfo: { name: 'codex-console', version: this.clientVersion },
        capabilities: {},
      });
      this._writeJson({ jsonrpc: '2.0', method: 'initialized' });
      this.initialized = true;
    })().catch(err => {
      this.readyPromise = null;
      throw err;
    });

    return this.readyPromise;
  }

  async startOrResumeInteractiveTurn({
    threadId = null,
    cwd = null,
    prompt,
    model = '',
    effort = '',
    serviceTier = '',
    approvalPolicy = 'on-request',
    sandbox = 'workspace-write',
  }) {
    const text = String(prompt || '').trim();
    if (!text) throw consoleError('message_empty', 'Message cannot be empty.');
    await this.ensureConnected();

    const prefs = this.consoleDb?.getUiPrefs?.() || {};
    const effModel = (model || '').trim() || (prefs.defaultModel || '').trim() || null;
    const rawEffort = (effort || '').trim().toLowerCase();
    const effEffort = rawEffort === 'auto'
      ? null
      : (rawEffort || (prefs.defaultEffort && prefs.defaultEffort !== 'auto' ? prefs.defaultEffort : null));
    const effTier = normalizeServiceTierForAppServer(serviceTier, Boolean(prefs.fastMode));
    const effApproval = normalizeApprovalForAppServer(approvalPolicy);
    const effSandboxPolicy = toSandboxPolicy(sandbox);

    let resolvedThreadId = threadId ? String(threadId).trim() : '';
    if (resolvedThreadId) {
      const resumeParams = {
        threadId: resolvedThreadId,
        excludeTurns: true,
        ...(cwd ? { cwd } : {}),
        ...(effModel ? { model: effModel } : {}),
        ...(sandbox ? { sandbox } : {}),
        ...(effApproval ? { approvalPolicy: effApproval } : {}),
        ...(effTier ? { serviceTier: effTier } : {}),
      };
      const resumed = await this._sendRpc('thread/resume', resumeParams);
      resolvedThreadId = resumed?.thread?.id || resumed?.threadId || resolvedThreadId;
    } else {
      const startParams = {
        ...(cwd ? { cwd } : {}),
        ...(effModel ? { model: effModel } : {}),
        ...(sandbox ? { sandbox } : {}),
        ...(effApproval ? { approvalPolicy: effApproval } : {}),
        ...(effTier ? { serviceTier: effTier } : {}),
      };
      const started = await this._sendRpc('thread/start', startParams);
      resolvedThreadId = started?.thread?.id || started?.threadId || '';
    }

    const session = this._ensureSession(resolvedThreadId, cwd);
    const turnParams = {
      threadId: resolvedThreadId,
      input: [{ type: 'text', text }],
      ...(cwd ? { cwd } : {}),
      ...(effModel ? { model: effModel } : {}),
      ...(effEffort ? { effort: effEffort } : {}),
      ...(effTier ? { serviceTierForTurn: effTier } : {}),
      ...(effApproval ? { approvalPolicy: effApproval } : {}),
      ...(effSandboxPolicy ? { sandboxPolicy: effSandboxPolicy } : {}),
    };
    const turnRes = await this._sendRpc('turn/start', turnParams);
    const turnId = turnRes?.turn?.id || turnRes?.turnId || session.activeTurnId || null;
    session.activeTurnId = turnId;
    session.turnStatus = 'inProgress';
    session.updatedAtMs = Date.now();

    return {
      threadId: resolvedThreadId,
      turnId,
      liveBridge: this.getThreadBridgeState(resolvedThreadId),
    };
  }

  async steerActiveTurn({ threadId, input }) {
    const text = String(input || '').trim();
    if (!text) throw consoleError('message_empty', 'Message cannot be empty.');
    const session = this.sessions.get(threadId);
    if (!session || !this.initialized || !this.child || this.child.exitCode !== null) {
      throw consoleError('no_live_bridge', 'No active bidirectional app-server session for {0}.', threadId);
    }
    if (!session.activeTurnId) {
      throw consoleError('no_active_turn', 'No active turn to steer for {0}.', threadId);
    }
    const res = await this._sendRpc('turn/steer', {
      threadId,
      expectedTurnId: session.activeTurnId,
      input: [{ type: 'text', text }],
    });
    if (res?.turnId) session.activeTurnId = res.turnId;
    session.updatedAtMs = Date.now();
    return {
      steered: true,
      threadId,
      turnId: res?.turnId || session.activeTurnId,
      liveBridge: this.getThreadBridgeState(threadId),
    };
  }

  async respondApproval({ threadId, requestId, decision = 'decline', answers = null, scope = 'turn' }) {
    const session = this.sessions.get(threadId);
    if (!session || !this.initialized || !this.child || this.child.exitCode !== null) {
      throw consoleError('no_live_bridge', 'No active bidirectional app-server session for {0}.', threadId);
    }
    const idx = session.pendingApprovals.findIndex(item => item.requestId === String(requestId));
    if (idx < 0) {
      throw consoleError('approval_not_found', 'No pending approval request matches ID {0}.', String(requestId));
    }
    const pending = session.pendingApprovals[idx];
    let result;
    if (pending.kind === 'userInput') {
      const formatted = {};
      if (answers && typeof answers === 'object') {
        for (const [qid, rawVal] of Object.entries(answers)) {
          if (rawVal && typeof rawVal === 'object' && Array.isArray(rawVal.answers)) {
            formatted[qid] = { answers: rawVal.answers.map(String) };
          } else if (Array.isArray(rawVal)) {
            formatted[qid] = { answers: rawVal.map(String) };
          } else {
            formatted[qid] = { answers: [String(rawVal ?? '')] };
          }
        }
      }
      result = { answers: formatted };
    } else if (pending.kind === 'permissions') {
      const granted = decision === 'accept' || decision === 'acceptForSession';
      result = {
        permissions: granted ? (pending.rawPermissions || {}) : {},
        scope: decision === 'acceptForSession' ? 'session' : (scope === 'session' ? 'session' : 'turn'),
      };
    } else {
      const allowed = new Set(['accept', 'acceptForSession', 'decline', 'cancel']);
      const safeDecision = allowed.has(decision) ? decision : 'decline';
      const legacyMap = {
        accept: 'approved',
        acceptForSession: 'approved_for_session',
        decline: 'denied',
        cancel: 'abort',
      };
      const isLegacy = pending.method === 'execCommandApproval' || pending.method === 'applyPatchApproval';
      result = { decision: isLegacy ? (legacyMap[safeDecision] || 'denied') : safeDecision };
    }

    this._writeJson({ jsonrpc: '2.0', id: pending.rpcId, result });
    session.pendingApprovals.splice(idx, 1);
    session.updatedAtMs = Date.now();
    return {
      responded: true,
      threadId,
      requestId: pending.requestId,
      kind: pending.kind,
      decision: pending.kind === 'userInput' ? 'submitted' : decision,
      liveBridge: this.getThreadBridgeState(threadId),
    };
  }

  async interruptTurn({ threadId }) {
    const session = this.sessions.get(threadId);
    if (!session || !session.activeTurnId || !this.initialized || !this.child || this.child.exitCode !== null) {
      return { interrupted: false, threadId };
    }
    const turnId = session.activeTurnId;
    try {
      await this._sendRpc('turn/interrupt', { threadId, turnId }, 5000);
    } catch {
      // Best-effort interrupt
    }
    session.activeTurnId = null;
    session.turnStatus = 'interrupted';
    session.pendingApprovals = session.pendingApprovals.filter(item => item.turnId !== turnId);
    session.updatedAtMs = Date.now();
    return {
      interrupted: true,
      threadId,
      turnId,
      liveBridge: this.getThreadBridgeState(threadId),
    };
  }

  getThreadBridgeState(threadId) {
    const session = this.sessions.get(threadId);
    if (!session) return null;
    const online = Boolean(this.initialized && this.child && this.child.exitCode === null);
    return {
      connected: online,
      threadId: session.threadId,
      activeTurnId: online ? session.activeTurnId : null,
      turnStatus: online ? session.turnStatus : 'disconnected',
      plan: session.plan,
      tokenUsage: session.tokenUsage,
      pendingApprovals: online ? session.pendingApprovals.map(serializeApprovalForClient) : [],
      lastDeltaText: session.lastDeltaText || '',
      updatedAtMs: session.updatedAtMs,
    };
  }

  getAllBridgeStates() {
    const out = {};
    for (const threadId of this.sessions.keys()) {
      const st = this.getThreadBridgeState(threadId);
      if (st) out[threadId] = st;
    }
    return out;
  }

  getActiveCount() {
    if (!this.initialized || !this.child || this.child.exitCode !== null) return 0;
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.activeTurnId || session.pendingApprovals.length > 0) count++;
    }
    return count;
  }

  shutdownAll() {
    const child = this.child;
    this._handleDisconnect('shutdown');
    if (child && child.exitCode === null) {
      try { child.stdin?.end(); } catch { /* ignore */ }
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      setTimeout(() => {
        if (child.exitCode === null) {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }, 400).unref?.();
    }
  }
}
