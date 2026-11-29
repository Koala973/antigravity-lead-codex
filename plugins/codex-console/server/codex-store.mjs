import { consoleError, msg } from '../shared/server-messages.mjs';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { buildThreadProgress, unwrapStructuredReply } from './progress-summary.mjs';
import { stripExtendedPathPrefix } from './path-utils.mjs';

const REQUIRED_STATE_COLUMNS = ['id', 'updated_at', 'cwd', 'source'];
const DEFAULT_STALE_IN_PROGRESS_MS = 2 * 60 * 60 * 1000;

function staleInProgressThresholdMs() {
  const n = Number(process.env.CODEX_CONSOLE_STALE_TURN_MS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_STALE_IN_PROGRESS_MS;
}

function readRolloutTailOutcome(rolloutPath) {
  const clean = stripExtendedPathPrefix(rolloutPath);
  if (!clean) return { mtimeMs: 0, outcome: null };
  let stat;
  try {
    stat = fs.statSync(clean, { throwIfNoEntry: false });
  } catch {
    return { mtimeMs: 0, outcome: null };
  }
  if (!stat?.isFile()) return { mtimeMs: 0, outcome: null };
  const mtimeMs = Number(stat.mtimeMs || 0);
  if (!stat.size) return { mtimeMs, outcome: null };
  let fd;
  try {
    const readLen = Math.min(stat.size, 8192);
    const start = stat.size - readLen;
    const buf = Buffer.alloc(readLen);
    fd = fs.openSync(clean, 'r');
    const bytesRead = fs.readSync(fd, buf, 0, readLen, start);
    const tail = buf.toString('utf8', 0, bytesRead);
    let outcome = null;
    for (const rawLine of tail.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith('{')) continue;
      let parsed;
      try { parsed = JSON.parse(line); } catch { continue; }
      const eventType = parsed?.type === 'event_msg' ? parsed?.payload?.type : parsed?.type;
      if (eventType === 'task_complete' || eventType === 'turn.completed') outcome = 'completed';
      else if (eventType === 'turn_aborted' || eventType === 'turn.failed' || eventType === 'shutdown') outcome = 'interrupted';
      else if (eventType === 'task_started' || eventType === 'turn.started') outcome = null;
    }
    return { mtimeMs, outcome };
  } catch {
    return { mtimeMs, outcome: null };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function resolveEffectiveTurnStatus(thread, latestTurn, latestReplyMeta, dispatchTask, threadOps) {
  const raw = latestTurn?.status || null;
  if (raw !== 'inProgress') return raw;
  if (dispatchTask?.status === 'running') return 'inProgress';
  if (threadOps?.some(op => op.status === 'running' && ['exec_resume', 'dispatch_resume', 'spawn_worker'].includes(op.opType))) {
    return 'inProgress';
  }
  if (thread.archived) return 'interrupted';

  const { mtimeMs: rolloutMtimeMs, outcome } = readRolloutTailOutcome(thread.rollout_path);
  if (outcome) return outcome;

  const updatedMs = Number(thread.updated_at_ms || (thread.updated_at ? thread.updated_at * 1000 : 0));
  const startedMs = Number(latestTurn.started_at ? latestTurn.started_at * 1000 : 0);
  const lastActivityMs = Math.max(updatedMs, startedMs, rolloutMtimeMs);
  if (lastActivityMs > 0 && Date.now() - lastActivityMs > staleInProgressThresholdMs()) {
    if (latestReplyMeta?.turnId && latestReplyMeta.turnId === latestTurn.turn_id && latestReplyMeta.isFinal) {
      return 'completed';
    }
    return 'interrupted';
  }
  return 'inProgress';
}

function stateDir(configured, defaultDir) {
  const value = configured || defaultDir;
  return value === '~' ? os.homedir()
    : value.startsWith('~/') || value.startsWith('~\\') ? path.join(os.homedir(), value.slice(2)) : value;
}

function queryReadOnlyDb(dbFile, fn, fallback) {
  if (!dbFile || !fs.existsSync(dbFile)) {
    return { ok: true, missing: true, value: fallback, error: null };
  }
  let db = null;
  try {
    db = new DatabaseSync(dbFile, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000;');
    return { ok: true, missing: false, value: fn(db), error: null };
  } catch (err) {
    return { ok: false, missing: false, value: fallback, error: err?.message || String(err) };
  } finally {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
    }
  }
}

function withReadOnlyDb(dbFile, fn, fallback, errors) {
  const result = queryReadOnlyDb(dbFile, fn, fallback);
  if (!result.ok) {
    const error = consoleError('database_query_failed', 'Query failed in {0}: {1}', path.basename(dbFile), result.error);
    error.displayMessage = msg('Query failed in {0}: {1}', path.basename(dbFile), msg(result.error));
    if (!errors) throw error;
    errors.push(error.displayMessage);
  }
  return result.value;
}

function tableColumns(db, tableName) {
  return new Set(db.prepare(`PRAGMA table_info(${tableName})`).all().map(r => r.name));
}

function tableNames(db) {
  return new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(r => r.name));
}

function readDispatchState(statePath) {
  if (!fs.existsSync(statePath)) return { tasks: {} };
  try {
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return raw && typeof raw === 'object' ? raw : { tasks: {} };
  } catch {
    return { tasks: {} };
  }
}

function dispatchRunDirs(runDir) {
  if (!runDir) return [];
  try {
    const turns = fs.readdirSync(runDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith('turn-'))
      .map(entry => path.join(runDir, entry.name))
      .sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs);
    return [runDir, ...turns];
  } catch {
    return [];
  }
}

function readRunResult(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8')); }
  catch { return null; }
}

function readDispatchRunResult(runDir) {
  for (const dir of dispatchRunDirs(runDir).reverse()) {
    const result = readRunResult(dir);
    if (result) return result;
  }
  return null;
}

function dispatchMessages(record, task) {
  const messages = [];
  function append(turnId, type, text, createdAtMs) {
    if (typeof text === 'string' && text.trim()) messages.push({
      id: `${turnId}-${type}`, turnId, ordinal: messages.length + 1, type, createdAtMs, text: text.slice(0, 4000),
    });
  }
  for (const dir of dispatchRunDirs(record?.run_dir).slice(-20)) {
    const turnId = path.basename(dir);
    let prompt;
    try { prompt = fs.readFileSync(path.join(dir, 'prompt.txt'), 'utf8'); } catch { /* Older runs may lack a prompt. */ }
    const result = readRunResult(dir);
    append(turnId, 'userMessage', prompt || result?.prompt || (dir === record.run_dir && record.prompt), task.createdAtMs);
    append(turnId, 'agentMessage', result?.report?.summary || result?.summary, task.updatedAtMs);
  }
  if (!messages.length) append(task.id, 'userMessage', record?.prompt, task.createdAtMs);
  if (!messages.some(m => m.type === 'agentMessage')) append(task.id, 'agentMessage', task.summary, task.updatedAtMs);
  return messages;
}

