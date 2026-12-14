import { spawn } from 'node:child_process';
import os from 'node:os';
import { redactSensitiveText } from './console-db.mjs';
import { buildExecEnv, resolveCodexBin } from './runner.mjs';
import { resolvePersistentModel } from './engine-config.mjs';
import { consoleError } from '../shared/server-messages.mjs';

const IS_WIN = process.platform === 'win32';
const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const MAX_LINE_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_AGENT_MESSAGE_BYTES = 512 * 1024;
const MAX_SESSION_EVENTS = 500;

export const ASK_BRAIN_DYNAMIC_TOOL = {
  type: 'function',
  name: 'ask_brain',
  description:
    'Ask the orchestrating Antigravity Brain agent a question when task requirements, cross-module contracts, or architectural choices are ambiguous, or when you hit a blocker requiring orchestrator guidance. Pause and ask instead of guessing.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['question'],
    properties: {
      question: {
        type: 'string',
        description: 'Clear, specific question for the Antigravity Brain orchestrator.',
      },
      context: {
        type: 'string',
        description: 'Relevant file paths, error output, or code context.',
      },
      options: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional candidate choices if applicable.',
      },
    },
  },
};

const REDLINE_COMMAND_PATTERNS = [
  /\bgit\b(?:\s+(?:-[a-zA-Z]|--[\w-]+)(?:=\S+|\s+(?:'[^']*'|"[^"]*"|\S+))?)*\s+push(?:\s|$)/i,
  /\bgh\s+(?:pr\s+create|pr\s+merge|release\s+create|repo\s+delete)\b/i,
  /\b(?:npm|pnpm|yarn|cargo|poetry|twine)\s+(?:publish|upload)\b/i,
  /(?:^|\s|;|&&|\|\|)sudo\s+/i,
  /\b(?:launchctl|systemctl|shutdown|reboot)\b/i,
  /\b(?:DROP\s+DATABASE|TRUNCATE\s+TABLE)\b/i,
  /(?:~|\$HOME|\/Users\/[^/\s]+|\/home\/[^/\s]+)\/\.(?:ssh|aws|gnupg|gemini\/config)(?:\/|\b)/i,
];

function isPathInsideRoot(candidate, root) {
  if (!candidate || !root) return true;
  const resolveNorm = p => {
    const abs = os.platform() === 'win32' ? p.replace(/\//g, '\\').toLowerCase() : p;
    return abs.endsWith('/') || abs.endsWith('\\') ? abs.slice(0, -1) : abs;
  };
  const c = resolveNorm(String(candidate));
  const r = resolveNorm(String(root));
  const sep = os.platform() === 'win32' ? '\\' : '/';
  return c === r || c.startsWith(r + sep);
}

export function isRedlineApproval(item, sessionCwd = null) {
  if (!item || typeof item !== 'object') return true;
  if (item.kind === 'askBrain' || item.kind === 'userInput') return true;
  if (item.kind === 'command') {
    const cmd = String(item.command || '');
    if (REDLINE_COMMAND_PATTERNS.some(re => re.test(cmd))) return true;
    return false;
  }
  if (item.kind === 'fileChange') {
    if (item.grantRoot && sessionCwd && !isPathInsideRoot(item.grantRoot, sessionCwd)) {
      return true;
    }
    return false;
  }
  if (item.kind === 'permissions') {
    const writes = item.rawPermissions?.fileSystem?.write;
    if (Array.isArray(writes) && sessionCwd && writes.some(p => !isPathInsideRoot(p, sessionCwd))) {
      return true;
    }
    return false;
  }
  return true;
}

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

function toSandboxPolicy(raw, networkAccess = true) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value === 'read-only') return { type: 'readOnly', networkAccess: false };
  if (value === 'workspace-write') return { type: 'workspaceWrite', networkAccess: Boolean(networkAccess) };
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
  const threadId = params.threadId || params.conversationId || null;
  const base = {
    requestId: String(rpcId),
    rpcId,
    method,
    threadId,
    turnId: params.turnId || null,
    itemId: params.itemId || params.callId || null,
    startedAtMs: Number(params.startedAtMs) || Date.now(),
  };
  if (method === 'item/tool/call' && params.tool === 'ask_brain') {
    const rawArgs = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    return {
      ...base,
      kind: 'askBrain',
      callId: params.callId ? String(params.callId) : null,
      question: redactSensitiveText(String(rawArgs.question || '')),
      context: rawArgs.context ? redactSensitiveText(String(rawArgs.context)) : '',
      options: Array.isArray(rawArgs.options)
        ? rawArgs.options.map(opt => redactSensitiveText(String(opt || ''))).filter(Boolean).slice(0, 8)
        : [],
    };
  }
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
    ...(item.question !== undefined ? { question: item.question } : {}),
    ...(item.context ? { context: item.context } : {}),
    ...(item.options?.length ? { options: item.options } : {}),
  };
}

