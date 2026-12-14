import {
  ADVERSARIAL_REVIEW_PROMPT,
  DIAGNOSE_BLOCKER_PROMPT,
  RESCUE_PLAN_PROMPT,
  msg,
  consoleError,
  localeMessage,
  withLocale,
  currentLocale,
} from '../shared/server-messages.mjs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ConsoleDB, redactSensitiveText } from './console-db.mjs';
import { CodexStore } from './codex-store.mjs';
import { CodexRunner, buildExecEnv } from './runner.mjs';
import { SharedLiveAppBridge } from './live-client.mjs';
import { getCodexEnvironmentSnapshot, VALID_EFFORTS } from './engine-config.mjs';
import { QuotaTracker, localizeQuota } from './quota.mjs';
import { PluginUpdater } from './updater.mjs';
import { registerConsoleActions, collectGitDiff, inspectContext, diffLimits } from './console-actions.mjs';
import { registerCuHost } from './cu-host.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const PLUGIN_VERSION = JSON.parse(
  fs.readFileSync(path.join(PLUGIN_ROOT, 'package.json'), 'utf8')
).version;

function parseArgs(argv) {
  let dataDir = path.join(os.homedir(), '.local', 'state', 'codex-console');
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--data-dir' && argv[i + 1]) {
      dataDir = argv[++i];
    } else if (arg.startsWith('--data-dir=')) {
      dataDir = arg.slice('--data-dir='.length);
    } else if (arg.startsWith('--data_dir=')) {
      dataDir = arg.slice('--data_dir='.length);
    }
  }
  return { dataDir };
}

const { dataDir } = parseArgs(process.argv.slice(2));
const consoleDb = new ConsoleDB(dataDir);
const store = new CodexStore(consoleDb);
const runner = new CodexRunner(consoleDb);
const appBridge = new SharedLiveAppBridge({
  dataDir,
  getCodexBin: () => runner.codexBin,
  consoleDb,
  clientVersion: PLUGIN_VERSION,
});
const quotaTracker = new QuotaTracker({
  codexBin: runner.codexBin,
  env: buildExecEnv(),
  clientVersion: PLUGIN_VERSION,
  appBridge,
});
const updater = new PluginUpdater({
  pluginRoot: PLUGIN_ROOT,
  currentVersion: PLUGIN_VERSION,
  consoleDb,
  getActiveOpsCount: () => runner.activeOps.size + appBridge.getActiveCount(),
});

const APP_URI = 'ui://codex-console/app.html';
const APP_MIME = 'text/html;profile=mcp-app';

const PANE_META = {
  ui: { resourceUri: APP_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'Antigravity Lead Codex' },
      { type: 'global', title: 'Antigravity Lead Codex' },
    ],
  },
};

const APP_ONLY_META = {
  ui: { visibility: ['app'] },
};

const BOTH_META = {
  ui: { visibility: ['model', 'app'] },
};

function readAppHtml() {
  const htmlPath = process.env.CODEX_CONSOLE_HTML || path.join(PLUGIN_ROOT, 'dist', 'app.html');
  if (!fs.existsSync(htmlPath)) {
    const locale = consoleDb.getUiPrefs().locale;
    return `<!doctype html><html lang="${locale}"><body style="font-family:system-ui;padding:20px;background:#111318;color:#e5e7eb">
      <h3>${localeMessage(locale, 'Antigravity Lead Codex UI has not been built')}</h3>
      <p>${localeMessage(locale, 'Run {0} to build the console.', '<code>npm run build:ui</code>')}</p>
    </body></html>`;
  }
  return fs.readFileSync(htmlPath, 'utf8');
}

function ok(text, structuredContent) {
  return {
    content: [{ type: 'text', text }],
    structuredContent,
  };
}

function fail(error) {
  const message = redactSensitiveText(error.message || String(error));
  const displayMessage = redactSensitiveText(error.displayMessage || message);
  return {
    isError: true,
    content: [{ type: 'text', text: displayMessage }],
    structuredContent: { ok: false, code: error.code || 'console_error', error: message, message: displayMessage },
  };
}

function guarded(handler) {
  return async args => {
    try {
      return await withLocale(consoleDb.getUiPrefs().locale, () => handler(args));
    } catch (err) {
      return fail(err);
    }
  };
}

function resolveThreadEntry(threadId) {
  const res = store.resolveThread(threadId);
  if (res.ambiguous) throw consoleError('ambiguous_session', "Multiple Codex sessions match this prefix. Provide the full session ID.");
  if (!res.task) throw consoleError('session_not_found', "Codex session {0} was not found.", threadId);
  return res;
}

function resolveTask(threadId) {
  return resolveThreadEntry(threadId).task;
}

function applyLiveBridgeToTask(task, liveBridge) {
  if (!task || !liveBridge) return task;
  const hasPending = Boolean(liveBridge.connected && (liveBridge.pendingApprovals?.length || 0) > 0);
  if (hasPending) {
    return {
      ...task,
      liveBridge,
      status: { code: 'blocked', label: msg("Waiting for Brain"), tone: 'warning' },
    };
  }
  const liveActive = Boolean(liveBridge.connected && liveBridge.activeTurnId);
  return {
    ...task,
    liveBridge,
    ...(liveActive && task.status?.code !== 'running'
      ? { status: { code: 'running', label: msg("Running"), tone: 'info' } }
      : {}),
  };
}