function parseWorktreeLabel(cwd) {
  if (!cwd) return null;
  const norm = stripExtendedPathPrefix(String(cwd)).replace(/\\/g, '/');
  let m = norm.match(/\/worktrees\/([^/]+)\/([^/]+)$/);
  if (m) return `${m[1]}/${m[2]}`;
  m = norm.match(/\.codex\/worktrees\/([^/]+)/);
  if (m) return m[1];
  m = norm.match(/\/worktrees\/([^/]+)/);
  if (m) return m[1];
  return null;
}

function parseSubagentMeta(row) {
  const isSub =
    row.thread_source === 'subagent' ||
    (typeof row.source === 'string' && row.source.startsWith('{"subagent"'));
  if (!isSub) return { isSubagent: false, parentThreadId: null, agentPath: row.agent_path || null };
  let parentThreadId = null;
  let agentPath = row.agent_path || null;
  let nickname = row.agent_nickname || null;
  try {
    if (typeof row.source === 'string' && row.source.startsWith('{')) {
      const parsed = JSON.parse(row.source);
      const spawn = parsed?.subagent?.thread_spawn;
      if (spawn) {
        parentThreadId = spawn.parent_thread_id || null;
        agentPath = spawn.agent_path || agentPath;
        nickname = spawn.agent_nickname || nickname;
      }
    }
  } catch {
    // ignore
  }
  return { isSubagent: true, parentThreadId, agentPath, nickname };
}

function cleanDisplayTitle({ customTitle, threadName, dispatchTask, rawTitle, preview, agentNickname, agentPath, id }) {
  if (customTitle && customTitle.trim()) return customTitle.trim();
  if (threadName && threadName.trim()) return threadName.trim();
  if (dispatchTask?.task_id && (!rawTitle || rawTitle.startsWith('Read docs/BLACKBOARD.md'))) {
    const repo = dispatchTask.repo_root ? path.basename(dispatchTask.repo_root) : '';
    return repo ? `${repo} · ${dispatchTask.task_id}` : dispatchTask.task_id;
  }
  if (agentNickname || agentPath) {
    const roleTag = agentPath ? agentPath.replace(/^\/root\//, '') : '';
    if (agentNickname && roleTag) return `${agentNickname} (${roleTag})`;
  }
  const candidate = (rawTitle || preview || '').replace(/\s+/g, ' ').trim();
  if (!candidate) {
    if (dispatchTask?.task_id) return dispatchTask.task_id;
    return `Thread ${id.slice(0, 8)}`;
  }
  const stripped = candidate
    .replace(/^Read\s+docs\/BLACKBOARD\.md\s+thoroughly\s+first\s*(and|\.)?\s*/i, '')
    .trim();
  const base = stripped || candidate;
  return base.length > 72 ? `${base.slice(0, 70)}…` : base;
}

function deriveProjectName(row, projectsById, projectRoots, dispatchTask) {
  if (row.project_id && projectsById.has(row.project_id)) {
    return projectsById.get(row.project_id);
  }
  if (dispatchTask?.repo_root) {
    return path.basename(stripExtendedPathPrefix(dispatchTask.repo_root));
  }
  const cwd = stripExtendedPathPrefix(row.cwd || '');
  const rawNormCwd = cwd.replace(/\\/g, '/');
  const normCwd = process.platform === 'win32' ? rawNormCwd.toLowerCase() : rawNormCwd;
  for (const pr of projectRoots) {
    const rawPr = stripExtendedPathPrefix(String(pr.path || '')).replace(/\\/g, '/');
    const normPr = process.platform === 'win32' ? rawPr.toLowerCase() : rawPr;
    if (normPr && (normCwd === normPr || normCwd.startsWith(normPr + '/'))) {
      return pr.projectName;
    }
  }
  if (rawNormCwd.includes('/worktrees/')) {
    const m = rawNormCwd.match(/\/worktrees\/([^/]+)/);
    if (m) return m[1];
  }
  if (cwd && cwd !== '/' && cwd !== '/private/tmp' && cwd !== '/tmp') {
    return path.basename(cwd);
  }
  return cwd || msg("Uncategorized project");
}

function parseItemJson(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return null; }
}

function formatToolCall(obj) {
  const args = parseItemJson(obj.arguments) ?? obj.arguments;
  const preview = args?.url || args?.path || args?.file_path || args?.query || args?.target?.url || args?.target?.path;
  const name = [obj.server, obj.tool].filter(Boolean).join('.') || msg("Tool call");
  const first = name + (typeof preview === 'string' ? ' ' + preview.replace(/\s+/g, ' ').slice(0, 100) : '') +
    (obj.status ? ` [${obj.status}]` : '');
  const lines = [first];
  if (args != null) lines.push(msg("Arguments ") + (typeof args === 'string' ? args : JSON.stringify(args)).slice(0, 800));
  const result = obj.result;
  const resultText = typeof result === 'string' ? result : result?.text ||
    (Array.isArray(result?.content) && result.content.map(part => part?.text).filter(Boolean).join('\n'));
  if (typeof resultText === 'string' && resultText.trim()) lines.push(msg("Result ") + resultText.trim().slice(0, 1200));
  if (obj.error?.message) lines.push(msg("Error ") + String(obj.error.message).slice(0, 400));
  return lines.join('\n');
}

function formatWebSearch(obj) {
  const query = obj.query || obj.action?.query || obj.action?.queries?.[0];
  const results = obj.results ?? obj.action?.results;
  const count = obj.resultCount ?? (Array.isArray(results) ? results.length : null);
  const lines = [((typeof query === 'string' ? query.trim() : query?.query) || msg("Web search")) +
    (Number.isInteger(count) ? msg(" · {0} results", count) : '')];
  for (const result of (Array.isArray(results) ? results : []).slice(0, 3)) {
    if (!result) continue;
    let domain = result.domain;
    try { domain ||= new URL(result.url).hostname; } catch { /* Some results only have a title. */ }
    const line = [result.title, domain].filter(Boolean).join(' · ');
    if (line) lines.push(line);
  }
  return lines.join('\n');
}