function buildAutoAcceptResult(approval) {
  if (approval.kind === 'permissions') {
    return {
      permissions: approval.rawPermissions || {},
      scope: 'turn',
    };
  }
  const isLegacy = approval.method === 'execCommandApproval' || approval.method === 'applyPatchApproval';
  return { decision: isLegacy ? 'approved' : 'accept' };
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
    this._revision = 0;
  }

  isConnected() {
    return Boolean(this.initialized && this.child && this.child.exitCode === null);
  }

  getPid() {
    return this.isConnected() ? (this.child.pid || null) : null;
  }

  getRevision() {
    return this._revision;
  }

  async queryRateLimits(timeoutMs = 5500) {
    if (!this.isConnected()) return null;
    try {
      return await this._sendRpc('account/rateLimits/read', {}, timeoutMs);
    } catch {
      return null;
    }
  }

  _ensureSession(threadId, cwd = null) {
    let session = this.sessions.get(threadId);
    if (!session) {
      const now = Date.now();
      session = {
        threadId,
        cwd: cwd || null,
        activeTurnId: null,
        lastCompletedTurnId: null,
        turnStatus: 'idle',
        turnError: null,
        plan: null,
        tokenUsage: null,
        pendingApprovals: [],
        lastDeltaText: '',
        currentMessageText: '',
        lastAgentMessage: '',
        autoApproveRoutine: false,
        events: [],
        nextSeq: 1,
        waiters: new Set(),
        lastActivityAtMs: now,
        updatedAtMs: now,
      };
      this.sessions.set(threadId, session);
    } else if (cwd) {
      session.cwd = cwd;
    }
    return session;
  }

  _appendEvent(session, payload) {
    const entry = {
      seq: session.nextSeq++,
      ts: new Date().toISOString(),
      thread_id: session.threadId,
      ...payload,
    };
    session.events.push(entry);
    if (session.events.length > MAX_SESSION_EVENTS) {
      session.events.splice(0, session.events.length - MAX_SESSION_EVENTS);
    }
  }

  _notifyWaiters(session) {
    if (!session?.waiters?.size) return;
    const listeners = [...session.waiters];
    session.waiters.clear();
    for (const notify of listeners) {
      try { notify(); } catch { /* ignore */ }
    }
  }

  getThreadEvents(threadId, afterSeq = 0) {
    const session = this.sessions.get(threadId);
    if (!session) return { events: [], nextSeq: 1, pid: this.getPid() };
    const minSeq = Number(afterSeq) || 0;
    const events = session.events.filter(ev => ev.seq > minSeq);
    return {
      events,
      nextSeq: session.nextSeq - 1,
      pid: this.getPid(),
    };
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
    const oldSessions = [...this.sessions.values()];
    this.child = null;
    this.readyPromise = null;
    this.initialized = false;
    this._buffer = '';
    this.sessions.clear();
    this._revision += 1;
    for (const session of oldSessions) {
      this._notifyWaiters(session);
    }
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

    // 2. Server-initiated request (approvals / user input / ask_brain dynamic tool)
    if (message.id !== undefined && typeof message.method === 'string') {
      const approval = sanitizeApprovalItem(message.id, message.method, message.params || {});
      if (approval && approval.threadId) {
        const session = this._ensureSession(approval.threadId);
        const now = Date.now();
        session.lastActivityAtMs = now;
        session.updatedAtMs = now;

        if (session.autoApproveRoutine && !isRedlineApproval(approval, session.cwd)) {
          try {
            this._writeJson({
              jsonrpc: '2.0',
              id: approval.rpcId,
              result: buildAutoAcceptResult(approval),
            });
            this._appendEvent(session, {
              type: 'approval.auto_accepted',
              kind: approval.kind,
              command: approval.command || undefined,
            });
            this._revision += 1;
            return;
          } catch {
            // Fall through to queued pending approval if write fails
          }
        }

        session.pendingApprovals = session.pendingApprovals.filter(item => item.requestId !== approval.requestId);
        session.pendingApprovals.push(approval);
        if (approval.turnId && !session.activeTurnId) session.activeTurnId = approval.turnId;
        this._appendEvent(session, {
          type: 'interaction.requested',
          request_id: approval.requestId,
          kind: approval.kind,
          question: approval.question || approval.questions?.[0]?.question || undefined,
          command: approval.command || undefined,
        });
        this._revision += 1;
        this._notifyWaiters(session);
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
      const threadId = params.threadId || params.thread?.id;
      if (!threadId) return;
      const session = this._ensureSession(threadId);
      const now = Date.now();
      session.lastActivityAtMs = now;
      session.updatedAtMs = now;
      this._revision += 1;

      if (message.method === 'thread/started') {
        this._appendEvent(session, { type: 'thread.started', thread_id: threadId });
      } else if (message.method === 'turn/started') {
        const turnId = params.turn?.id || params.turnId || null;
        if (turnId) session.activeTurnId = turnId;
        session.turnStatus = 'inProgress';
        session.turnError = null;
        session.lastDeltaText = '';
        session.currentMessageText = '';
        session.lastAgentMessage = '';
        this._appendEvent(session, { type: 'turn.started', turn_id: turnId });
      } else if (message.method === 'item/completed') {
        const item = params.item;
        if (item && typeof item === 'object') {
          if (item.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim()) {
            session.lastAgentMessage = item.text.slice(0, MAX_AGENT_MESSAGE_BYTES);
            this._appendEvent(session, {
              type: 'item.completed',
              item: { id: item.id || null, type: 'agent_message', text: session.lastAgentMessage },
            });
          } else if (item.type === 'commandExecution') {
            this._appendEvent(session, {
              type: 'item.completed',
              item: {
                id: item.id || null,
                type: 'command_execution',
                command: item.command ? redactSensitiveText(String(item.command)) : '',
                exit_code: item.exitCode ?? null,
              },
            });
          } else if (item.type === 'fileChange') {
            this._appendEvent(session, {
              type: 'item.completed',
              item: { id: item.id || null, type: 'file_change' },
            });
          }
        }
      } else if (message.method === 'turn/completed') {
        const turnId = params.turn?.id || params.turnId || null;
        if (turnId) session.lastCompletedTurnId = turnId;
        if (!turnId || !session.activeTurnId || session.activeTurnId === turnId) {
          session.activeTurnId = null;
        }
        session.turnStatus = params.turn?.status || 'completed';
        if (params.turn?.error) {
          const errObj = params.turn.error;
          session.turnError = redactSensitiveText(
            typeof errObj === 'string' ? errObj : (errObj.message || JSON.stringify(errObj))
          );
        }
        if (!session.lastAgentMessage && session.currentMessageText.trim()) {
          session.lastAgentMessage = session.currentMessageText;
        }
        if (turnId) {
          session.pendingApprovals = session.pendingApprovals.filter(item => item.turnId !== turnId);
        }
        this._appendEvent(session, {
          type: session.turnStatus === 'failed' ? 'turn.failed' : 'turn.completed',
          turn_id: turnId,
          status: session.turnStatus,
          ...(session.turnError ? { error: { message: session.turnError } } : {}),
          ...(session.tokenUsage ? {
            usage: {
              input_tokens: session.tokenUsage.inputTokens,
              cached_input_tokens: session.tokenUsage.cachedInputTokens,
              output_tokens: session.tokenUsage.outputTokens,
              reasoning_output_tokens: session.tokenUsage.reasoningTokens,
            },
          } : {}),
        });
        this._notifyWaiters(session);
      } else if (message.method === 'error') {
        const errText = params.error?.message || params.message || '';
        if (errText) {
          session.turnError = redactSensitiveText(String(errText));
          this._appendEvent(session, { type: 'error', message: session.turnError });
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
          updatedAtMs: now,
        };
      } else if (message.method === 'thread/tokenUsage/updated') {
        const normalized = normalizeTokenUsage(params.tokenUsage);
        if (normalized) session.tokenUsage = normalized;
      } else if (message.method === 'item/agentMessage/delta' || message.method === 'agentMessage/delta') {
        const delta = typeof params.delta === 'string' ? params.delta : '';
        if (delta) {
          if (session.lastDeltaText.length < 4000) {
            session.lastDeltaText += delta.slice(0, 4000 - session.lastDeltaText.length);
          }
          if (session.currentMessageText.length < MAX_AGENT_MESSAGE_BYTES) {
            session.currentMessageText += delta.slice(0, MAX_AGENT_MESSAGE_BYTES - session.currentMessageText.length);
          }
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
        capabilities: { experimentalApi: true },
      });
      this._writeJson({ jsonrpc: '2.0', method: 'initialized' });
      this.initialized = true;
    })().catch(err => {
      this.readyPromise = null;
      throw err;
    });

    return this.readyPromise;
  }

  resolveTurnOptions({ model = '', effort = '', serviceTier = '', ...params }) {
    const prefs = this.consoleDb?.getUiPrefs?.() || {};
    const rawEffort = (effort || '').trim().toLowerCase();
    const chosenEffort = rawEffort || prefs.defaultEffort;
    const chosenModel = (model || '').trim();
    // A headless daemon may outlive the catalog used by the caller to validate this pair.
    const resolved = !this.consoleDb && chosenModel && chosenModel !== 'auto';
    return {
      ...params,
      model: chosenEffort === 'persistent' && !resolved
        ? resolvePersistentModel(chosenModel, { defaultModel: prefs.defaultModel })
        : chosenModel || (prefs.defaultModel || '').trim() || null,
      effort: chosenEffort && chosenEffort !== 'auto' ? chosenEffort : null,
      serviceTier: normalizeServiceTierForAppServer(serviceTier, Boolean(prefs.fastMode)),
    };
  }

  async startOrResumeInteractiveTurn(params) {
    return this.startResolvedTurn(this.resolveTurnOptions(params));
  }

  async startResolvedTurn({
    threadId = null,
    cwd = null,
    prompt,
    model: effModel,
    effort: effEffort,
    serviceTier: effTier,
    approvalPolicy = 'on-request',
    sandbox = 'workspace-write',
    networkAccess = true,
    developerInstructions = null,
    enableAskBrain = true,
    autoApproveRoutine = false,
    outputSchema = null,
  }) {
    const text = String(prompt || '').trim();
    if (!text) throw consoleError('message_empty', 'Message cannot be empty.');

    await this.ensureConnected();
    const effApproval = normalizeApprovalForAppServer(approvalPolicy);
    const effSandboxPolicy = toSandboxPolicy(sandbox, networkAccess);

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
        ...(developerInstructions ? { developerInstructions: String(developerInstructions) } : {}),
        ...(enableAskBrain ? { dynamicTools: [ASK_BRAIN_DYNAMIC_TOOL] } : {}),
      };
      const started = await this._sendRpc('thread/start', startParams);
      resolvedThreadId = started?.thread?.id || started?.threadId || '';
    }

    const session = this._ensureSession(resolvedThreadId, cwd);
    session.autoApproveRoutine = Boolean(autoApproveRoutine);
    session.turnError = null;
    session.lastAgentMessage = '';
    session.currentMessageText = '';
    session.lastDeltaText = '';
    session.lastActivityAtMs = Date.now();
    this._appendEvent(session, { type: 'thread.started', thread_id: resolvedThreadId });

    const turnParams = {
      threadId: resolvedThreadId,
      input: [{ type: 'text', text }],
      ...(cwd ? { cwd } : {}),
      ...(effModel ? { model: effModel } : {}),
      ...(effEffort ? { effort: effEffort } : {}),
      ...(effTier ? { serviceTierForTurn: effTier } : {}),
      ...(effApproval ? { approvalPolicy: effApproval } : {}),
      ...(effSandboxPolicy ? { sandboxPolicy: effSandboxPolicy } : {}),
      ...(outputSchema && typeof outputSchema === 'object' ? { outputSchema } : {}),
    };
    const turnRes = await this._sendRpc('turn/start', turnParams);
    const turnId = turnRes?.turn?.id || turnRes?.turnId || session.activeTurnId || null;
    // Only mark inProgress if turn/completed has not already arrived synchronously on stdout
    if (session.turnStatus !== 'completed' && session.turnStatus !== 'failed' && session.turnStatus !== 'interrupted') {
      session.activeTurnId = turnId;
      session.turnStatus = 'inProgress';
    } else if (session.lastCompletedTurnId !== turnId && turnId) {
      session.activeTurnId = turnId;
      session.turnStatus = 'inProgress';
    }
    session.updatedAtMs = Date.now();
    this._revision += 1;

    return {
      threadId: resolvedThreadId,
      turnId,
      pid: this.getPid(),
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
    const now = Date.now();
    session.lastActivityAtMs = now;
    session.updatedAtMs = now;
    this._revision += 1;
    return {
      steered: true,
      threadId,
      turnId: res?.turnId || session.activeTurnId,
      liveBridge: this.getThreadBridgeState(threadId),
    };
  }

  async respondApproval({ threadId, requestId, decision = 'decline', answers = null, answer = null, scope = 'turn' }) {
    const session = this.sessions.get(threadId);
    if (!session || !this.initialized || !this.child || this.child.exitCode !== null) {
      throw consoleError('no_live_bridge', 'No active bidirectional app-server session for {0}.', threadId);
    }
    let idx = -1;
    if ((!requestId || requestId === 'latest' || requestId === '*') && session.pendingApprovals.length > 0) {
      idx = 0;
    } else {
      idx = session.pendingApprovals.findIndex(item => item.requestId === String(requestId));
    }
    if (idx < 0) {
      throw consoleError('approval_not_found', 'No pending approval request matches ID {0}.', String(requestId || ''));
    }
    const pending = session.pendingApprovals[idx];
    let result;
    if (pending.kind === 'askBrain') {
      let answerText = '';
      if (typeof answer === 'string' && answer.trim()) {
        answerText = answer.trim();
      } else if (answers && typeof answers === 'object') {
        const firstVal = answers.answer ?? Object.values(answers)[0];
        if (firstVal && typeof firstVal === 'object' && Array.isArray(firstVal.answers)) {
          answerText = firstVal.answers.map(String).join('\n');
        } else if (Array.isArray(firstVal)) {
          answerText = firstVal.map(String).join('\n');
        } else if (firstVal !== undefined) {
          answerText = String(firstVal);
        }
      }
      if (!answerText && (decision === 'decline' || decision === 'cancel')) {
        answerText = 'Orchestrator declined this request; stay within existing boundaries or report status="blocked" if unable to proceed.';
      }
      result = {
        success: decision !== 'cancel',
        contentItems: [{ type: 'inputText', text: answerText || 'Proceed with recommended safe default.' }],
      };
    } else if (pending.kind === 'userInput') {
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
      } else if (typeof answer === 'string' && answer.trim()) {
        const qs = Array.isArray(pending.questions) && pending.questions.length ? pending.questions : [{ id: 'default' }];
        for (const q of qs) {
          formatted[q.id || 'default'] = { answers: [answer.trim()] };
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
    const now = Date.now();
    session.lastActivityAtMs = now;
    session.updatedAtMs = now;
    this._appendEvent(session, {
      type: 'interaction.responded',
      request_id: pending.requestId,
      kind: pending.kind,
    });
    this._revision += 1;
    this._notifyWaiters(session);
    return {
      responded: true,
      threadId,
      requestId: pending.requestId,
      kind: pending.kind,
      decision: (pending.kind === 'userInput' || pending.kind === 'askBrain') ? 'submitted' : decision,
      liveBridge: this.getThreadBridgeState(threadId),
    };
  }

  async waitForTurnSettlement({ threadId, timeoutMs = 600_000, idleTimeoutMs = 0, interruptOnTimeout = true }) {
    const deadline = Date.now() + Math.max(200, Number(timeoutMs) || 600_000);
    const effIdle = Math.max(0, Number(idleTimeoutMs) || 0);

    while (true) {
      if (!this.isConnected()) {
        return {
          state: 'disconnected',
          threadId,
          turnId: null,
          pendingApprovals: [],
          lastAgentMessage: '',
          turnError: 'Codex app-server disconnected.',
          plan: null,
          tokenUsage: null,
        };
      }
      const session = this.sessions.get(threadId);
      if (!session) {
        return {
          state: 'not_found',
          threadId,
          turnId: null,
          pendingApprovals: [],
          lastAgentMessage: '',
          turnError: `Session ${threadId} was not found.`,
          plan: null,
          tokenUsage: null,
        };
      }
      if (session.pendingApprovals.length > 0) {
        return {
          state: 'waiting_brain',
          threadId,
          turnId: session.activeTurnId,
          pendingApprovals: session.pendingApprovals.map(serializeApprovalForClient),
          lastAgentMessage: session.lastAgentMessage || session.lastDeltaText || '',
          turnError: session.turnError,
          plan: session.plan,
          tokenUsage: session.tokenUsage,
        };
      }
      if (!session.activeTurnId && session.turnStatus !== 'inProgress') {
        return {
          state: session.turnStatus || 'completed',
          threadId,
          turnId: session.lastCompletedTurnId || null,
          pendingApprovals: [],
          lastAgentMessage: session.lastAgentMessage || session.currentMessageText || session.lastDeltaText || '',
          turnError: session.turnError,
          plan: session.plan,
          tokenUsage: session.tokenUsage,
        };
      }

      const now = Date.now();
      if (effIdle > 0 && now - session.lastActivityAtMs >= effIdle) {
        await this.interruptTurn({ threadId });
        return {
          state: 'idle_timeout',
          threadId,
          turnId: session.lastCompletedTurnId || null,
          pendingApprovals: [],
          lastAgentMessage: session.lastAgentMessage || session.currentMessageText || '',
          turnError: `Idle timeout after ${Math.round(effIdle / 1000)}s without output.`,
          plan: session.plan,
          tokenUsage: session.tokenUsage,
        };
      }
      const remaining = deadline - now;
      if (remaining <= 0) {
        if (!interruptOnTimeout) {
          return {
            state: 'in_progress',
            threadId,
            turnId: session.activeTurnId || null,
            pendingApprovals: [],
            lastAgentMessage: session.lastAgentMessage || session.currentMessageText || '',
            turnError: null,
            plan: session.plan,
            tokenUsage: session.tokenUsage,
          };
        }
        await this.interruptTurn({ threadId });
        return {
          state: 'timed_out',
          threadId,
          turnId: session.lastCompletedTurnId || null,
          pendingApprovals: [],
          lastAgentMessage: session.lastAgentMessage || session.currentMessageText || '',
          turnError: `Timed out after ${Math.round(timeoutMs / 1000)}s.`,
          plan: session.plan,
          tokenUsage: session.tokenUsage,
        };
      }

      const sliceMs = Math.min(remaining, effIdle > 0 ? Math.min(250, effIdle) : 500);
      await new Promise(resolve => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          session.waiters.delete(finish);
          resolve();
        };
        const timer = setTimeout(finish, sliceMs);
        timer.unref?.();
        session.waiters.add(finish);
      });
    }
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
    session.lastCompletedTurnId = turnId;
    session.turnStatus = 'interrupted';
    session.pendingApprovals = session.pendingApprovals.filter(item => item.turnId !== turnId);
    session.updatedAtMs = Date.now();
    this._revision += 1;
    this._notifyWaiters(session);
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
      turnError: session.turnError || null,
      plan: session.plan,
      tokenUsage: session.tokenUsage,
      pendingApprovals: online ? session.pendingApprovals.map(serializeApprovalForClient) : [],
      lastDeltaText: session.lastDeltaText || '',
      lastAgentMessage: session.lastAgentMessage || '',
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