function applyLiveBridgeToSnapshot(snap, bridgeStates) {
  if (!bridgeStates || !Object.keys(bridgeStates).length) {
    return { tasks: snap.tasks, stats: snap.stats };
  }
  let extraRunning = 0;
  const tasks = snap.tasks.map(t => {
    if (!Object.hasOwn(bridgeStates, t.id)) return t;
    const liveBridge = bridgeStates[t.id];
    const liveActive = Boolean(liveBridge?.connected && liveBridge?.activeTurnId);
    if (liveActive && !t.isSubagent && t.status?.code !== 'running') {
      extraRunning += 1;
    }
    return applyLiveBridgeToTask(t, liveBridge);
  });
  const stats = extraRunning > 0
    ? { ...snap.stats, runningCount: (snap.stats?.runningCount || 0) + extraRunning }
    : snap.stats;
  return { tasks, stats };
}

function compactSnapshotForWire(snap, {
  version,
  stats,
  tasks,
  bridgeStates,
  quota,
  uiPrefs,
  updateInfo,
  codexEnv,
  runtime,
}) {
  const wireTasks = (tasks || []).map(({ rawTitle, summary, ...rest }) => rest);
  const wireAgents = (snap.managedAgents || []).slice(0, 60).map(agent => (
    agent.summary && agent.summary.length > 480
      ? { ...agent, summary: `${agent.summary.slice(0, 480)}…` }
      : agent
  ));
  const { recentOps, ...restSnap } = snap;
  return {
    ...restSnap,
    version,
    stats,
    tasks: wireTasks,
    managedAgents: wireAgents,
    bridgeStates,
    quota,
    uiPrefs,
    updateInfo,
    codexEnv,
    runtime,
  };
}

function buildSnapshotResponse({ limit = 100, ifVersion = null } = {}) {
  const uiPrefs = consoleDb.getUiPrefs();
  const rawQuota = quotaTracker.getFastQuota();
  const updateInfo = updater.getCachedState({ autoEnabled: uiPrefs.autoCheckUpdates });
  const bridgeRev = appBridge.getRevision();
  const quotaKey = rawQuota?.available
    ? `${rawQuota.source || ''}:${rawQuota.updatedAtMs || 0}:${rawQuota.bottleneck?.remainingPercent ?? ''}`
    : `none:${rawQuota?.source || 'none'}`;
  const updateKey = `${updateInfo?.status || ''}:${updateInfo?.latestVersion || ''}:${updateInfo?.restartRequired ? 1 : 0}:${updateInfo?.autoCheckDue ? 1 : 0}`;
  const locale = currentLocale();
  if (ifVersion) {
    const cachedStoreVer = store.getSnapshotVersion({ limit });
    if (cachedStoreVer != null) {
      const version = `${cachedStoreVer}|${bridgeRev}|${quotaKey}|${updateKey}|${locale}|${runner.activeOps.size}`;
      if (version === ifVersion) {
        return { unchanged: true, version, fetchedAt: Date.now() };
      }
    }
  }
  const snap = store.getSnapshot({ limit });
  const quota = localizeQuota(rawQuota, locale);
  const bridgeStates = appBridge.getAllBridgeStates();
  const { tasks, stats } = applyLiveBridgeToSnapshot(snap, bridgeStates);
  const version = `${snap.version || 0}|${bridgeRev}|${quotaKey}|${updateKey}|${locale}|${runner.activeOps.size}`;
  return compactSnapshotForWire(snap, {
    version,
    stats,
    tasks,
    bridgeStates,
    quota,
    uiPrefs,
    updateInfo,
    codexEnv: getCodexEnvironmentSnapshot(),
    runtime: runner.getRuntimeInfo(),
  });
}

function ensureSession(task) {
  if (task.source === 'dispatch' && !task.sessionId) {
    throw consoleError('session_unlinked', "This dispatch task has no linked Codex session.");
  }
}

const server = new McpServer({
  name: 'codex-console',
  version: PLUGIN_VERSION,
}, { capabilities: { logging: {} } });
const cuHost = registerCuHost(server, { dataDir });
registerConsoleActions(server, { store, runner, consoleDb, appBridge, guarded, ok, meta: APP_ONLY_META });

// UI Resource
server.registerResource(
  'codex-console-app',
  APP_URI,
  {
    title: 'Antigravity Lead Codex',
    description: "Codex task console in the Antigravity side pane",
    mimeType: APP_MIME,
    _meta: { ui: { prefersBorder: false } },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: APP_MIME,
        text: readAppHtml(),
        _meta: { ui: { prefersBorder: false } },
      },
    ],
  })
);