function extractTextFromItem(itemType, itemJson) {
  const obj = parseItemJson(itemJson);
  if (!obj) return '';
  if (itemType === 'mcpToolCall') return formatToolCall(obj);
  if (itemType === 'webSearch') return formatWebSearch(obj);
  if (itemType === 'agentMessage' || itemType === 'plan') {
    return typeof obj.text === 'string' ? obj.text : '';
  }
  if (itemType === 'userMessage') {
    if (Array.isArray(obj.content)) {
      return obj.content
        .filter((c) => c && (c.type === 'text' || typeof c.text === 'string'))
        .map((c) => c.text || '')
        .join('\n');
    }
    return typeof obj.text === 'string' ? obj.text : '';
  }
  if (itemType === 'commandExecution') {
    return `$ ${obj.command || ''}${obj.status ? ` [${obj.status}]` : ''}`;
  }
  if (itemType === 'fileChange') {
    const files = Array.isArray(obj.changes)
      ? obj.changes.filter(c => c?.path).map(c => `${c.kind?.type || (typeof c.kind === 'string' ? c.kind : 'edit')}: ${c.path}`)
      : [];
    return files.join('\n');
  }
  if (itemType === 'reasoning') {
    if (Array.isArray(obj.summary) && obj.summary.length) {
      return obj.summary.map(part => typeof part === 'string' ? part : part?.text).filter(Boolean).join(' / ');
    }
    return '';
  }
  return '';
}

function historyMessage(row) {
  const obj = parseItemJson(row.item_json);
  const text = extractTextFromItem(row.item_type, obj);
  const message = { id: row.item_id, turnId: row.turn_id, ordinal: row.rollout_ordinal,
    type: row.item_type, createdAtMs: row.created_at_ms, text };
  if (row.item_type === 'agentMessage') {
    message.text = unwrapStructuredReply(text);
    message.phase = obj?.phase ?? null;
  }
  return message;
}

function readSubAgentItems(db, threadId) {
  return db.prepare(`
    SELECT item_json, rollout_ordinal, created_at_ms FROM thread_items
    WHERE thread_id = ? AND item_type = 'subAgentActivity'
    ORDER BY rollout_ordinal DESC LIMIT 40
  `).all(threadId).map(row => ({
    ...parseItemJson(row.item_json), ordinal: row.rollout_ordinal, createdAtMs: row.created_at_ms,
  }));
}

function computeEffectiveStatus({ thread, goal, latestTurn, dispatchTask, effectiveTurnStatus = null }) {
  const turnStatus = effectiveTurnStatus ?? latestTurn?.status ?? null;
  const dispatchTerminal =
    dispatchTask &&
    ['completed', 'failed', 'cleaned', 'partial_cleaned', 'cancelled', 'timed_out', 'stopped', 'partial', 'blocked'].includes(
      dispatchTask.status
    );

  if (dispatchTask?.status === 'running' || (!dispatchTerminal && !thread.archived && turnStatus === 'inProgress')) {
    return { code: 'running', label: msg("Running"), tone: 'info' };
  }
  if (goal?.status === 'blocked') {
    return { code: 'blocked', label: msg("Goal blocked"), tone: 'warning' };
  }
  if (goal?.status === 'usage_limited' || goal?.status === 'budget_limited') {
    return { code: 'limited', label: msg("Quota limited"), tone: 'danger' };
  }
  if (goal?.status === 'active') {
    return { code: 'goal_active', label: msg("Goal active"), tone: 'info' };
  }
  if (goal?.status === 'paused') {
    return { code: 'paused', label: msg("Goal paused"), tone: 'muted' };
  }
  if (goal?.status === 'complete') {
    return { code: 'complete', label: msg("Goal completed"), tone: 'success' };
  }
  if (
    (!dispatchTerminal && turnStatus === 'failed') ||
    dispatchTask?.status === 'failed' ||
    dispatchTask?.status === 'timed_out'
  ) {
    return { code: 'failed', label: msg("Failed"), tone: 'danger' };
  }
  if (dispatchTask?.status === 'cleaned' || dispatchTask?.status === 'partial_cleaned') {
    return {
      code: 'exec_done',
      label: dispatchTask.status === 'partial_cleaned'
        ? msg("Partially cleaned (branch retained)")
        : dispatchTask.exit_code === 124 ? msg("Cleaned after timeout") : msg("CLI cleaned"),
      tone: dispatchTask.status === 'partial_cleaned' ? 'warning' : 'muted',
    };
  }
  if (dispatchTask?.status === 'blocked' || dispatchTask?.status === 'partial') {
    return { code: 'blocked', label: dispatchTask.status === 'partial' ? msg("Partially completed") : msg("Task blocked"), tone: 'warning' };
  }
  if (['stopped', 'cancelled'].includes(dispatchTask?.status)) {
    return { code: 'stopped', label: msg("Stopped"), tone: 'muted' };
  }
  if (thread.archived) {
    return { code: 'archived', label: msg("Archived"), tone: 'muted' };
  }
  if (!dispatchTask && turnStatus === 'interrupted') {
    return { code: 'stopped', label: msg("Stopped"), tone: 'muted' };
  }
  if (thread.source === 'exec' || dispatchTask?.status === 'completed') {
    return { code: 'exec_done', label: msg("CLI completed"), tone: 'success' };
  }
  if (turnStatus === 'completed') {
    return { code: 'completed', label: msg("Completed"), tone: 'success' };
  }
  return { code: 'idle', label: msg("Ready"), tone: 'muted' };
}

export class CodexStore {
  constructor(consoleDb) {
    this.consoleDb = consoleDb;
    this.codexHome = stateDir(process.env.CODEX_HOME, '~/.codex');
    this.dispatchFile = path.join(stateDir(process.env.AGY_DISPATCH_STATE_DIR, '~/.local/state/multi-agent-dispatch'), 'state.json');
    this.stateDbPath = path.join(this.codexHome, 'state_5.sqlite');
    this.goalsDbPath = path.join(this.codexHome, 'goals_1.sqlite');
    this.queueDbPath = path.join(this.codexHome, 'queue_1.sqlite');
    this.historyDbPath = path.join(this.codexHome, 'thread_history_1.sqlite');
  }