// 1. Entrypoint tool (opens side pane / global view)
server.registerTool(
  'open_codex_console',
  {
    title: 'Antigravity Lead Codex',
    description:
      "Open the Antigravity and Codex console to inspect tasks and subagents, diagnose blockers, or send messages.",
    inputSchema: z.object({
      tab: z.enum(['tasks', 'overview', 'subagents', 'collab', 'settings']).optional().describe("Initially active tab"),
      threadId: z.string().optional().describe("Codex session to focus"),
      query: z.string().optional().describe("Initial search query"),
    }).strict(),
    _meta: PANE_META,
  },
  guarded(async (args = {}) => {
    await appBridge.syncRemote();
    const initialSnapshot = buildSnapshotResponse({ limit: 100 });
    const stats = initialSnapshot.stats;
    const summaryText =
      msg("Antigravity Lead Codex ({0}): {1} total threads, {2} loaded, ", initialSnapshot.connected ? msg("connected") : msg("disconnected"), stats.totalThreads, stats.loadedThreads) +
      msg("{0} CLI executions, {1} running, ", stats.execCount, stats.runningCount) +
      msg("{0} blocked goals, {1} managed agents, ", stats.goalBlockedCount, stats.managedCount) +
      msg("{0} cross-session bindings.", stats.collabCount);

    return ok(summaryText, {
      initialTab: args.tab || 'tasks',
      initialThreadId: args.threadId || null,
      initialQuery: args.query || '',
      connected: initialSnapshot.connected,
      stats,
      runtime: initialSnapshot.runtime,
      initialSnapshot,
    });
  })
);

// 2. Model + App: list tasks
server.registerTool(
  'list_codex_tasks',
  {
    title: "List Codex tasks",
    description: "Find local Codex CLI, Desktop and worktree sessions, goal blockers and managed agents.",
    inputSchema: z.object({
      query: z.string().optional().describe("Search by task, project, branch or path"),
      project: z.string().optional().describe("Filter by project"),
      status: z.string().optional().describe("Filter by status code, e.g. running, blocked, goal_active, exec_done, failed, interrupted or archived"),
      onlyExec: z.boolean().optional().describe("Show only CLI and worktree tasks"),
      includeSubagents: z.boolean().optional().describe("Include subagent threads"),
      limit: z.number().int().min(1).max(200).optional().describe("Maximum results (default 40)"),
    }).strict(),
    _meta: BOTH_META,
  },
  guarded(async (args = {}) => {
    await appBridge.syncRemote();
    const snap = store.getSnapshot({ limit: Math.max(120, args.limit || 40) });
    const { tasks: mergedTasks, stats } = applyLiveBridgeToSnapshot(snap, appBridge.getAllBridgeStates());
    let list = mergedTasks;
    if (!args.includeSubagents) {
      list = list.filter((t) => !t.isSubagent);
    }
    if (args.onlyExec) {
      list = list.filter((t) => t.isExec);
    }
    if (args.project) {
      list = list.filter((t) => t.projectName === args.project);
    }
    if (args.status) {
      list = list.filter((t) => t.status.code === args.status);
    }
    if (args.query) {
      const q = args.query.toLowerCase();
      list = list.filter((t) =>
        `${t.title} ${t.projectName} ${t.branch} ${t.cwd} ${t.goal?.objective || ''} ${t.id} ${t.model || ''}`
          .toLowerCase()
          .includes(q)
      );
    }
    const sliced = list.slice(0, args.limit || 40);
    const lines = sliced.map(
      (t) =>
        msg("- [{0}] {1} ({2}) | Project: {3} | Branch: {4} | Model: {5} | Tokens: {6}", t.status.label, t.title, t.id, t.projectName, t.branch || '-', t.model || '-', t.tokensUsed)
    );
    return ok(
      msg("Matched {0} Codex tasks (showing {1}):\n{2}", list.length, sliced.length, lines.join('\n')),
      { stats, totalMatched: list.length, tasks: sliced }
    );
  })
);

// 3. Model + App: get task detail
server.registerTool(
  'get_codex_task_detail',
  {
    title: "Get Codex task details",
    description: "Read the session goal, recent messages, queue, operations and cross-session bindings.",
    inputSchema: z.object({
      threadId: z.string().min(4).describe("Full Codex session UUID or eight-character prefix"),
    }).strict(),
    _meta: BOTH_META,
  },
  guarded(async ({ threadId }) => {
    await appBridge.syncRemote();
    const resolved = resolveThreadEntry(threadId);
    const detail = store.getThreadDetail(resolved.task.id, { resolved });
    if (!detail.task) {
      return fail(consoleError('session_not_found', "Codex session {0} was not found.", threadId));
    }
    const liveBridge = appBridge.getThreadBridgeState(detail.task.id);
    const task = applyLiveBridgeToTask(detail.task, liveBridge);
    const git = await runner.inspectGit(task.cwd);
    const summary =
      msg("Session {0} ({1})\n", task.title, task.shortId) +
      msg("Status: {0} | Project: {1} | Directory: {2}\n", task.status.label, task.projectName, task.cwd) +
      msg("Branch: {0} | Model: {1} | Tokens: {2}\n", task.branch || '-', task.model || '-', task.tokensUsed) +
      msg("Recent messages: {0} | Operations: {1} | Bindings: {2}", detail.messages.length, detail.ops.length, detail.bindings.length);
    return ok(summary, { ...detail, task, git, liveBridge });
  })
);