  _probeSchemas() {
    const warnings = [];
    const errors = [];

    const stateProbe = queryReadOnlyDb(
      this.stateDbPath,
      (db) => {
        const tables = tableNames(db);
        if (!tables.has('threads')) {
          return { missingTable: 'threads', missingColumns: [], hasUpdatedAtMs: false };
        }
        const cols = tableColumns(db, 'threads');
        const missingColumns = REQUIRED_STATE_COLUMNS.filter(col => !cols.has(col));
        return {
          missingTable: null,
          missingColumns,
          hasUpdatedAtMs: cols.has('updated_at_ms'),
        };
      },
      null
    );
    if (!stateProbe.ok) {
      errors.push(msg("Could not read state_5.sqlite: {0}", stateProbe.error));
    } else if (!stateProbe.missing && stateProbe.value) {
      if (stateProbe.value.missingTable) {
        warnings.push(msg("Required table \"{0}\" is missing from state_5.sqlite. The Codex schema may have changed.", stateProbe.value.missingTable));
      } else if (stateProbe.value.missingColumns.length) {
        warnings.push(msg("Required columns ({0}) are missing from state_5.sqlite.threads. The Codex schema may be incompatible.", stateProbe.value.missingColumns.join(', ')));
      }
    }

    for (const [file, tables] of [
      [this.goalsDbPath, { thread_goals: ['thread_id'] }],
      [this.queueDbPath, { queued_items: ['thread_id', 'id', 'payload_json', 'queue_order', 'created_at_ms'] }],
      [this.historyDbPath, {
        thread_turns: ['thread_id', 'turn_id', 'rollout_ordinal', 'status', 'started_at', 'completed_at', 'duration_ms', 'error_json'],
        thread_items: ['thread_id', 'turn_id', 'item_id', 'rollout_ordinal', 'created_at_ms', 'item_type', 'item_json'],
      }],
    ]) {
      const result = queryReadOnlyDb(file, db => {
        for (const [table, required] of Object.entries(tables)) {
          const columns = tableColumns(db, table);
          const missing = required.filter(column => !columns.has(column));
          if (missing.length) warnings.push(msg("Required columns ({2}) are missing from {0}.{1}.", path.basename(file), table, missing.join(', ')));
        }
      }, null);
      if (!result.ok) errors.push(msg("Could not read {0}: {1}", path.basename(file), result.error));
    }

    return {
      schemaWarning: warnings.length ? warnings.join('；') : null,
      dbError: errors.length ? errors.join('；') : null,
      hasUpdatedAtMs: Boolean(stateProbe.value?.hasUpdatedAtMs),
    };
  }

  getHealth() {
    const probe = this._probeSchemas();
    return {
      codexHome: this.codexHome,
      stateDbExists: fs.existsSync(this.stateDbPath),
      goalsDbExists: fs.existsSync(this.goalsDbPath),
      queueDbExists: fs.existsSync(this.queueDbPath),
      historyDbExists: fs.existsSync(this.historyDbPath),
      dispatchStateExists: fs.existsSync(this.dispatchFile),
      schemaWarning: probe.schemaWarning,
      dbError: probe.dbError,
    };
  }

  _loadDispatchTasks() {
    const dispatchState = readDispatchState(this.dispatchFile);
    return Object.entries(dispatchState.tasks || {})
      .filter(([, task]) => task && typeof task === 'object' && (
        task.backend ? ['codex', 'auto'].includes(task.backend) : !String(task.session_id || '').startsWith('sess_')
      ))
      .map(([id, task]) => ({ ...task, task_id: task.task_id || id }));
  }

  _buildTaskCard(row, {
    pref,
    goal,
    dispatchTask,
    latestTurn,
    latestReplyMeta,
    durationMs,
    latestReplyText,
    spawnEdge,
    childEdges,
    projectsById,
    projectRoots,
    queuedCount,
    threadBindings,
    threadOps,
  }) {
    const subMeta = parseSubagentMeta(row);
    const isSubagent = subMeta.isSubagent || Boolean(spawnEdge);
    const cleanCwd = stripExtendedPathPrefix(row.cwd || '');
    const cleanWorktree = stripExtendedPathPrefix(dispatchTask?.worktree_path || '');
    const projectName = deriveProjectName(row, projectsById, projectRoots, dispatchTask);
    const worktreeLabel = parseWorktreeLabel(cleanCwd || cleanWorktree);
    const effectiveTurnStatus = resolveEffectiveTurnStatus(row, latestTurn, latestReplyMeta, dispatchTask, threadOps);
    const status = computeEffectiveStatus({ thread: row, goal, latestTurn, dispatchTask, effectiveTurnStatus });
    const updatedMs = row.updated_at_ms || (row.updated_at ? row.updated_at * 1000 : 0);
    const createdMs = row.created_at_ms || (row.created_at ? row.created_at * 1000 : updatedMs);
    const durationSec = goal?.time_used_seconds
      ? Number(goal.time_used_seconds)
      : Math.round((durationMs || Math.max(0, updatedMs - createdMs)) / 1000);

    const pinned = pref ? pref.pinned : Boolean(row.is_pinned);
    const title = cleanDisplayTitle({
      customTitle: pref?.customTitle,
      threadName: row.name,
      dispatchTask,
      rawTitle: row.title,
      preview: row.preview,
      agentNickname: subMeta.nickname || row.agent_nickname,
      agentPath: subMeta.agentPath,
      id: row.id,
    });

    const latestReplyRaw = unwrapStructuredReply(latestReplyText || row.preview || '');
    const latestReply = latestReplyRaw.replace(/\s+/g, ' ').trim().slice(0, 220);

    const isManagedDispatch =
      Boolean(dispatchTask) ||
      (row.git_branch || '').startsWith('agy-worker/') ||
      (row.cwd || '').includes('multi-agent-dispatch');
    const isExec = row.source === 'exec' || row.originator === 'codex_exec' || isManagedDispatch;

    return {
      id: row.id,
      shortId: row.id.slice(0, 8),
      title,
      customTitle: pref?.customTitle || null,
      rawTitle: (row.title || '').slice(0, 400),
      projectName,
      worktreeLabel,
      cwd: cleanCwd,
      branch: row.git_branch || dispatchTask?.branch || '',
      model: row.model || dispatchTask?.model || '',
      reasoningEffort: row.reasoning_effort || dispatchTask?.effort || '',
      source: row.source || '',
      originator: row.originator || '',
      isExec,
      isManagedDispatch,
      isAgyDispatched: isExec,
      isSubagent,
      parentThreadId: subMeta.parentThreadId || spawnEdge?.parent_thread_id || null,
      childCount: childEdges.length,
      agentNickname: subMeta.nickname || row.agent_nickname || null,
      agentRole: row.agent_role || null,
      pinned,
      pinnedAt: pref?.pinnedAt || null,
      hidden: Boolean(pref?.hidden),
      archived: Boolean(row.archived),
      tokensUsed: Number(goal?.tokens_used || row.tokens_used || 0),
      durationSec,
      createdAtMs: createdMs,
      updatedAtMs: updatedMs,
      status,
      goal: goal
        ? {
            goalId: goal.goal_id,
            objective: goal.objective,
            status: goal.status,
            tokenBudget: goal.token_budget,
            tokensUsed: goal.tokens_used,
            timeUsedSeconds: goal.time_used_seconds,
            updatedAtMs: goal.updated_at_ms,
          }
        : null,
      queuedCount,
      latestReply,
      latestTurnStatus: effectiveTurnStatus || null,
      dispatchTask: dispatchTask
        ? {
            taskId: dispatchTask.task_id,
            status: dispatchTask.status,
            difficulty: dispatchTask.difficulty,
            branch: dispatchTask.branch,
            worktreePath: cleanWorktree || dispatchTask.worktree_path,
            worktreeExists: cleanWorktree ? fs.existsSync(cleanWorktree) : false,
            repoRoot: stripExtendedPathPrefix(dispatchTask.repo_root || ''),
            isolation: dispatchTask.isolation,
            sandbox: dispatchTask.sandbox,
            approvalPolicy: dispatchTask.approval_policy || null,
            exitCode: dispatchTask.exit_code,
          }
        : null,
      bindingCount: threadBindings.length,
      changeKeys: threadBindings.map((b) => b.changeKey),
      runningOpsCount: threadOps.filter((o) => o.status === 'running').length,
    };
  }

  _buildSyntheticDispatchCard(record, { pref, result, projectsById, projectRoots, threadBindings, threadOps }) {
    const id = record.session_id || record.task_id;
    const cwd = stripExtendedPathPrefix(record.workdir || record.worktree_path || record.original_cwd || record.repo_root || '');
    const cleanWorktree = stripExtendedPathPrefix(record.worktree_path || '');
    const summary = result?.report?.summary || result?.summary || record.report?.summary || record.summary || '';
    const model = record.model || result?.model_used || '';
    const updatedAtMs = Date.parse(record.updated_at || record.created_at) || 0;
    const createdAtMs = Date.parse(record.created_at) || updatedAtMs;
    const title = cleanDisplayTitle({ customTitle: pref?.customTitle, dispatchTask: record, rawTitle: record.title || record.prompt, id });
    const status = computeEffectiveStatus({ thread: {}, dispatchTask: record });
    return {
      id, shortId: id.slice(0, 8), sessionId: record.session_id || null,
      title, customTitle: pref?.customTitle || null, rawTitle: record.title || title,
      projectName: deriveProjectName({ cwd }, projectsById, projectRoots, record), cwd, branch: record.branch || '',
      worktreeLabel: parseWorktreeLabel(cleanWorktree || cwd), model,
      reasoningEffort: record.effort || '', source: 'dispatch', originator: 'codex_exec',
      isExec: true, isManagedDispatch: true, isAgyDispatched: true, isSubagent: false, childCount: 0, parentThreadId: null,
      pinned: Boolean(pref?.pinned), hidden: Boolean(pref?.hidden), pinnedAt: pref?.pinnedAt || null, archived: false,
      tokensUsed: Number(result?.usage?.total_tokens || 0), durationSec: Math.max(0, Math.round((updatedAtMs - createdAtMs) / 1000)),
      createdAtMs, updatedAtMs, status, goal: null, queuedCount: 0, summary, latestReply: summary.slice(0, 220),
      latestTurnStatus: record.status,
      dispatchTask: {
        taskId: record.task_id, status: record.status, difficulty: record.difficulty,
        branch: record.branch, worktreePath: cleanWorktree || record.worktree_path,
        worktreeExists: cleanWorktree ? fs.existsSync(cleanWorktree) : false,
        repoRoot: stripExtendedPathPrefix(record.repo_root || ''),
        isolation: record.isolation, sandbox: record.sandbox, approvalPolicy: record.approval_policy || null,
        exitCode: record.exit_code,
      },
      bindingCount: threadBindings.length, changeKeys: threadBindings.map(b => b.changeKey),
      runningOpsCount: threadOps.filter(op => op.status === 'running').length,
    };
  }