// 4. Model + App: read-only ask / diagnose blocker / adversarial review / rescue plan
server.registerTool(
  'ask_codex_readonly',
  {
    title: "Ask a read-only question or diagnose a blocker",
    description:
      "Ask in a temporary read-only Codex session, run an adversarial review, build a rescue plan, or diagnose the current goal.",
    inputSchema: z.object({
      threadId: z.string().min(4).describe("Target Codex session UUID"),
      prompt: z.string().optional().describe("Custom question (omit to diagnose the current blocker)"),
      preset: z.enum(['diagnose_blocker', 'adversarial_review', 'rescue_plan', 'custom']).optional().describe("Preset read-only prompt mode"),
      model: z.string().min(1).max(160).optional().describe("Optional model ID override"),
      effort: z.enum(VALID_EFFORTS).optional().describe("Optional reasoning effort override"),
      serviceTier: z.enum(['auto', 'standard', 'fast', 'priority', 'flex']).optional().describe("Optional service tier override"),
      idleTimeoutSec: z.number().int().min(0).max(3600).optional().describe("Optional idle watchdog timeout in seconds (0 disables)"),
      waitMs: z.number().int().min(0).max(25000).optional().describe("Optional milliseconds (up to 25000) to wait synchronously for fast answers"),
    }).strict(),
    _meta: BOTH_META,
  },
  guarded(async ({ threadId, prompt, preset, model, effort, serviceTier, idleTimeoutSec, waitMs = 0 }) => {
    const match = resolveTask(threadId);
    ensureSession(match);

    let effectivePrompt = prompt?.trim() || '';
    let opType = 'readonly_ask';
    let label = msg("question");
    if (preset === 'adversarial_review') {
      effectivePrompt = effectivePrompt ? `${msg(ADVERSARIAL_REVIEW_PROMPT)}\n\n${effectivePrompt}` : msg(ADVERSARIAL_REVIEW_PROMPT);
      opType = 'adversarial_review';
      label = msg("adversarial review");
    } else if (preset === 'rescue_plan') {
      effectivePrompt = effectivePrompt ? `${msg(RESCUE_PLAN_PROMPT)}\n\n${effectivePrompt}` : msg(RESCUE_PLAN_PROMPT);
      opType = 'rescue_plan';
      label = msg("rescue plan");
    } else if (preset === 'diagnose_blocker' || !effectivePrompt) {
      effectivePrompt = msg(DIAGNOSE_BLOCKER_PROMPT);
      opType = 'diagnose_blocker';
      label = msg("diagnosis");
    }
    const startedOp = runner.startReadonlyAsk({
      threadId: match.id,
      prompt: effectivePrompt,
      cwd: match.cwd,
      opType,
      model,
      effort,
      serviceTier,
      idleTimeoutSec,
    });
    const op = waitMs > 0 ? (await runner.waitForOp(startedOp.id, waitMs)) || startedOp : startedOp;
    const summaryText = op.status !== 'running' && op.outputText
      ? `${msg("Operation status: {0}", op.status)}\n\n${op.outputText}`
      : msg("Started read-only {0} for {1} [{2}]. Check console_get_op for operation {3}.", label, match.title, match.shortId, op.id);

    return ok(summaryText, { op });
  })
);

// 5. Model + App: send message (queue / resume / dispatch_resume / readonly)
server.registerTool(
  'send_codex_message',
  {
    title: "Send a message to Codex",
    description: "Deliver instructions via codex queue --resume, codex exec resume, dispatch.py resume or a read-only question.",
    inputSchema: z.object({
      threadId: z.string().min(4).describe("Target Codex session UUID"),
      message: z.string().min(1).describe("Message or instructions to send"),
      mode: z.enum(['queue', 'steer', 'resume', 'dispatch_resume', 'readonly']).optional().describe("Delivery mode (default queue; steer directs an active interactive turn)"),
      allowDuplicate: z.boolean().optional().describe("Allow duplicate delivery within 60 seconds"),
      network: z.boolean().optional().describe("Enable workspace-write networking for dispatch_resume (default true)"),
      networkApproved: z.boolean().optional().describe("Backward-compatible flag"),
      model: z.string().min(1).max(160).optional().describe("Optional model ID override"),
      effort: z.enum(VALID_EFFORTS).optional().describe("Optional reasoning effort override"),
      serviceTier: z.enum(['auto', 'standard', 'fast', 'priority', 'flex']).optional().describe("Optional service tier override"),
      idleTimeoutSec: z.number().int().min(0).max(3600).optional().describe("Optional idle watchdog timeout in seconds (0 disables)"),
      waitMs: z.number().int().min(0).max(25000).optional().describe("Optional milliseconds (up to 25000) to wait synchronously"),
    }).strict(),
    _meta: BOTH_META,
  },
  guarded(async ({
    threadId,
    message,
    mode = 'queue',
    allowDuplicate = false,
    network = true,
    networkApproved = true,
    model = '',
    effort = '',
    serviceTier = '',
    idleTimeoutSec = null,
    waitMs = 0,
  }) => {
    await appBridge.syncRemote();
    const match = resolveTask(threadId);
    ensureSession(match);
    if (mode !== 'readonly' && consoleDb.getThreadPref(match.id)?.settled) {
      consoleDb.setThreadPref(match.id, { settled: false });
    }

    if (mode === 'steer') {
      const active = appBridge.getThreadBridgeState(match.id);
      if (active?.connected && active?.activeTurnId) {
        const res = await appBridge.steerActiveTurn({ threadId: match.id, input: message });
        return ok(msg("Sent steer instruction to active turn."), res);
      }
      const res = await appBridge.startOrResumeInteractiveTurn({
        threadId: match.id,
        cwd: match.cwd,
        prompt: message,
        model,
        effort,
        serviceTier,
      });
      return ok(msg("Started interactive turn for {0}.", match.shortId), res);
    }

    const startedOp = await runner.sendMessage({
      threadId: match.id,
      message,
      mode,
      cwd: match.cwd,
      allowDuplicate,
      taskId: match.dispatchTask?.taskId || null,
      network,
      networkApproved,
      model,
      effort,
      serviceTier,
      idleTimeoutSec,
    });
    const op = waitMs > 0 ? (await runner.waitForOp(startedOp.id, waitMs)) || startedOp : startedOp;
    return ok(
      msg("Message submitted ({0}, {1}, operation {2}).", mode, op.status, op.id)
        + (op.outputText ? `\n\n${op.outputText}` : '')
        + (op.errorText ? "\n" + op.errorText : ""),
      { op }
    );
  })
);