  getSnapshot({ limit = 160, threadId = null } = {}) {
    const prefsMap = this.consoleDb.getAllPrefs();
    const dispatchTasksList = this._loadDispatchTasks();
    const dispatchBySession = new Map(dispatchTasksList.filter(t => t.session_id).map(t => [t.session_id, t]));
    const includedIds = [...dispatchBySession.keys()];
    if (threadId) includedIds.push(threadId);

    const probe = this._probeSchemas();
    const stateWarnings = probe.schemaWarning ? [probe.schemaWarning] : [];
    const dbErrors = probe.dbError ? [probe.dbError] : [];

    // 1. Read state_5.sqlite with unified COALESCE(updated_at_ms, updated_at * 1000) ordering
    const orderExpr = probe.hasUpdatedAtMs ? 'COALESCE(updated_at_ms, updated_at * 1000)' : 'updated_at';
    const stateQuery = queryReadOnlyDb(
      this.stateDbPath,
      (db) => {
        const tables = tableNames(db);
        if (!tables.has('threads')) {
          return { projects: [], roots: [], threads: [], totalThreads: 0, spawnEdges: [] };
        }
        const cols = tableColumns(db, 'threads');
        if (REQUIRED_STATE_COLUMNS.some(col => !cols.has(col))) {
          return { projects: [], roots: [], threads: [], totalThreads: 0, spawnEdges: [] };
        }
        const projects = tables.has('projects') ? db.prepare('SELECT id, name FROM projects').all() : [];
        const roots = tables.has('project_roots') && tables.has('projects') ? db.prepare(`
          SELECT pr.project_id, pr.path, p.name AS project_name
          FROM project_roots pr
          JOIN projects p ON p.id = pr.project_id
        `).all() : [];
        const threads = db.prepare(`
          SELECT * FROM threads
          WHERE id IN (SELECT id FROM threads ORDER BY ${orderExpr} DESC LIMIT ?)
             OR id IN (SELECT value FROM json_each(?))
          ORDER BY ${orderExpr} DESC
        `).all(limit, JSON.stringify(includedIds));
        const totalRow = db.prepare('SELECT COUNT(*) AS c FROM threads').get();
        let spawnEdges = [];
        if (tables.has('thread_spawn_edges') && threads.length) {
          const ids = threads.map(t => t.id);
          const ph = ids.map(() => '?').join(',');
          spawnEdges = db.prepare(`
            SELECT parent_thread_id, child_thread_id, status
            FROM thread_spawn_edges
            WHERE parent_thread_id IN (${ph}) OR child_thread_id IN (${ph})
          `).all(...ids, ...ids);
        }
        return { projects, roots, threads, totalThreads: totalRow?.c || threads.length, spawnEdges };
      },
      { projects: [], roots: [], threads: [], totalThreads: 0, spawnEdges: [] }
    );
    if (!stateQuery.ok) dbErrors.push(msg("Query failed in state_5.sqlite: {0}", stateQuery.error));
    const stateData = stateQuery.value;

    const projectsById = new Map(stateData.projects.map((p) => [p.id, p.name]));
    const projectRoots = stateData.roots
      .map((r) => ({ path: r.path, projectName: r.project_name }))
      .sort((a, b) => b.path.length - a.path.length);

    const spawnByChild = new Map();
    const childrenByParent = new Map();
    for (const edge of stateData.spawnEdges) {
      spawnByChild.set(edge.child_thread_id, edge);
      const list = childrenByParent.get(edge.parent_thread_id) || [];
      list.push(edge);
      childrenByParent.set(edge.parent_thread_id, list);
    }

    const threadIds = stateData.threads.map((t) => t.id);

    // 2. Read goals_1.sqlite filtered by loaded threadIds (no full-table scan)
    const goalsMap = threadIds.length ? withReadOnlyDb(
      this.goalsDbPath,
      (db) => {
        const ph = threadIds.map(() => '?').join(',');
        const rows = db.prepare(`SELECT * FROM thread_goals WHERE thread_id IN (${ph})`).all(...threadIds);
        return new Map(rows.map((r) => [r.thread_id, r]));
      },
      new Map(), dbErrors
    ) : new Map();

    // 3. Read queue_1.sqlite filtered by loaded threadIds
    const queueCountMap = threadIds.length ? withReadOnlyDb(
      this.queueDbPath,
      (db) => {
        const ph = threadIds.map(() => '?').join(',');
        const rows = db.prepare(
          `SELECT thread_id, COUNT(*) AS cnt FROM queued_items WHERE thread_id IN (${ph}) GROUP BY thread_id`
        ).all(...threadIds);
        return new Map(rows.map((r) => [r.thread_id, r.cnt]));
      },
      new Map(), dbErrors
    ) : new Map();

    // 4. Read latest turn + latest agent reply in thread_history_1.sqlite for loaded threads
    const { latestTurnMap, durationMap, latestReplyMap, latestReplyMetaMap } = this._fetchThreadActivityBatch(threadIds, dbErrors);

    // 5. Read console ops & collab bindings
    const recentOps = this.consoleDb.listOps({ limit: 80 });
    const opsByThread = new Map();
    for (const op of recentOps) {
      if (!op.threadId) continue;
      const arr = opsByThread.get(op.threadId) || [];
      arr.push(op);
      opsByThread.set(op.threadId, arr);
    }

    const bindings = this.consoleDb.listBindings({ limit: 200 });
    const bindingsByThread = new Map();
    for (const b of bindings) {
      if (!b.threadId) continue;
      const arr = bindingsByThread.get(b.threadId) || [];
      arr.push(b);
      bindingsByThread.set(b.threadId, arr);
    }

    // 6. Assemble Codex task cards
    const tasks = stateData.threads.map((row) =>
      this._buildTaskCard(row, {
        pref: prefsMap.get(row.id) || null,
        goal: goalsMap.get(row.id) || null,
        dispatchTask: dispatchBySession.get(row.id) || null,
        latestTurn: latestTurnMap.get(row.id) || null,
        latestReplyMeta: latestReplyMetaMap.get(row.id) || null,
        durationMs: durationMap.get(row.id) || 0,
        latestReplyText: latestReplyMap.get(row.id) || '',
        spawnEdge: spawnByChild.get(row.id) || null,
        childEdges: childrenByParent.get(row.id) || [],
        projectsById,
        projectRoots,
        queuedCount: queueCountMap.get(row.id) || 0,
        threadBindings: bindingsByThread.get(row.id) || [],
        threadOps: opsByThread.get(row.id) || [],
      })
    );

    const byId = new Map(tasks.map(task => [task.id, task]));
    const results = new Map();
    for (const record of dispatchTasksList) {
      const result = readDispatchRunResult(record.run_dir);
      results.set(record.task_id, result);
      const id = record.session_id || record.task_id;
      if (byId.has(id)) continue;
      const card = this._buildSyntheticDispatchCard(record, {
        pref: prefsMap.get(id) || null,
        result,
        projectsById,
        projectRoots,
        threadBindings: bindingsByThread.get(id) || [],
        threadOps: opsByThread.get(id) || [],
      });
      byId.set(id, card);
      tasks.push(card);
    }
    tasks.sort((a, b) => b.updatedAtMs - a.updatedAtMs);

    const managedAgents = dispatchTasksList
      .map((t) => {
        const result = results.get(t.task_id);
        const linkedThread = byId.get(t.session_id || t.task_id);
        const cleanRepo = stripExtendedPathPrefix(t.repo_root || t.original_cwd || '');
        const cleanWt = stripExtendedPathPrefix(t.worktree_path || t.workdir || '');
        return {
          kind: 'dispatch',
          id: t.task_id,
          taskId: t.task_id,
          threadId: linkedThread?.id || t.session_id || null,
          title:
            linkedThread?.title ||
            `${path.basename(cleanRepo)} · ${t.task_id}`,
          projectName: cleanRepo ? path.basename(cleanRepo) : '',
          status: t.status || linkedThread?.status?.code || 'unknown',
          model: t.model || linkedThread?.model || '',
          effort: t.effort || '',
          difficulty: t.difficulty || '',
          branch: t.branch || '',
          worktreePath: cleanWt,
          repoRoot: stripExtendedPathPrefix(t.repo_root || t.original_cwd || ''),
          isolation: t.isolation || '',
          sandbox: t.sandbox || '',
          approvalPolicy: t.approval_policy || null,
          exitCode: t.exit_code ?? null,
          createdAt: t.created_at,
          updatedAt: t.updated_at,
          tokensUsed: linkedThread?.tokensUsed || 0,
          summary:
            result?.report?.summary ||
            result?.summary ||
            linkedThread?.latestReply ||
            '',
          changedFiles: result?.report?.files_modified || result?.changed_files || [],
          verificationPassed: Boolean(result?.report?.verification_passed),
          risks: result?.report?.risks_or_followups || [],
          worktreeExists: t.worktree_path ? fs.existsSync(stripExtendedPathPrefix(t.worktree_path)) : false,
        };
      })
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));

    const nonSubagentTasks = tasks.filter((t) => !t.isSubagent);
    const schemaWarning = stateWarnings.length ? [...new Set(stateWarnings)].join('；') : null;
    const dbError = dbErrors.length ? [...new Set(dbErrors)].join('；') : null;
    const health = {
      codexHome: this.codexHome,
      stateDbExists: fs.existsSync(this.stateDbPath),
      goalsDbExists: fs.existsSync(this.goalsDbPath),
      queueDbExists: fs.existsSync(this.queueDbPath),
      historyDbExists: fs.existsSync(this.historyDbPath),
      dispatchStateExists: fs.existsSync(this.dispatchFile),
      schemaWarning,
      dbError,
    };
    const stats = {
      totalThreads: stateData.totalThreads + tasks.length - stateData.threads.length,
      loadedThreads: tasks.length,
      visibleThreads: nonSubagentTasks.filter(t => !t.hidden).length,
      agyCount: nonSubagentTasks.filter((t) => t.isAgyDispatched).length,
      execCount: tasks.filter((t) => t.isExec).length,
      runningCount: tasks.filter((t) => t.status.code === 'running').length,
      goalBlockedCount: tasks.filter((t) => t.status.code === 'blocked').length,
      goalActiveCount: tasks.filter((t) => t.status.code === 'goal_active').length,
      pinnedCount: tasks.filter((t) => t.pinned).length,
      managedCount: managedAgents.length,
      subagentThreadCount: tasks.filter((t) => t.isSubagent).length,
      collabCount: bindings.length,
      runningOpsCount: recentOps.filter((o) => o.status === 'running').length,
    };

    const projects = [...new Set(tasks.map((t) => t.projectName).filter(Boolean))].sort();
    const worktrees = [...new Set(tasks.map((t) => t.worktreeLabel).filter(Boolean))].sort();

    return {
      connected: health.stateDbExists && !dbError && !schemaWarning,
      schemaWarning,
      dbError,
      health,
      stats,
      filters: { projects, worktrees },
      tasks,
      managedAgents,
      bindings,
      recentOps: recentOps.slice(0, 25),
      fetchedAt: Date.now(),
    };
  }

  _fetchThreadActivityBatch(threadIds, dbErrors) {
    const latestTurnMap = new Map();
    const durationMap = new Map();
    const latestReplyMap = new Map();
    const latestReplyMetaMap = new Map();
    if (!threadIds.length) return { latestTurnMap, durationMap, latestReplyMap, latestReplyMetaMap };

    withReadOnlyDb(
      this.historyDbPath,
      (db) => {
        const placeholders = threadIds.map(() => '?').join(',');
        const turnRows = db.prepare(`
          SELECT thread_id, turn_id, status, started_at, completed_at, duration_ms, rollout_ordinal
          FROM thread_turns
          WHERE thread_id IN (${placeholders})
          ORDER BY thread_id, rollout_ordinal DESC
        `).all(...threadIds);

        for (const row of turnRows) {
          if (!latestTurnMap.has(row.thread_id)) {
            latestTurnMap.set(row.thread_id, row);
          }
          if (row.duration_ms) {
            durationMap.set(row.thread_id, (durationMap.get(row.thread_id) || 0) + Number(row.duration_ms));
          }
        }

        const replyRows = db.prepare(`
          SELECT ti.thread_id, ti.turn_id, ti.item_json
          FROM thread_items ti
          INNER JOIN (
            SELECT thread_id, MAX(rollout_ordinal) AS max_ord
            FROM thread_items
            WHERE thread_id IN (${placeholders}) AND item_type = 'agentMessage'
            GROUP BY thread_id
          ) latest
            ON ti.thread_id = latest.thread_id AND ti.rollout_ordinal = latest.max_ord
          WHERE ti.item_type = 'agentMessage'
        `).all(...threadIds);

        for (const r of replyRows) {
          const text = extractTextFromItem('agentMessage', r.item_json);
          if (text) latestReplyMap.set(r.thread_id, text);
          const parsed = parseItemJson(r.item_json);
          latestReplyMetaMap.set(r.thread_id, {
            turnId: r.turn_id || null,
            isFinal: parsed?.phase !== 'commentary',
          });
        }
      },
      null, dbErrors
    );

    return { latestTurnMap, durationMap, latestReplyMap, latestReplyMetaMap };
  }

  /**
   * Resolve a single thread by exact ID, task_id, or unambiguous prefix directly
   * without scanning 200+ threads via getSnapshot().
   */
  resolveThread(threadIdOrPrefix) {
    const dispatchTasksList = this._loadDispatchTasks();
    const stateMatch = withReadOnlyDb(
      this.stateDbPath,
      (db) => {
        const tables = tableNames(db);
        if (!tables.has('threads')) throw new Error("Missing threads table");
        const cols = tableColumns(db, 'threads');
        if (REQUIRED_STATE_COLUMNS.some(col => !cols.has(col))) {
          throw new Error("Required threads columns are missing");
        }
        const exact = db.prepare('SELECT * FROM threads WHERE id = ? LIMIT 1').get(threadIdOrPrefix) || null;
        let matches = exact ? [exact] : db.prepare('SELECT * FROM threads WHERE id LIKE ? LIMIT 5').all(`${threadIdOrPrefix}%`);
        const projects = tables.has('projects') ? db.prepare('SELECT id, name FROM projects').all() : [];
        const roots = tables.has('project_roots') && tables.has('projects') ? db.prepare(`
          SELECT pr.project_id, pr.path, p.name AS project_name
          FROM project_roots pr
          JOIN projects p ON p.id = pr.project_id
        `).all() : [];
        let spawnEdge = null;
        let childEdges = [];
        if (matches.length === 1 && tables.has('thread_spawn_edges')) {
          const tid = matches[0].id;
          spawnEdge = db.prepare('SELECT parent_thread_id, child_thread_id, status FROM thread_spawn_edges WHERE child_thread_id = ? LIMIT 1').get(tid) || null;
          childEdges = db.prepare('SELECT parent_thread_id, child_thread_id, status FROM thread_spawn_edges WHERE parent_thread_id = ?').all(tid);
        }
        return { exact, matches, projects, roots, spawnEdge, childEdges };
      },
      { exact: null, matches: [], projects: [], roots: [], spawnEdge: null, childEdges: [] }
    );

    const projectsById = new Map(stateMatch.projects.map(p => [p.id, p.name]));
    const projectRoots = stateMatch.roots
      .map(r => ({ path: r.path, projectName: r.project_name }))
      .sort((a, b) => b.path.length - a.path.length);

    if (stateMatch.matches.length > 1) {
      return { ambiguous: true, task: null, dispatchRecord: null };
    }
    if (stateMatch.matches.length === 1) {
      const row = stateMatch.matches[0];
      const dispatchTask = dispatchTasksList.find(t => t.session_id === row.id || t.task_id === row.id) || null;
      const goal = withReadOnlyDb(
        this.goalsDbPath,
        db => db.prepare('SELECT * FROM thread_goals WHERE thread_id = ? LIMIT 1').get(row.id) || null,
        null
      );
      const queuedCount = withReadOnlyDb(
        this.queueDbPath,
        db => db.prepare('SELECT COUNT(*) AS cnt FROM queued_items WHERE thread_id = ?').get(row.id)?.cnt || 0,
        0
      );
      const { latestTurnMap, durationMap, latestReplyMap, latestReplyMetaMap } = this._fetchThreadActivityBatch([row.id]);
      const ops = this.consoleDb.listOps({ threadId: row.id, limit: 25 });
      const bindings = this.consoleDb.listBindings({ threadId: row.id, limit: 20 });
      const task = this._buildTaskCard(row, {
        pref: this.consoleDb.getThreadPref(row.id),
        goal,
        dispatchTask,
        latestTurn: latestTurnMap.get(row.id) || null,
        latestReplyMeta: latestReplyMetaMap.get(row.id) || null,
        durationMs: durationMap.get(row.id) || 0,
        latestReplyText: latestReplyMap.get(row.id) || '',
        spawnEdge: stateMatch.spawnEdge,
        childEdges: stateMatch.childEdges,
        projectsById,
        projectRoots,
        queuedCount,
        threadBindings: bindings,
        threadOps: ops,
      });
      return { ambiguous: false, task, dispatchRecord: dispatchTask, childEdges: stateMatch.childEdges, ops, bindings };
    }

    // Fallback: synthetic dispatch-only task (exact or prefix match)
    const exactDispatch = dispatchTasksList.find(t => t.session_id === threadIdOrPrefix || t.task_id === threadIdOrPrefix);
    const dispatchMatches = exactDispatch
      ? [exactDispatch]
      : dispatchTasksList.filter(t => (t.session_id || t.task_id).startsWith(threadIdOrPrefix));
    if (dispatchMatches.length > 1) {
      return { ambiguous: true, task: null, dispatchRecord: null };
    }
    if (dispatchMatches.length === 1) {
      const record = dispatchMatches[0];
      const id = record.session_id || record.task_id;
      const ops = this.consoleDb.listOps({ threadId: id, limit: 25 });
      const bindings = this.consoleDb.listBindings({ threadId: id, limit: 20 });
      const task = this._buildSyntheticDispatchCard(record, {
        pref: this.consoleDb.getThreadPref(id),
        result: readDispatchRunResult(record.run_dir),
        projectsById,
        projectRoots,
        threadBindings: bindings,
        threadOps: ops,
      });
      return { ambiguous: false, task, dispatchRecord: record, childEdges: [], ops, bindings };
    }

    return { ambiguous: false, task: null, dispatchRecord: null };
  }

  getThreadDetail(threadId) {
    const resolved = this.resolveThread(threadId);
    const task = resolved.task;
    if (!task) return { task: null, turns: [], messages: [], queuedItems: [], childThreads: [], ops: [], bindings: [] };
    threadId = task.id;

    if (task.source === 'dispatch') {
      const record = resolved.dispatchRecord;
      const messages = dispatchMessages(record, task);
      const subAgentItems = task.sessionId ? withReadOnlyDb(this.historyDbPath, db => readSubAgentItems(db, threadId), []) : [];
      return {
        task,
        turns: [],
        messages,
        progress: buildThreadProgress({ task, items: messages, subAgentItems }),
        queuedItems: [],
        childThreads: [],
        ops: resolved.ops,
        bindings: resolved.bindings,
      };
    }

    const history = withReadOnlyDb(
      this.historyDbPath,
      (db) => {
        const turns = db.prepare(`
          SELECT turn_id, rollout_ordinal, status, started_at, completed_at, duration_ms, error_json
          FROM thread_turns
          WHERE thread_id = ?
          ORDER BY rollout_ordinal DESC
          LIMIT 20
        `).all(threadId);

        const items = db.prepare(`
          SELECT turn_id, item_id, rollout_ordinal, created_at_ms, item_type, item_json
          FROM (
            SELECT turn_id, item_id, rollout_ordinal, created_at_ms, item_type, item_json
            FROM thread_items
            WHERE thread_id = ?
              AND item_type IN ('userMessage', 'agentMessage', 'plan')
            UNION ALL
            SELECT turn_id, item_id, rollout_ordinal, created_at_ms, item_type, item_json
            FROM (
              SELECT turn_id, item_id, rollout_ordinal, created_at_ms, item_type, item_json
              FROM thread_items
              WHERE thread_id = ?
                AND item_type IN ('fileChange', 'commandExecution', 'reasoning', 'mcpToolCall', 'webSearch')
              ORDER BY rollout_ordinal DESC
              LIMIT 120
            )
          )
          ORDER BY rollout_ordinal DESC
          LIMIT 160
        `).all(threadId, threadId);

        const messages = items.reverse().map(historyMessage).filter(m => m.text.trim());
        let progressItems = messages;
        if (items.length === 160 && !messages.some(m => m.type === 'plan')) {
          const plan = db.prepare(`
            SELECT turn_id, item_id, rollout_ordinal, created_at_ms, item_type, item_json
            FROM thread_items WHERE thread_id = ? AND item_type = 'plan'
            ORDER BY rollout_ordinal DESC LIMIT 1
          `).get(threadId);
          if (plan) progressItems = [historyMessage(plan), ...messages];
        }

        return { turns, messages, progressItems, subAgentItems: readSubAgentItems(db, threadId) };
      },
      { turns: [], messages: [], progressItems: [], subAgentItems: [] }
    );

    const queuedItems = withReadOnlyDb(
      this.queueDbPath,
      (db) => db.prepare(`
        SELECT id, payload_json, queue_order, created_at_ms
        FROM queued_items
        WHERE thread_id = ?
        ORDER BY queue_order ASC
      `).all(threadId),
      []
    );

    const childIds = (resolved.childEdges || []).map(e => e.child_thread_id);
    const childThreads = childIds.length ? withReadOnlyDb(
      this.stateDbPath,
      (db) => {
        const ph = childIds.map(() => '?').join(',');
        return db.prepare(`SELECT id, title, name, preview, updated_at, updated_at_ms, source, archived FROM threads WHERE id IN (${ph})`)
          .all(...childIds)
          .map(row => ({
            id: row.id,
            shortId: row.id.slice(0, 8),
            title: cleanDisplayTitle({ threadName: row.name, rawTitle: row.title, preview: row.preview, id: row.id }),
            status: computeEffectiveStatus({ thread: row }),
            updatedAtMs: row.updated_at_ms || (row.updated_at ? row.updated_at * 1000 : 0),
          }));
      },
      []
    ) : [];

    return {
      task,
      turns: history.turns,
      messages: history.messages.map(m => m.text.length > 4000 ? { ...m, text: m.text.slice(0, 4000) + msg("\n…(truncated)") } : m),
      progress: buildThreadProgress({
        task,
        turns: history.turns,
        items: history.progressItems,
        subAgentItems: history.subAgentItems,
      }),
      queuedItems,
      childThreads,
      ops: resolved.ops,
      bindings: resolved.bindings,
    };
  }
}