// 6. Model + App: spawn managed worker via dispatch.py
server.registerTool(
  'spawn_codex_worker',
  {
    title: "Start a managed Codex subagent",
    description:
      "Start dispatch.py in an isolated Git worktree with structured handoff context. Tip: for long-running tasks that should automatically wake up the conversation on completion or mid-turn question, launch dispatch.py directly via run_command (WaitMsBeforeAsync: 500).",
    inputSchema: z.object({
      cwd: z.string().min(1).describe("Absolute repository or working directory path"),
      prompt: z.string().min(1).describe("Task goal and instructions for the Codex worker"),
      title: z.string().max(160).optional().describe("Clean short task title shown in console"),
      context: z.string().max(16000).optional().describe("Distilled conversation background and architectural decisions"),
      files: z.union([z.string().max(2000), z.array(z.string().max(260)).max(60)]).optional().describe("Owned file/module paths for non-overlapping parallel work"),
      contract: z.string().max(8000).optional().describe("Shared cross-module interface contract"),
      verify: z.union([z.string().max(2000), z.array(z.string().max(400)).max(20)]).optional().describe("Verification/test commands to run before completing"),
      model: z.string().min(1).max(160).optional().describe("Optional model ID (selected automatically by default)"),
      effort: z.enum(VALID_EFFORTS).optional().describe("Optional reasoning effort override"),
      serviceTier: z.enum(['auto', 'standard', 'fast', 'priority', 'flex']).optional().describe("Optional service tier override (fast/priority for high speed)"),
      warmupMode: z.enum(['auto', 'copy', 'symlink', 'off']).optional().describe("Worktree dependency warmup mode (default auto)"),
      warmupPaths: z.union([z.string().max(1000), z.array(z.string().max(240)).max(32)]).optional().describe("Optional custom relative paths to warm into isolated worktrees"),
      idleTimeoutSec: z.number().int().min(0).max(3600).optional().describe("Idle watchdog timeout in seconds (0 disables)"),
      preset: z.enum(['default', 'rescue']).optional().describe("Use rescue for stalled task recovery with high effort"),
      taskId: z.string().optional().describe("Optional custom dispatch task ID"),
      difficulty: z.enum(['auto', 'low', 'medium', 'hard', 'extreme']).optional(),
      quality: z.enum(['smart', 'max', 'balanced']).optional(),
      isolation: z.enum(['worktree', 'inplace', 'auto']).optional(),
      network: z.boolean().optional().describe("Enable workspace-write networking (default true)"),
      networkApproved: z.boolean().optional().describe("Backward-compatible flag"),
      approvalPolicy: z.enum(['on-request', 'on-failure', 'never']).optional().describe("Codex approval policy (default on-failure)"),
      changeKey: z.string().optional().describe("Optional change or goal key for cross-session binding"),
      goalTitle: z.string().optional().describe("Optional goal title"),
      waitMs: z.number().int().min(0).max(25000).optional().describe("Optional milliseconds (up to 25000) to wait synchronously"),
    }).strict(),
    _meta: BOTH_META,
  },
  guarded(async (args) => {
    const startedOp = runner.spawnWorker(args);
    const op = args.waitMs > 0 ? (await runner.waitForOp(startedOp.id, args.waitMs)) || startedOp : startedOp;
    const effNet = args.network !== false;
    return ok(
      msg("Started managed agent (operation {0}, directory {1}, policy {2}/{3}/{4}/{5}{6}).", op.id, args.cwd, args.quality || 'smart', args.difficulty || 'auto', args.isolation || 'worktree', args.approvalPolicy || 'on-failure', effNet ? '/network' : '')
        + (op.outputText ? `\n\n${op.outputText}` : ''),
      { op }
    );
  })
);

// 6b. Model + App: stop a running managed console operation
server.registerTool(
  'console_stop_op',
  {
    title: "Stop a background operation",
    description: "Stop a running diagnosis, resume or managed subagent process group.",
    inputSchema: z.object({
      opId: z.string().min(3).describe("Background operation ID"),
      reason: z.string().optional().describe("Optional reason for stopping"),
    }).strict(),
    _meta: BOTH_META,
  },
  guarded(async ({ opId, reason }) => {
    const res = runner.stopOp(opId, reason || msg("Stopped manually"));
    return ok(
      res.alreadyFinished
        ? msg("Operation {0} already ended ({1}).", opId, res.op.status)
        : msg("Stopped operation {0}.", opId),
      res
    );
  })
);

// 7. Model + App: SQLite cross-session collaboration bindings
server.registerTool(
  'manage_collab_binding',
  {
    title: "Manage cross-session bindings",
    description:
      "Link a change or structured goal to a Codex session and record handoffs.",
    inputSchema: z.object({
      action: z.enum(['list', 'upsert', 'delete', 'log_message']),
      id: z.string().optional().describe("Binding ID to update, delete or log against"),
      changeKey: z.string().optional().describe("Change or task key (e.g. feat-codex-console)"),
      goalTitle: z.string().optional().describe("Goal description"),
      threadId: z.string().optional().describe("Linked Codex thread ID"),
      taskId: z.string().optional().describe("Linked dispatch task ID"),
      ownerRole: z.enum(['codex', 'antigravity', 'shared']).optional().describe("Responsible role"),
      status: z.enum(['active', 'blocked', 'reviewing', 'completed', 'archived', 'unknown', 'parse_error']).optional(),
      repoPath: z.string().optional(),
      branch: z.string().optional(),
      notes: z.string().optional(),
      messageContent: z.string().optional().describe("Handoff message for log_message"),
      author: z.string().optional(),
    }).strict(),
    _meta: BOTH_META,
  },
  guarded(async (args) => {
    if (args.action === 'list') {
      const bindings = consoleDb.listBindings({ threadId: args.threadId || null });
      return ok(msg("{0} cross-session bindings.", bindings.length), { bindings });
    }
    if (args.action === 'upsert') {
      if (!args.changeKey?.trim()) return fail(consoleError('missing_change_key', "upsert requires changeKey"));
      const binding = consoleDb.upsertBinding({
        id: args.id || null,
        changeKey: args.changeKey.trim(),
        goalTitle: args.goalTitle || args.changeKey.trim(),
        threadId: args.threadId || null,
        taskId: args.taskId || null,
        ownerRole: args.ownerRole || 'codex',
        status: args.status || 'active',
        repoPath: args.repoPath || null,
        branch: args.branch || null,
        notes: args.notes || '',
      });
      return ok(msg("Saved binding {0} -> {1}", binding.changeKey, binding.threadId || msg("unbound")), { binding });
    }
    if (args.action === 'delete') {
      if (!args.id) return fail(consoleError('missing_binding_id', "delete requires a binding ID"));
      const res = consoleDb.deleteBinding(args.id);
      return ok(msg("Deleted binding {0}", args.id), res);
    }
    if (args.action === 'log_message') {
      if (!args.messageContent?.trim()) return fail(consoleError('missing_message', "log_message requires messageContent"));
      const message = consoleDb.addCollabMessage({
        bindingId: args.id || null,
        threadId: args.threadId || null,
        direction: 'handoff',
        author: args.author || 'antigravity',
        content: args.messageContent.trim(),
      });
      return ok(msg("Recorded handoff ({0})", message.id), { message });
    }
    return fail(consoleError('unsupported_action', "Unsupported action: {0}", args.action));
  })
);

// 8. App-only tools (high-frequency UI polling & local state mutations)
server.registerTool(
  'console_snapshot',
  {
    title: 'Console Snapshot',
    description: "Read the live console snapshot (app only)",
    inputSchema: z.object({
      limit: z.number().int().min(10).max(250).optional(),
      ifVersion: z.string().max(160).optional(),
    }).strict(),
    _meta: APP_ONLY_META,
  },
  guarded(async ({ limit = 100, ifVersion = null } = {}) => {
    await appBridge.syncRemote();
    return ok(msg("Snapshot loaded"), buildSnapshotResponse({ limit, ifVersion }));
  })
);

server.registerTool(
  'console_ui_prefs',
  {
    title: "Console preferences",
    description: "Read, save or reset local console preferences.",
    inputSchema: z.object({
      action: z.enum(['get', 'save', 'reset']).optional(),
      prefs: z.object({
        locale: z.enum(['en', 'zh-CN']).optional(),
        uiStyle: z.enum(['minimal', 'glow']).optional(),
        catEnabled: z.boolean().optional(),
        catLinkTaskStatus: z.boolean().optional(),
        progressCardEnabled: z.boolean().optional(),
        traceDisplayMode: z.enum(['grouped', 'expanded']).optional(),
        autoCheckUpdates: z.boolean().optional(),
        defaultModel: z.string().max(160).optional(),
        defaultEffort: z.enum(VALID_EFFORTS).optional(),
        fastMode: z.boolean().optional(),
        warmupMode: z.enum(['auto', 'copy', 'symlink', 'off']).optional(),
        idleTimeoutSec: z.number().int().min(0).max(3600).optional(),
        notifySound: z.boolean().optional(),
      }).strict().optional(),
    }).strict(),
    _meta: BOTH_META,
  },
  guarded(async ({ action = 'get', prefs = {} } = {}) => {
    if (action === 'reset' || action === 'save') {
      const uiPrefs = action === 'reset' ? consoleDb.resetUiPrefs() : consoleDb.setUiPrefs(prefs);
      return ok(localeMessage(uiPrefs.locale, action === 'reset' ? 'Restored default preferences' : 'Saved preferences'), { uiPrefs });
    }
    return ok(msg("Console preferences"), { uiPrefs: consoleDb.getUiPrefs() });
  })
);

server.registerTool(
  'console_check_update',
  {
    title: 'Check Plugin Updates',
    description: "Check GitHub Releases for a newer version of Antigravity Lead Codex (app only)",
    inputSchema: z.object({
      force: z.boolean().optional(),
    }).strict(),
    _meta: APP_ONLY_META,
  },
  guarded(async ({ force = false } = {}) => {
    const uiPrefs = consoleDb.getUiPrefs();
    const updateInfo = await updater.checkForUpdates({ force, autoEnabled: uiPrefs.autoCheckUpdates });
    const summary = updateInfo.restartRequired
      ? msg("Update v{0} installed. Restart the plugin service or Antigravity.", updateInfo.installedVersion)
      : updateInfo.hasUpdate
        ? msg("New version available: v{0}", updateInfo.latestVersion)
        : msg("Up to date (v{0})", updateInfo.currentVersion);
    return ok(summary, { updateInfo });
  })
);

server.registerTool(
  'console_apply_update',
  {
    title: 'Install Latest Plugin Release',
    description: "Download and verify the latest GitHub Release, update installed plugin components, and trigger or prompt a plugin service reload (app only)",
    inputSchema: z.object({}).strict(),
    _meta: APP_ONLY_META,
  },
  guarded(async () => {
    const uiPrefs = consoleDb.getUiPrefs();
    const result = await updater.applyUpdate({ autoEnabled: uiPrefs.autoCheckUpdates });
    const summary = result.updated
      ? result.reloadDeferred
        ? msg("Updated to v{0}. Deferred reload while {1} active task(s) are running.", result.installedVersion, result.activeOpsCount || 1)
        : result.reloadTriggered
          ? msg("Updated to v{0}. Reloading the plugin service now.", result.installedVersion)
          : msg("Updated to v{0}. Restart the plugin service or Antigravity to finish.", result.installedVersion)
      : msg("Already on the latest version (v{0}).", result.installedVersion);
    return ok(summary, result);
  })
);

server.registerTool(
  'console_refresh_quota',
  {
    title: 'Refresh Codex Quota Live',
    description: "Query live Codex quota windows and reset times (app only)",
    inputSchema: z.object({}).strict(),
    _meta: APP_ONLY_META,
  },
  guarded(async () => {
    const quota = localizeQuota(await quotaTracker.refreshLive(), currentLocale());
    return ok(msg("Quota refreshed"), { quota });
  })
);

server.registerTool(
  'console_toggle_pin',
  {
    title: 'Toggle Pin / Hide / Settle / Rename Thread',
    description: "Pin, hide, settle/reopen or rename one session, or settle/hide many at once with threadIds.",
    inputSchema: z.object({
      threadId: z.string().min(4).optional(),
      threadIds: z.array(z.string().min(4)).min(1).max(300).optional(),
      pinned: z.boolean().optional(),
      hidden: z.boolean().optional(),
      settled: z.boolean().optional(),
      customTitle: z.string().optional(),
    }).strict(),
    _meta: APP_ONLY_META,
  },
  guarded(async ({ threadId, threadIds, pinned, hidden, settled, customTitle }) => {
    if (Boolean(threadId) === Boolean(threadIds)) {
      throw consoleError('invalid_arguments', "Provide either threadId or threadIds.");
    }
    if (threadIds && (pinned !== undefined || customTitle !== undefined)) {
      throw consoleError('invalid_arguments', "Batch updates support only settled and hidden.");
    }
    const applyPref = (id, patch) => {
      let stopped = false;
      if (patch.settled === true) {
        try {
          const resolved = store.resolveThread(id);
          const stopRes = runner.stopManagedTask({
            threadId: resolved?.task?.id || id,
            taskId: resolved?.task?.dispatchTask?.taskId || null,
          });
          stopped = Boolean(stopRes?.stopped);
        } catch {
          // External or already inactive thread; continue marking settled.
        }
      }
      return { pref: consoleDb.setThreadPref(id, patch), stopped };
    };
    if (threadIds) {
      const ids = [...new Set(threadIds)];
      let stoppedCount = 0;
      for (const id of ids) {
        if (applyPref(id, { hidden, settled }).stopped) stoppedCount++;
      }
      return ok(msg("Task preference updated"), { updatedCount: ids.length, stoppedCount });
    }
    const { pref, stopped } = applyPref(threadId, { pinned, hidden, settled, customTitle });
    return ok(msg("Task preference updated"), { pref, stoppedActive: stopped });
  })
);

server.registerTool(
  'console_get_op',
  {
    title: 'Get Background Operation',
    description: "Inspect a background operation's status and output (optionally waiting up to waitMs)",
    inputSchema: z.object({
      opId: z.string().min(3).describe("Background operation ID"),
      waitMs: z.number().int().min(0).max(25000).optional().describe("Optional milliseconds (up to 25000) to wait if still running"),
    }).strict(),
    _meta: BOTH_META,
  },
  guarded(async ({ opId, waitMs = 0 }) => {
    const op = waitMs > 0 ? await runner.waitForOp(opId, waitMs) : consoleDb.getOp(opId);
    if (!op) return fail(consoleError('operation_not_found', "Operation {0} was not found.", opId));
    return ok(
      msg("Operation status: {0}", op.status) + (op.outputText ? `\n\n${op.outputText}` : ''),
      { op }
    );
  })
);

server.registerTool(
  'console_git_inspect',
  {
    title: 'Inspect Git & Worktree',
    description: "Inspect the session Git branch, worktree state, and scoped file changes.",
    inputSchema: z.object({
      threadId: z.string().min(1).optional(),
      cwd: z.string().min(1).optional(),
      ...diffLimits,
    }).strict(),
    _meta: APP_ONLY_META,
  },
  guarded(async args => {
    const ctx = inspectContext(store, args);
    const git = await runner.inspectGit(ctx.cwd);
    if (git.isGit) {
      const diff = await collectGitDiff(ctx, args);
      const statuses = new Map(git.files.map(f => [f.file, f]));
      git.files = diff.files.map(f => ({ ...statuses.get(f.path), file: f.path, ...f }));
      git.truncated = diff.truncated;
    }
    return ok(msg("Git inspection complete"), { git });
  })
);

server.registerTool(
  'console_start_interactive',
  {
    title: 'Start interactive Codex session',
    description: "Start or resume a live bidirectional Codex app-server turn with real-time steering and approval control (app only)",
    inputSchema: z.object({
      threadId: z.string().min(4).max(256).optional(),
      cwd: z.string().min(1).max(1024).optional(),
      prompt: z.string().min(1),
      model: z.string().min(1).max(160).optional(),
      effort: z.enum(VALID_EFFORTS).optional(),
      serviceTier: z.enum(['auto', 'standard', 'fast', 'priority', 'flex']).optional(),
      approvalPolicy: z.enum(['on-request', 'on-failure', 'never', 'untrusted']).optional(),
      sandbox: z.enum(['read-only', 'workspace-write']).optional(),
    }).strict(),
    _meta: APP_ONLY_META,
  },
  guarded(async ({ threadId, cwd, prompt, model, effort, serviceTier, approvalPolicy, sandbox }) => {
    let resolvedId = null;
    let resolvedCwd = cwd || null;
    if (threadId) {
      const match = resolveTask(threadId);
      ensureSession(match);
      resolvedId = match.id;
      resolvedCwd = resolvedCwd || match.cwd;
      if (consoleDb.getThreadPref(match.id)?.settled) {
        consoleDb.setThreadPref(match.id, { settled: false });
      }
    }
    const res = await appBridge.startOrResumeInteractiveTurn({
      threadId: resolvedId,
      cwd: resolvedCwd,
      prompt,
      model,
      effort,
      serviceTier,
      approvalPolicy,
      sandbox,
    });
    return ok(msg("Started interactive turn for {0}.", (res.threadId || '').slice(0, 8) || 'session'), res);
  })
);

server.registerTool(
  'console_steer_turn',
  {
    title: 'Steer active Codex turn',
    description: "Inject a real-time mid-turn steering instruction into an active Codex app-server turn (app only)",
    inputSchema: z.object({
      threadId: z.string().min(4).max(256),
      input: z.string().min(1),
    }).strict(),
    _meta: APP_ONLY_META,
  },
  guarded(async ({ threadId, input }) => {
    const match = resolveTask(threadId);
    const res = await appBridge.steerActiveTurn({ threadId: match.id, input });
    return ok(msg("Sent steer instruction to active turn."), res);
  })
);

server.registerTool(
  'console_respond_approval',
  {
    title: 'Respond to Codex approval or question',
    description: "Approve, decline, or answer a pending Codex app-server approval, user-input, or ask_brain question",
    inputSchema: z.object({
      threadId: z.string().min(4).max(256),
      requestId: z.string().min(1).max(128).optional(),
      decision: z.enum(['accept', 'acceptForSession', 'decline', 'cancel']).optional(),
      answer: z.string().optional(),
      answers: z.record(z.string(), z.union([z.string(), z.array(z.string()), z.object({ answers: z.array(z.string()) })])).optional(),
      scope: z.enum(['turn', 'session']).optional(),
    }).strict(),
    _meta: BOTH_META,
  },
  guarded(async ({ threadId, requestId = 'latest', decision, answer, answers, scope }) => {
    await appBridge.syncRemote();
    const match = resolveTask(threadId);
    const res = await appBridge.respondApproval({
      threadId: match.id,
      requestId,
      decision,
      answer,
      answers,
      scope,
    });
    return ok(msg("Submitted approval decision ({0}).", res.decision), res);
  })
);

server.registerTool(
  'console_interrupt_turn',
  {
    title: 'Stop managed operation',
    description: "Interrupt an active bidirectional Codex app-server turn (app only)",
    inputSchema: z.object({
      threadId: z.string().min(4).max(256),
    }).strict(),
    _meta: APP_ONLY_META,
  },
  guarded(async ({ threadId }) => {
    const match = resolveTask(threadId);
    const res = await appBridge.interruptTurn({ threadId: match.id });
    return ok(msg("Stop managed operation"), res);
  })
);

let shuttingDown = false;
function gracefulShutdown(signalName) {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    cuHost.close();
    appBridge.shutdownAll();
    runner.shutdownAll(msg("MCP server received {0}. Managed processes stopped.", signalName));
    store.close();
  } finally {
    consoleDb.close();
  }
}

process.on('SIGINT', () => {
  gracefulShutdown('SIGINT');
  process.exit(0);
});
process.on('SIGTERM', () => {
  gracefulShutdown('SIGTERM');
  process.exit(0);
});
process.on('exit', () => {
  gracefulShutdown('exit');
});

async function main() {
  const transport = new StdioServerTransport();
  await cuHost.start();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('[codex-console] fatal error:', err);
  process.exit(1);
});
