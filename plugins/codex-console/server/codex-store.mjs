import { consoleError, currentLocale, msg } from '../shared/server-messages.mjs';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { buildThreadProgress, unwrapStructuredReply } from './progress-summary.mjs';
import { stripExtendedPathPrefix } from './path-utils.mjs';

const REQUIRED_STATE_COLUMNS = ['id', 'updated_at', 'cwd', 'source'];
export const STALE_IN_PROGRESS_MS = 15 * 60 * 1000;
const ROLLOUT_TELEMETRY_CACHE = new Map();
const ROLLOUT_TAIL_CACHE = new Map();
const DISPATCH_RUN_RESULT_CACHE = new Map();
const MAX_TELEMETRY_CACHE_SIZE = 320;
const IS_WIN = process.platform === 'win32';
const DB_POOL_IDLE_MS = 5000;

function fileStamp(filePath) {
  if (!filePath) return '0';
  try {
    const st = fs.statSync(filePath, { bigint: true, throwIfNoEntry: false });
    if (!st) return '0';
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    return '0';
  }
}

function dbFileStamp(dbPath) {
  if (!dbPath) return '0|0';
  return `${fileStamp(dbPath)}|${fileStamp(dbPath + '-wal')}`;
}

function setLru(map, key, value, maxSize) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export function readRolloutTelemetry(rolloutPath, { fastOnly = false } = {}) {
  const clean = stripExtendedPathPrefix(rolloutPath);
  if (!clean) return null;
  let stat;
  try {
    stat = fs.statSync(clean, { throwIfNoEntry: false });
  } catch {
    return null;
  }
  if (!stat?.isFile() || !stat.size) return null;
  const cacheKey = clean;
  const cached = ROLLOUT_TELEMETRY_CACHE.get(cacheKey);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && (!cached.fastMiss || fastOnly)) {
    return cached.value;
  }

  let fd;
  try {
    fd = fs.openSync(clean, 'r');
    const parseSamples = (tail) => {
      const out = [];
      for (const rawLine of tail.split(/\r?\n/)) {
        if (!rawLine.includes('"token_count"')) continue;
        const line = rawLine.trim();
        if (!line.startsWith('{')) continue;
        let parsed;
        try { parsed = JSON.parse(line); } catch { continue; }
        const info = parsed?.payload?.type === 'token_count' ? parsed.payload.info : null;
        if (!info || typeof info !== 'object') continue;
        const last = info.last_token_usage || null;
        const total = info.total_token_usage || null;
        const windowSize = Number(info.model_context_window || 0) || null;
        const tsMs = parsed.timestamp ? Date.parse(parsed.timestamp) : 0;
        out.push({ last, total, windowSize, tsMs });
      }
      return out;
    };
    const windows = fastOnly
      ? [Math.min(stat.size, 65536)]
      : stat.size > 524288
        ? [65536, 524288, Math.min(stat.size, 2097152)]
        : stat.size > 65536
          ? [65536, stat.size]
          : [stat.size];
    let samples = [];
    for (const readLen of windows) {
      const start = stat.size - readLen;
      const buf = Buffer.alloc(readLen);
      const bytesRead = fs.readSync(fd, buf, 0, readLen, start);
      samples = parseSamples(buf.toString('utf8', 0, bytesRead));
      if (samples.length) break;
    }
    let value = null;
    if (samples.length) {
      const latest = samples[samples.length - 1];
      const lastIn = Number(latest.last?.input_tokens || 0);
      const lastCached = Number(latest.last?.cached_input_tokens || 0);
      const totalIn = Number(latest.total?.input_tokens || lastIn || 0);
      const totalCached = Number(latest.total?.cached_input_tokens || lastCached || 0);
      const totalOut = Number(latest.total?.output_tokens || latest.last?.output_tokens || 0);
      const reasoningOut = Number(latest.total?.reasoning_output_tokens || latest.last?.reasoning_output_tokens || 0);
      const contextWindow = latest.windowSize;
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

      let cacheDropWarning = false;
      if (samples.length >= 2) {
        const prev = samples[samples.length - 2];
        const prevIn = Number(prev.last?.input_tokens || 0);
        const prevCached = Number(prev.last?.cached_input_tokens || 0);
        const prevRate = prevIn > 0 ? (prevCached / prevIn) * 100 : null;
        const deltaMs = latest.tsMs && prev.tsMs ? Math.abs(latest.tsMs - prev.tsMs) : 0;
        if (prevRate != null && lastCacheHitRate != null && prevIn >= 20000 && lastIn >= 20000 &&
            deltaMs <= 10 * 60 * 1000 && (prevRate - lastCacheHitRate) >= 40) {
          cacheDropWarning = true;
        }
      }
      value = {
        contextTokens,
        contextWindow,
        contextPercent,
        inputTokens: totalIn,
        cachedInputTokens: totalCached,
        outputTokens: totalOut,
        reasoningTokens: reasoningOut,
        cacheHitRate,
        lastCacheHitRate,
        cacheDropWarning,
      };
    }
    if (ROLLOUT_TELEMETRY_CACHE.size >= MAX_TELEMETRY_CACHE_SIZE) {
      const oldest = ROLLOUT_TELEMETRY_CACHE.keys().next().value;
      if (oldest !== undefined) ROLLOUT_TELEMETRY_CACHE.delete(oldest);
    }
    ROLLOUT_TELEMETRY_CACHE.set(cacheKey, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      value,
      fastMiss: Boolean(fastOnly && !value && stat.size > 65536),
    });
    return value;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function buildGlobalAnalytics(tasks, managedAgents, nowMs = Date.now()) {
  const days = [];
  const dayBuckets = new Map();
  for (let i = 6; i >= 0; i--) {
    const dt = new Date(nowMs - i * 86_400_000);
    const key = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
    const bucket = { date: key, label: `${dt.getMonth() + 1}/${dt.getDate()}`, tasks: 0, tokens: 0 };
    days.push(bucket);
    dayBuckets.set(key, bucket);
  }

  let totalTokens7d = 0;
  let cacheWeightedNum = 0;
  let cacheWeightedDen = 0;
  let durationSumSec = 0;
  let durationCount = 0;
  let cacheDropCount = 0;
  const modelCounts = new Map();

  for (const t of tasks) {
    if (t.isSubagent) continue;
    const ts = Number(t.updatedAtMs || t.createdAtMs || 0);
    if (ts) {
      const dt = new Date(ts);
      const key = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
      const bucket = dayBuckets.get(key);
      if (bucket) {
        bucket.tasks += 1;
        bucket.tokens += Number(t.tokensUsed || 0);
        totalTokens7d += Number(t.tokensUsed || 0);
      }
    }
    if (t.model) modelCounts.set(t.model, (modelCounts.get(t.model) || 0) + 1);
    if (t.durationSec > 0) {
      durationSumSec += t.durationSec;
      durationCount += 1;
    }
    if (t.telemetry?.inputTokens > 0) {
      cacheWeightedNum += Number(t.telemetry.cachedInputTokens || 0);
      cacheWeightedDen += Number(t.telemetry.inputTokens || 0);
      if (t.telemetry.cacheDropWarning) cacheDropCount += 1;
    }
  }

  const finishedManaged = managedAgents.filter(a => ['completed', 'cleaned', 'failed', 'timed_out', 'interrupted', 'stopped'].includes(a.status));
  const succeededManaged = finishedManaged.filter(a => a.status === 'completed' || a.status === 'cleaned');
  const successRate = finishedManaged.length
    ? Math.round((succeededManaged.length / finishedManaged.length) * 1000) / 10
    : null;
  const avgCacheHitRate = cacheWeightedDen > 0
    ? Math.round((cacheWeightedNum / cacheWeightedDen) * 1000) / 10
    : null;
  const avgDurationSec = durationCount > 0 ? Math.round(durationSumSec / durationCount) : 0;
  const topModels = [...modelCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([model, count]) => ({ model, count }));

  return {
    days,
    totalTokens7d,
    avgCacheHitRate,
    cacheDropCount,
    avgDurationSec,
    managedSuccessRate: successRate,
    managedTotal: managedAgents.length,
    topModels,
  };
}

function staleInProgressThresholdMs() {
  const n = Number(process.env.CODEX_CONSOLE_STALE_TURN_MS);
  return Number.isFinite(n) && n > 0 ? n : STALE_IN_PROGRESS_MS;
}

export function readRolloutTailOutcome(rolloutPath) {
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
  const cached = ROLLOUT_TAIL_CACHE.get(clean);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === stat.size) {
    return cached.value;
  }

  let fd;
  try {
    fd = fs.openSync(clean, 'r');
    const windows = [];
    for (const candidate of [16384, 65536, 262144, 1048576]) {
      const len = Math.min(stat.size, candidate);
      if (!windows.length || windows[windows.length - 1] < len) windows.push(len);
      if (len >= stat.size) break;
    }

    let outcome = null;
    let decided = false;
    for (const readLen of windows) {
      const start = stat.size - readLen;
      const buf = Buffer.alloc(readLen);
      const bytesRead = fs.readSync(fd, buf, 0, readLen, start);
      const tail = buf.toString('utf8', 0, bytesRead);
      const lines = tail.split(/\r?\n/);
      let sawCompleteJsonLine = false;
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line.startsWith('{')) continue;
        if (!line.endsWith('}')) continue;
        // Quick keyword check avoids JSON.parse on unrelated payload lines, while still tracking complete JSON lines.
        if (
          !line.includes('task_complete') &&
          !line.includes('turn.completed') &&
          !line.includes('turn_aborted') &&
          !line.includes('turn.failed') &&
          !line.includes('shutdown') &&
          !line.includes('task_started') &&
          !line.includes('turn.started')
        ) {
          sawCompleteJsonLine = true;
          continue;
        }
        let parsed;
        try { parsed = JSON.parse(line); } catch { continue; }
        sawCompleteJsonLine = true;
        const eventType = parsed?.type === 'event_msg' ? parsed?.payload?.type : parsed?.type;
        if (eventType === 'task_complete' || eventType === 'turn.completed') {
          outcome = 'completed';
          decided = true;
          break;
        }
        if (eventType === 'turn_aborted' || eventType === 'turn.failed' || eventType === 'shutdown') {
          outcome = 'interrupted';
          decided = true;
          break;
        }
        if (eventType === 'task_started' || eventType === 'turn.started') {
          outcome = null;
          decided = true;
          break;
        }
      }
      if (decided || start === 0) break;
      // If a huge trailing JSON line exceeded the current window, expand to capture it completely.
      if (sawCompleteJsonLine && readLen >= 65536) break;
    }
    const value = { mtimeMs, outcome };
    setLru(ROLLOUT_TAIL_CACHE, clean, { mtimeMs, size: stat.size, value }, MAX_TELEMETRY_CACHE_SIZE);
    return value;
  } catch {
    return { mtimeMs, outcome: null };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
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
  if (!runDir) return null;
  const dirStamp = fileStamp(runDir);
  if (dirStamp === '0') {
    DISPATCH_RUN_RESULT_CACHE.delete(runDir);
    return null;
  }
  const cached = DISPATCH_RUN_RESULT_CACHE.get(runDir);
  if (cached && cached.dirStamp === dirStamp) {
    const resultFileStamp = cached.resultPath ? fileStamp(cached.resultPath) : fileStamp(path.join(runDir, 'result.json'));
    if (resultFileStamp === cached.resultStamp) return cached.value;
  }
  for (const dir of dispatchRunDirs(runDir).reverse()) {
    const resultPath = path.join(dir, 'result.json');
    const resultStamp = fileStamp(resultPath);
    if (resultStamp === '0') continue;
    const result = readRunResult(dir);
    if (result) {
      setLru(DISPATCH_RUN_RESULT_CACHE, runDir, { dirStamp, resultPath, resultStamp, value: result }, MAX_TELEMETRY_CACHE_SIZE);
      return result;
    }
  }
  const rootResultPath = path.join(runDir, 'result.json');
  setLru(DISPATCH_RUN_RESULT_CACHE, runDir, { dirStamp, resultPath: rootResultPath, resultStamp: fileStamp(rootResultPath), value: null }, MAX_TELEMETRY_CACHE_SIZE);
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
  if (dispatchTask?.title && String(dispatchTask.title).trim()) return String(dispatchTask.title).trim();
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

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readActiveWriterLockIds(codexHome, nowMs = Date.now()) {
  const activeIds = new Set();
  const lockDir = path.join(codexHome, 'thread-writer-locks');
  let entries;
  try {
    entries = fs.readdirSync(lockDir, { withFileTypes: true });
  } catch {
    return activeIds;
  }
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith('.')) continue;
    const threadId = entry.name.endsWith('.lock') ? entry.name.slice(0, -5) : entry.name;
    if (!threadId) continue;
    const fullPath = path.join(lockDir, entry.name);
    try {
      const text = fs.readFileSync(fullPath, 'utf8').slice(0, 256);
      const match = text.match(/\bpid=(\d+)\b/);
      if (match) {
        if (isPidAlive(Number(match[1]))) activeIds.add(threadId);
        continue;
      }
      const stat = fs.statSync(fullPath);
      if (nowMs - stat.mtimeMs < staleInProgressThresholdMs()) activeIds.add(threadId);
    } catch {
      // Lock removed or unreadable while scanning; treat as inactive.
    }
  }
  return activeIds;
}

function normalizeFsPath(p) {
  const clean = stripExtendedPathPrefix(p);
  if (!clean || typeof clean !== 'string') return '';
  try {
    const resolved = path.resolve(fs.realpathSync(clean));
    return IS_WIN ? resolved.toLowerCase() : resolved;
  } catch {
    // Canonicalize the deepest existing ancestor so deleted worktrees under symlinked roots (e.g. /var -> /private/var) still match.
    let cur = path.resolve(clean);
    const tail = [];
    for (let depth = 0; depth < 16; depth++) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      tail.push(path.basename(cur));
      cur = parent;
      try {
        const base = fs.realpathSync(cur);
        const resolved = path.resolve(base, ...tail.reverse());
        return IS_WIN ? resolved.toLowerCase() : resolved;
      } catch {
        // continue walking up
      }
    }
    const resolved = path.resolve(clean);
    return IS_WIN ? resolved.toLowerCase() : resolved;
  }
}

function parseTurnError(errorJson) {
  if (!errorJson) return null;
  const parsed = parseItemJson(errorJson);
  if (!parsed || typeof parsed !== 'object') {
    const text = String(errorJson).trim();
    return text ? { message: text, code: null, details: null } : null;
  }
  const message = String(parsed.message || parsed.error?.message || '').trim();
  const code = parsed.codexErrorInfo || parsed.code || parsed.error?.code || null;
  const details = parsed.additionalDetails ? String(parsed.additionalDetails).trim() : null;
  if (!message && !code) return null;
  return { message: message || String(code), code: code ? String(code) : null, details };
}

function isUsageLimitError(errObj) {
  if (!errObj) return false;
  const code = String(errObj.code || '').toLowerCase();
  const text = String(errObj.message || '').toLowerCase();
  return code === 'usagelimitexceeded' || code === 'usage_limit_exceeded' ||
    /usage limit|quota.*exceeded|rate limit/i.test(text);
}

const VERIFY_FAILED_RE = /Verification failed \(exit (-?\d+)\):\s*(.+?)(?:\.\s+Out-of-scope files:|$)/s;
const OUT_OF_SCOPE_RE = /Out-of-scope files:\s*(.+)$/s;
// Only ASCII punctuation is skipped around the verdict: CJK text is not \w and must survive.
const BLOCKED_VERDICT_RE = /^[\s#>*_-]*BLOCKED\b[\s.:,;!*\-\u3001\u3002\uff0c\uff1a\uff1b]*/i;

// Why a dispatch run did not land: the gate that rejected it, not just "failed".
export function classifyDispatchOutcome(dispatchTask, result = null) {
  const status = dispatchTask?.status;
  if (!['failed', 'timed_out', 'blocked', 'partial'].includes(status)) return null;
  const risks = (Array.isArray(result?.report?.risks_or_followups) ? result.report.risks_or_followups : [])
    .filter(item => typeof item === 'string');
  const summary = String(result?.report?.summary || result?.summary || '').trim();
  const firstLine = summary.split('\n')[0].replace(/\*\*/g, '').trim().slice(0, 200);
  for (const risk of risks) {
    const verify = risk.match(VERIFY_FAILED_RE);
    if (verify) return { reason: 'verify_failed', label: msg("Verification failed"), detail: verify[2].trim().slice(0, 200) };
  }
  for (const risk of risks) {
    const scope = risk.match(OUT_OF_SCOPE_RE);
    if (scope) return { reason: 'out_of_scope', label: msg("Out-of-scope edits"), detail: scope[1].trim().slice(0, 200) };
  }
  if (status === 'timed_out' || Number(dispatchTask?.exit_code) === 124) {
    return { reason: 'timed_out', label: msg("Timed out"), detail: '' };
  }
  if (risks.some(risk => risk.includes('JSONL error event'))) {
    return { reason: 'worker_error', label: msg("Worker error"), detail: '' };
  }
  if (status === 'partial') return { reason: 'partial', label: msg("Partially completed"), detail: firstLine };
  if (status === 'blocked') {
    return BLOCKED_VERDICT_RE.test(firstLine)
      ? { reason: 'review_blocked', label: msg("Review not passed"), detail: firstLine.replace(BLOCKED_VERDICT_RE, '') }
      : { reason: 'reported_blocked', label: msg("Task blocked"), detail: firstLine };
  }
  return { reason: 'error', label: msg("Failed"), detail: firstLine };
}

function tokensFromUsage(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  const total = Number(usage.total_tokens || 0);
  if (total > 0) return total;
  return (Number(usage.input_tokens) || 0) + (Number(usage.output_tokens) || 0);
}

function prepareUnlinkedDispatchTasks(unlinkedDispatchTasks) {
  if (!unlinkedDispatchTasks?.length) return [];
  return unlinkedDispatchTasks.map((task) => ({
    task,
    normDir: normalizeFsPath(task.worktree_path || task.workdir),
    createdMs: Date.parse(task.created_at || '') || 0,
    ts: Date.parse(task.updated_at || task.created_at || '') || 0,
  }));
}

function matchUnlinkedDispatchTask(row, unlinkedDispatchTasks, excludedTaskIds = null) {
  if (!unlinkedDispatchTasks?.length) return null;
  const subMeta = parseSubagentMeta(row);
  if (subMeta.isSubagent) return null;
  const isExec = row.source === 'exec' || row.originator === 'codex_exec';
  if (!isExec) return null;
  const rowCwd = normalizeFsPath(row.cwd);
  if (!rowCwd) return null;
  const rowBranch = row.git_branch || '';
  const rowCreatedMs = row.created_at_ms || (row.created_at ? row.created_at * 1000 : 0);
  let best = null;
  let bestTs = -1;
  for (const entry of unlinkedDispatchTasks) {
    const task = entry.task || entry;
    if (excludedTaskIds?.has(task.task_id)) continue;
    const taskDir = entry.normDir !== undefined ? entry.normDir : normalizeFsPath(task.worktree_path || task.workdir);
    if (!taskDir || taskDir !== rowCwd) continue;
    if (task.branch && rowBranch && task.branch !== rowBranch) continue;
    if (!task.worktree_path && !task.branch) continue;
    const taskCreatedMs = entry.createdMs !== undefined ? entry.createdMs : (Date.parse(task.created_at || '') || 0);
    if (rowCreatedMs && taskCreatedMs && rowCreatedMs < taskCreatedMs - 15_000) continue;
    const ts = entry.ts !== undefined ? entry.ts : (Date.parse(task.updated_at || task.created_at || '') || 0);
    if (ts >= bestTs) {
      bestTs = ts;
      best = task;
    }
  }
  return best;
}

function resolveTurnStatus({
  thread,
  latestTurn,
  latestReplyMeta = null,
  dispatchRunning = false,
  dispatchPidDead = false,
  hasRunningOp = false,
  hasLiveWriterLock = false,
  latestItemAtMs = 0,
  rolloutMtimeMs = 0,
  rolloutOutcome = null,
  nowMs = Date.now(),
}) {
  const raw = latestTurn?.status || null;
  if (raw !== 'inProgress') return raw;
  if (dispatchRunning || hasRunningOp || hasLiveWriterLock) return 'inProgress';
  if (thread?.archived || dispatchPidDead) return 'interrupted';
  if (rolloutOutcome === 'completed' || rolloutOutcome === 'interrupted') return rolloutOutcome;
  const lastActivityMs = Math.max(
    Number(thread?.updated_at_ms || 0),
    Number(thread?.updated_at ? thread.updated_at * 1000 : 0),
    Number(latestTurn?.started_at ? latestTurn.started_at * 1000 : 0),
    Number(latestItemAtMs || 0),
    Number(rolloutMtimeMs || 0),
  );
  if (lastActivityMs > 0 && nowMs - lastActivityMs < staleInProgressThresholdMs()) {
    return 'inProgress';
  }
  if (latestReplyMeta?.turnId && latestReplyMeta.turnId === latestTurn.turn_id && latestReplyMeta.isFinal) {
    return 'completed';
  }
  return 'interrupted';
}

export function computeEffectiveStatus({
  thread,
  goal,
  latestTurn,
  latestReplyMeta = null,
  dispatchTask,
  dispatchErrorText = '',
  dispatchResult = null,
  hasRunningOp = false,
  hasLiveWriterLock = false,
  latestItemAtMs = 0,
  rolloutMtimeMs = 0,
  rolloutOutcome = null,
  settled = false,
  settledAt = null,
  nowMs = Date.now(),
}) {
  const dispatchTerminal =
    dispatchTask &&
    ['completed', 'failed', 'cleaned', 'partial_cleaned', 'cancelled', 'timed_out', 'stopped', 'interrupted', 'partial', 'blocked'].includes(
      dispatchTask.status
    );

  const dispatchPidDead =
    dispatchTask?.status === 'running' &&
    dispatchTask.pid != null &&
    !hasRunningOp &&
    !isPidAlive(dispatchTask.pid);
  const dispatchRunning = dispatchTask?.status === 'running' && !dispatchPidDead;

  const turnStatus = resolveTurnStatus({
    thread,
    latestTurn,
    latestReplyMeta,
    dispatchRunning,
    dispatchPidDead,
    hasRunningOp,
    hasLiveWriterLock,
    latestItemAtMs,
    rolloutMtimeMs,
    rolloutOutcome,
    nowMs,
  });
  const turnInProgressLive = !thread?.archived && !dispatchTerminal && !dispatchPidDead && turnStatus === 'inProgress';

  if (settled) {
    const settledMs = Number(settledAt || 0);
    const newerTurnLive = Boolean(
      turnInProgressLive &&
      settledMs > 0 &&
      Math.max(
        Number(latestTurn?.started_at ? latestTurn.started_at * 1000 : 0),
        Number(latestItemAtMs || 0),
      ) > settledMs + 1500
    );
    const newerDispatchLive = Boolean(
      dispatchRunning &&
      settledMs > 0 &&
      (Date.parse(dispatchTask?.updated_at || '') || 0) > settledMs + 1500
    );
    if (!hasRunningOp && !newerTurnLive && !newerDispatchLive) {
      return { code: 'settled', label: msg("Settled"), tone: 'muted' };
    }
  }

  if (dispatchTask?.status === 'waiting_brain') {
    return { code: 'blocked', label: msg("Waiting for Brain"), tone: 'warning', reason: 'waiting_brain' };
  }
  if (!thread?.archived && !dispatchTerminal && (dispatchRunning || turnInProgressLive)) {
    return { code: 'running', label: msg("Running"), tone: 'info' };
  }
  if (goal?.status === 'blocked') {
    return { code: 'blocked', label: msg("Goal blocked"), tone: 'warning', reason: 'goal_blocked' };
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
    const latestTurnError = parseTurnError(latestTurn?.error_json);
    const fallbackErr = dispatchErrorText || dispatchTask?.error || '';
    if (isUsageLimitError(latestTurnError) || (fallbackErr && isUsageLimitError({ message: fallbackErr }))) {
      return { code: 'limited', label: msg("Quota limited"), tone: 'danger', reason: 'quota' };
    }
    const outcome = classifyDispatchOutcome(dispatchTask, dispatchResult);
    return outcome
      ? { code: 'failed', label: outcome.label, tone: 'danger', reason: outcome.reason, detail: outcome.detail }
      : { code: 'failed', label: msg("Failed"), tone: 'danger', reason: 'error' };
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
    const outcome = classifyDispatchOutcome(dispatchTask, dispatchResult);
    return { code: 'blocked', label: outcome.label, tone: 'warning', reason: outcome.reason, detail: outcome.detail };
  }
  if (['stopped', 'cancelled'].includes(dispatchTask?.status)) {
    return { code: 'stopped', label: msg("Stopped"), tone: 'muted' };
  }
  if (dispatchTask?.status === 'interrupted' || dispatchPidDead) {
    return { code: 'interrupted', label: msg("Interrupted"), tone: 'muted', reason: 'interrupted' };
  }
  if (thread?.archived) {
    return { code: 'archived', label: msg("Archived"), tone: 'muted' };
  }
  if (!dispatchTerminal && turnStatus === 'interrupted') {
    return { code: 'interrupted', label: msg("Interrupted"), tone: 'muted' };
  }
  if (thread?.source === 'exec' || dispatchTask?.status === 'completed') {
    return { code: 'exec_done', label: msg("CLI completed"), tone: 'success' };
  }
  if (turnStatus === 'completed') {
    return { code: 'completed', label: msg("Completed"), tone: 'success' };
  }
  return { code: 'idle', label: msg("Ready"), tone: 'muted' };
}

const THREAD_SELECT_COLUMNS = [
  'id', 'created_at', 'updated_at', 'created_at_ms', 'updated_at_ms',
  'source', 'originator', 'cwd', 'title', 'name', 'preview',
  'git_branch', 'model', 'reasoning_effort', 'is_pinned', 'archived',
  'tokens_used', 'rollout_path', 'project_id', 'thread_source',
  'agent_nickname', 'agent_path', 'agent_role',
];

function threadSelectExpr(cols) {
  if (!cols || !cols.size) return '*';
  const picked = THREAD_SELECT_COLUMNS.filter(c => cols.has(c));
  return picked.length ? picked.join(', ') : '*';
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
    this._dbPool = new Map();
    this._schemaCache = null;
    this._stateDataCache = null;
    this._goalsCache = null;
    this._queueCache = null;
    this._dispatchTasksCache = null;
    this._threadActivityCache = new Map();
    this._historyActivityMeta = { dbStamp: '', dataVersion: -1, hasProjectionState: null };
    this._snapshotCache = null;
    this._snapshotVersion = 0;
    this._detailCache = new Map();
  }

  close() {
    for (const entry of this._dbPool.values()) {
      if (entry.idleTimer) clearTimeout(entry.idleTimer);
      try { entry.db.close(); } catch { /* ignore */ }
    }
    this._dbPool.clear();
  }

  _evictDb(dbFile) {
    const entry = this._dbPool.get(dbFile);
    if (!entry) return;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    try { entry.db.close(); } catch { /* ignore */ }
    this._dbPool.delete(dbFile);
  }

  _touchDbTimer(dbFile, entry) {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      if (this._dbPool.get(dbFile) === entry) {
        this._evictDb(dbFile);
      }
    }, DB_POOL_IDLE_MS);
    entry.idleTimer.unref?.();
  }

  _queryDb(dbFile, fn, fallback) {
    if (!dbFile) return { ok: true, missing: true, value: fallback, error: null };
    if (IS_WIN) {
      return queryReadOnlyDb(dbFile, fn, fallback);
    }
    const mainStamp = fileStamp(dbFile);
    if (mainStamp === '0') {
      this._evictDb(dbFile);
      return { ok: true, missing: true, value: fallback, error: null };
    }
    let entry = this._dbPool.get(dbFile);
    // Reopen if inode changed or the file was overwritten in place (e.g. replaced/corrupted without WAL).
    if (entry && entry.mainStamp !== mainStamp) {
      this._evictDb(dbFile);
      entry = null;
    }
    if (!entry) {
      try {
        const db = new DatabaseSync(dbFile, { readOnly: true });
        db.exec('PRAGMA busy_timeout = 2000;');
        entry = { db, mainStamp, idleTimer: null, stmts: new Map() };
        this._dbPool.set(dbFile, entry);
      } catch (err) {
        return { ok: false, missing: false, value: fallback, error: err?.message || String(err) };
      }
    }
    this._touchDbTimer(dbFile, entry);
    try {
      return { ok: true, missing: false, value: fn(entry.db, entry.stmts), error: null };
    } catch (err) {
      this._evictDb(dbFile);
      return { ok: false, missing: false, value: fallback, error: err?.message || String(err) };
    }
  }

  _withDb(dbFile, fn, fallback, errors) {
    const result = this._queryDb(dbFile, fn, fallback);
    if (!result.ok) {
      const error = consoleError('database_query_failed', 'Query failed in {0}: {1}', path.basename(dbFile), result.error);
      error.displayMessage = msg('Query failed in {0}: {1}', path.basename(dbFile), msg(result.error));
      if (!errors) throw error;
      errors.push(error.displayMessage);
    }
    return result.value;
  }

  _schemaKey() {
    const locale = currentLocale();
    return `${locale}|${dbFileStamp(this.stateDbPath)}|${dbFileStamp(this.goalsDbPath)}|${dbFileStamp(this.queueDbPath)}|${dbFileStamp(this.historyDbPath)}`;
  }

  _probeSchemas() {
    const key = this._schemaKey();
    if (this._schemaCache && this._schemaCache.key === key) {
      return this._schemaCache.value;
    }
    const warnings = [];
    const errors = [];

    const stateProbe = this._queryDb(
      this.stateDbPath,
      (db) => {
        const tables = tableNames(db);
        if (!tables.has('threads')) {
          return { missingTable: 'threads', missingColumns: [], hasUpdatedAtMs: false, tables };
        }
        const cols = tableColumns(db, 'threads');
        const missingColumns = REQUIRED_STATE_COLUMNS.filter(col => !cols.has(col));
        return {
          missingTable: null,
          missingColumns,
          hasUpdatedAtMs: cols.has('updated_at_ms'),
          tables,
          threadCols: cols,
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
      const result = this._queryDb(file, db => {
        for (const [table, required] of Object.entries(tables)) {
          const columns = tableColumns(db, table);
          const missing = required.filter(column => !columns.has(column));
          if (missing.length) warnings.push(msg("Required columns ({2}) are missing from {0}.{1}.", path.basename(file), table, missing.join(', ')));
        }
      }, null);
      if (!result.ok) errors.push(msg("Could not read {0}: {1}", path.basename(file), result.error));
    }

    const value = {
      schemaWarning: warnings.length ? warnings.join('；') : null,
      dbError: errors.length ? errors.join('；') : null,
      hasUpdatedAtMs: Boolean(stateProbe.value?.hasUpdatedAtMs),
      stateTables: stateProbe.value?.tables || null,
      stateThreadSelect: threadSelectExpr(stateProbe.value?.threadCols),
      stateMissingSchema: Boolean(stateProbe.value?.missingTable || stateProbe.value?.missingColumns?.length),
    };
    this._schemaCache = { key, value };
    return value;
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
    const stamp = fileStamp(this.dispatchFile);
    if (this._dispatchTasksCache && this._dispatchTasksCache.stamp === stamp) {
      return this._dispatchTasksCache.tasks;
    }
    const dispatchState = readDispatchState(this.dispatchFile);
    const tasks = Object.entries(dispatchState.tasks || {})
      .filter(([, task]) => task && typeof task === 'object' && (
        task.backend ? ['codex', 'auto'].includes(task.backend) : !String(task.session_id || '').startsWith('sess_')
      ))
      .map(([id, task]) => ({ ...task, task_id: task.task_id || id }));
    this._dispatchTasksCache = { stamp, tasks };
    return tasks;
  }

  _buildTaskCard(row, {
    pref,
    goal,
    dispatchTask,
    latestTurn,
    latestReplyMeta = null,
    latestItemAtMs = 0,
    durationMs,
    latestReplyText,
    spawnEdge,
    childEdges,
    projectsById,
    projectRoots,
    queuedCount,
    threadBindings,
    threadOps,
    hasLiveWriterLock = false,
    nowMs = Date.now(),
    snapshotMode = false,
  }) {
    const subMeta = parseSubagentMeta(row);
    const isSubagent = subMeta.isSubagent || Boolean(spawnEdge);
    const cleanCwd = stripExtendedPathPrefix(row.cwd || '');
    const cleanWorktree = stripExtendedPathPrefix(dispatchTask?.worktree_path || '');
    const projectName = deriveProjectName(row, projectsById, projectRoots, dispatchTask);
    const worktreeLabel = parseWorktreeLabel(cleanCwd || cleanWorktree);
    const runningOpsCount = threadOps.filter((o) => o.status === 'running').length;
    const rolloutTail = latestTurn?.status === 'inProgress'
      ? readRolloutTailOutcome(row.rollout_path)
      : { mtimeMs: 0, outcome: null };
    const dispatchPidDead =
      dispatchTask?.status === 'running' &&
      dispatchTask.pid != null &&
      !runningOpsCount &&
      !isPidAlive(dispatchTask.pid);
    const dispatchRunning = dispatchTask?.status === 'running' && !dispatchPidDead;
    const effectiveTurnStatus = resolveTurnStatus({
      thread: row,
      latestTurn,
      latestReplyMeta,
      dispatchRunning,
      dispatchPidDead,
      hasRunningOp: runningOpsCount > 0,
      hasLiveWriterLock,
      latestItemAtMs,
      rolloutMtimeMs: rolloutTail.mtimeMs,
      rolloutOutcome: rolloutTail.outcome,
      nowMs,
    });
    const status = computeEffectiveStatus({
      thread: row,
      goal,
      latestTurn,
      latestReplyMeta,
      dispatchTask,
      dispatchResult: dispatchTask && ['failed', 'timed_out', 'blocked', 'partial'].includes(dispatchTask.status)
        ? readDispatchRunResult(dispatchTask.run_dir)
        : null,
      hasRunningOp: runningOpsCount > 0,
      hasLiveWriterLock,
      latestItemAtMs,
      rolloutMtimeMs: rolloutTail.mtimeMs,
      rolloutOutcome: rolloutTail.outcome,
      settled: Boolean(pref?.settled),
      settledAt: pref?.settledAt || null,
      nowMs,
    });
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
    const latestReply = latestReplyRaw
      .replace(/:codex-file-citation\{[^}]*path="([^"]+)"[^}]*\}/g, (_m, p) => path.basename(p))
      .replace(/\[([^\]]+)\]\([^)\s]+\)/g, '$1')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 220);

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
      agentPath: subMeta.agentPath || null,
      agentRole: row.agent_role || null,
      pinned,
      pinnedAt: pref?.pinnedAt || null,
      hidden: Boolean(pref?.hidden),
      settled: status.code === 'settled',
      settledAt: status.code === 'settled' ? (pref?.settledAt || null) : null,
      archived: Boolean(row.archived),
      tokensUsed: Number(goal?.tokens_used || row.tokens_used || 0),
      telemetry: snapshotMode
        ? ((!isSubagent && (status.code === 'running' || updatedMs >= nowMs - 8 * 86_400_000))
            ? readRolloutTelemetry(row.rollout_path, { fastOnly: true })
            : null)
        : readRolloutTelemetry(row.rollout_path),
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
            title: dispatchTask.title || null,
            brief: dispatchTask.brief || null,
            pendingInteractions: Array.isArray(dispatchTask.pending_interactions) ? dispatchTask.pending_interactions : [],
            status: dispatchTask.status,
            difficulty: dispatchTask.difficulty,
            branch: dispatchTask.branch,
            worktreePath: cleanWorktree || dispatchTask.worktree_path,
            worktreeExists: cleanWorktree ? fs.existsSync(cleanWorktree) : false,
            repoRoot: stripExtendedPathPrefix(dispatchTask.repo_root || ''),
            isolation: dispatchTask.isolation,
            sandbox: dispatchTask.sandbox,
            approvalPolicy: dispatchTask.approval_policy || null,
            serviceTier: dispatchTask.service_tier || null,
            warmup: dispatchTask.warmup || null,
            exitCode: status.code === 'running' ? null : dispatchTask.exit_code,
          }
        : null,
      bindingCount: threadBindings.length,
      changeKeys: threadBindings.map((b) => b.changeKey),
      runningOpsCount,
    };
  }

  _buildSyntheticDispatchCard(record, { pref, result, projectsById, projectRoots, threadBindings, threadOps, nowMs = Date.now() }) {
    const id = record.session_id || record.task_id;
    const cwd = stripExtendedPathPrefix(record.workdir || record.worktree_path || record.original_cwd || record.repo_root || '');
    const cleanWorktree = stripExtendedPathPrefix(record.worktree_path || '');
    const rawSummary = result?.report?.summary || result?.summary || record.report?.summary || record.summary || '';
    const model = record.model || result?.model_used || '';
    const updatedAtMs = Date.parse(record.updated_at || record.created_at) || 0;
    const createdAtMs = Date.parse(record.created_at) || updatedAtMs;
    const title = cleanDisplayTitle({ customTitle: pref?.customTitle, dispatchTask: record, rawTitle: record.title || record.prompt, id });
    const runningOpsCount = threadOps.filter(op => op.status === 'running').length;
    const status = computeEffectiveStatus({
      thread: {},
      dispatchTask: record,
      dispatchErrorText: record.status === 'failed' ? (record.error || rawSummary) : '',
      dispatchResult: result,
      hasRunningOp: runningOpsCount > 0,
      settled: Boolean(pref?.settled),
      settledAt: pref?.settledAt || null,
      nowMs,
    });
    const isRunning = status.code === 'running';
    const summary = isRunning ? '' : rawSummary;
    const cleanReply = summary
      .replace(/\[([^\]]+)\]\([^)\s]+\)/g, '$1')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 220);
    return {
      id, shortId: id.slice(0, 8), sessionId: record.session_id || null,
      title, customTitle: pref?.customTitle || null, rawTitle: record.title || title,
      projectName: deriveProjectName({ cwd }, projectsById, projectRoots, record), cwd, branch: record.branch || '',
      worktreeLabel: parseWorktreeLabel(cleanWorktree || cwd), model,
      reasoningEffort: record.effort || '', source: 'dispatch', originator: 'codex_exec',
      isExec: true, isManagedDispatch: true, isAgyDispatched: true, isSubagent: false, childCount: 0, parentThreadId: null,
      pinned: Boolean(pref?.pinned), hidden: Boolean(pref?.hidden), pinnedAt: pref?.pinnedAt || null,
      settled: status.code === 'settled', settledAt: status.code === 'settled' ? (pref?.settledAt || null) : null,
      archived: false,
      tokensUsed: tokensFromUsage(result?.usage), durationSec: Math.max(0, Math.round((updatedAtMs - createdAtMs) / 1000)),
      createdAtMs, updatedAtMs, status, goal: null, queuedCount: 0, summary, latestReply: cleanReply,
      latestTurnStatus: record.status,
      dispatchTask: {
        taskId: record.task_id, title: record.title || null, brief: record.brief || null,
        pendingInteractions: Array.isArray(record.pending_interactions) ? record.pending_interactions : [],
        status: record.status, difficulty: record.difficulty,
        branch: record.branch, worktreePath: cleanWorktree || record.worktree_path,
        worktreeExists: cleanWorktree ? fs.existsSync(cleanWorktree) : false,
        repoRoot: stripExtendedPathPrefix(record.repo_root || ''),
        isolation: record.isolation, sandbox: record.sandbox, approvalPolicy: record.approval_policy || null,
        exitCode: isRunning ? null : record.exit_code,
      },
      bindingCount: threadBindings.length, changeKeys: threadBindings.map(b => b.changeKey),
      runningOpsCount,
    };
  }

  _snapshotFingerprint(limit, threadId, nowMs) {
    const dt = new Date(nowMs);
    const dayKey = `${dt.getFullYear()}-${dt.getMonth()}-${dt.getDate()}`;
    const lockDir = path.join(this.codexHome, 'thread-writer-locks');
    const consoleRev = this.consoleDb?.getRevision ? this.consoleDb.getRevision() : '';
    return [
      limit,
      threadId || '',
      currentLocale(),
      dayKey,
      process.env.CODEX_CONSOLE_STALE_TURN_MS || '',
      dbFileStamp(this.stateDbPath),
      dbFileStamp(this.goalsDbPath),
      dbFileStamp(this.queueDbPath),
      dbFileStamp(this.historyDbPath),
      fileStamp(this.dispatchFile),
      fileStamp(lockDir),
      consoleRev,
    ].join('\x1f');
  }

  _isSnapshotCacheStillFresh(cached, baseKey, nowMs) {
    if (!cached || cached.baseKey !== baseKey) return false;
    if (cached.minStaleAtMs > 0 && nowMs >= cached.minStaleAtMs) return false;
    for (const [rolloutPath, prevStamp] of cached.inProgressRollouts) {
      if (fileStamp(rolloutPath) !== prevStamp) return false;
    }
    for (const [pid, wasAlive] of cached.dispatchPids) {
      if (isPidAlive(pid) !== wasAlive) return false;
    }
    if (cached.hasWriterLockFiles) {
      const locks = readActiveWriterLockIds(this.codexHome, nowMs);
      if (locks.size !== cached.activeLockIds.size) return false;
      for (const id of locks) {
        if (!cached.activeLockIds.has(id)) return false;
      }
    }
    for (const [wtPath, prevExists] of cached.worktreeChecks) {
      if (fs.existsSync(wtPath) !== prevExists) return false;
    }
    for (const [runDir, prevDirStamp, resultPath, prevResStamp] of cached.runDirChecks) {
      if (fileStamp(runDir) !== prevDirStamp) return false;
      if (resultPath && fileStamp(resultPath) !== prevResStamp) return false;
    }
    return true;
  }

  getSnapshotVersion({ limit = 100, threadId = null } = {}) {
    const nowMs = Date.now();
    const baseKey = this._snapshotFingerprint(limit, threadId, nowMs);
    if (this._isSnapshotCacheStillFresh(this._snapshotCache, baseKey, nowMs)) {
      return this._snapshotCache.version;
    }
    return null;
  }

  getSnapshot({ limit = 100, threadId = null } = {}) {
    const nowMs = Date.now();
    const baseKey = this._snapshotFingerprint(limit, threadId, nowMs);
    if (this._isSnapshotCacheStillFresh(this._snapshotCache, baseKey, nowMs)) {
      return { ...this._snapshotCache.snapshot, fetchedAt: nowMs, version: this._snapshotCache.version };
    }

    const prefsMap = this.consoleDb.getAllPrefs();
    const dispatchTasksList = this._loadDispatchTasks();
    const dispatchBySession = new Map(dispatchTasksList.filter(t => t.session_id).map(t => [t.session_id, t]));
    const includedIds = [...dispatchBySession.keys()];
    if (threadId) includedIds.push(threadId);

    const probe = this._probeSchemas();
    const stateWarnings = probe.schemaWarning ? [probe.schemaWarning] : [];
    const dbErrors = probe.dbError ? [probe.dbError] : [];

    // 1. Read state_5.sqlite with index-friendly ordering and per-DB caching
    const orderExpr = probe.hasUpdatedAtMs ? 'COALESCE(updated_at_ms, updated_at * 1000)' : 'updated_at';
    const stateDbStamp = dbFileStamp(this.stateDbPath);
    const stateCacheKey = `${stateDbStamp}|${limit}|${includedIds.join(',')}|${probe.stateMissingSchema ? 1 : 0}`;
    let stateData;
    if (this._stateDataCache && this._stateDataCache.key === stateCacheKey) {
      stateData = this._stateDataCache.value;
    } else {
      const selectExpr = probe.stateThreadSelect || '*';
      const stateQuery = probe.stateMissingSchema
        ? { ok: true, missing: false, value: { projects: [], roots: [], threads: [], totalThreads: 0, spawnEdges: [] }, error: null }
        : this._queryDb(
            this.stateDbPath,
            (db) => {
              const tables = probe.stateTables || tableNames(db);
              if (!tables.has('threads')) {
                return { projects: [], roots: [], threads: [], totalThreads: 0, spawnEdges: [] };
              }
              const projects = tables.has('projects') ? db.prepare('SELECT id, name FROM projects').all() : [];
              const roots = tables.has('project_roots') && tables.has('projects') ? db.prepare(`
                SELECT pr.project_id, pr.path, p.name AS project_name
                FROM project_roots pr
                JOIN projects p ON p.id = pr.project_id
              `).all() : [];
              let threads;
              const useFastMsIndex = probe.hasUpdatedAtMs && !db.prepare('SELECT 1 FROM threads WHERE updated_at_ms IS NULL LIMIT 1').get();
              if (useFastMsIndex && includedIds.length === 0) {
                threads = db.prepare(`SELECT ${selectExpr} FROM threads ORDER BY updated_at_ms DESC LIMIT ?`).all(limit);
              } else if (useFastMsIndex) {
                threads = db.prepare(`
                  SELECT ${selectExpr} FROM threads
                  WHERE id IN (
                    SELECT id FROM (SELECT id FROM threads ORDER BY updated_at_ms DESC LIMIT ?)
                    UNION
                    SELECT value FROM json_each(?)
                  )
                  ORDER BY updated_at_ms DESC
                `).all(limit, JSON.stringify(includedIds));
              } else {
                threads = db.prepare(`
                  SELECT ${selectExpr} FROM threads
                  WHERE id IN (SELECT id FROM threads ORDER BY ${orderExpr} DESC LIMIT ?)
                     OR id IN (SELECT value FROM json_each(?))
                  ORDER BY ${orderExpr} DESC
                `).all(limit, JSON.stringify(includedIds));
              }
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
      stateData = stateQuery.value;
      if (stateQuery.ok) this._stateDataCache = { key: stateCacheKey, value: stateData };
    }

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
    const threadIdsKey = threadIds.join(',');

    // 2. Read goals_1.sqlite filtered by loaded threadIds (cached per DB stamp)
    const goalsKey = `${dbFileStamp(this.goalsDbPath)}|${threadIdsKey}`;
    let goalsMap;
    if (!threadIds.length) {
      goalsMap = new Map();
    } else if (this._goalsCache && this._goalsCache.key === goalsKey) {
      goalsMap = this._goalsCache.value;
    } else {
      const errLenBefore = dbErrors.length;
      goalsMap = this._withDb(
        this.goalsDbPath,
        (db) => {
          const ph = threadIds.map(() => '?').join(',');
          const rows = db.prepare(`SELECT * FROM thread_goals WHERE thread_id IN (${ph})`).all(...threadIds);
          return new Map(rows.map((r) => [r.thread_id, r]));
        },
        new Map(), dbErrors
      );
      if (dbErrors.length === errLenBefore) this._goalsCache = { key: goalsKey, value: goalsMap };
    }

    // 3. Read queue_1.sqlite filtered by loaded threadIds (cached per DB stamp)
    const queueKey = `${dbFileStamp(this.queueDbPath)}|${threadIdsKey}`;
    let queueCountMap;
    if (!threadIds.length) {
      queueCountMap = new Map();
    } else if (this._queueCache && this._queueCache.key === queueKey) {
      queueCountMap = this._queueCache.value;
    } else {
      const errLenBefore = dbErrors.length;
      queueCountMap = this._withDb(
        this.queueDbPath,
        (db) => {
          const ph = threadIds.map(() => '?').join(',');
          const rows = db.prepare(
            `SELECT thread_id, COUNT(*) AS cnt FROM queued_items WHERE thread_id IN (${ph}) GROUP BY thread_id`
          ).all(...threadIds);
          return new Map(rows.map((r) => [r.thread_id, r.cnt]));
        },
        new Map(), dbErrors
      );
      if (dbErrors.length === errLenBefore) this._queueCache = { key: queueKey, value: queueCountMap };
    }

    // 4. Read latest turn + latest agent reply in thread_history_1.sqlite incrementally
    const { latestTurnMap, latestItemMsMap, durationMap, latestReplyMap, latestReplyMetaMap } = this._fetchThreadActivityBatch(threadIds, dbErrors);
    const activeWriterLocks = readActiveWriterLockIds(this.codexHome, nowMs);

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
    const threadIdSet = new Set(stateData.threads.map(t => t.id));
    const preparedUnlinked = prepareUnlinkedDispatchTasks(
      dispatchTasksList.filter(t => !t.session_id || !threadIdSet.has(t.session_id))
    );
    const linkedDispatchTaskIds = new Set();
    const threadByDispatchTaskId = new Map();
    const inProgressRollouts = [];
    let minStaleAtMs = 0;
    const staleThreshold = staleInProgressThresholdMs();

    const tasks = stateData.threads.map((row) => {
      let dispatchTask = dispatchBySession.get(row.id) || null;
      if (!dispatchTask && preparedUnlinked.length) {
        dispatchTask = matchUnlinkedDispatchTask(row, preparedUnlinked, linkedDispatchTaskIds);
      }
      if (dispatchTask) linkedDispatchTaskIds.add(dispatchTask.task_id);
      const latestTurn = latestTurnMap.get(row.id) || null;
      const latestItemAtMs = latestItemMsMap.get(row.id) || 0;
      if (latestTurn?.status === 'inProgress') {
        const cleanRollout = stripExtendedPathPrefix(row.rollout_path);
        if (cleanRollout) inProgressRollouts.push([cleanRollout, fileStamp(cleanRollout)]);
      }
      const card = this._buildTaskCard(row, {
        pref: prefsMap.get(row.id) || null,
        goal: goalsMap.get(row.id) || null,
        dispatchTask,
        latestTurn,
        latestReplyMeta: latestReplyMetaMap.get(row.id) || null,
        latestItemAtMs,
        durationMs: durationMap.get(row.id) || 0,
        latestReplyText: latestReplyMap.get(row.id) || '',
        spawnEdge: spawnByChild.get(row.id) || null,
        childEdges: childrenByParent.get(row.id) || [],
        projectsById,
        projectRoots,
        queuedCount: queueCountMap.get(row.id) || 0,
        threadBindings: bindingsByThread.get(row.id) || [],
        threadOps: opsByThread.get(row.id) || [],
        hasLiveWriterLock: activeWriterLocks.has(row.id),
        nowMs,
        snapshotMode: true,
      });
      if (latestTurn?.status === 'inProgress' && card.latestTurnStatus === 'inProgress') {
        const lastActivityMs = Math.max(
          Number(row?.updated_at_ms || 0),
          Number(row?.updated_at ? row.updated_at * 1000 : 0),
          Number(latestTurn?.started_at ? latestTurn.started_at * 1000 : 0),
          Number(latestItemAtMs || 0),
        );
        if (lastActivityMs > 0) {
          const staleAt = lastActivityMs + staleThreshold;
          if (!minStaleAtMs || staleAt < minStaleAtMs) minStaleAtMs = staleAt;
        }
      }
      if (dispatchTask) threadByDispatchTaskId.set(dispatchTask.task_id, card);
      return card;
    });

    const byId = new Map(tasks.map(task => [task.id, task]));
    const results = new Map();
    const runDirChecks = [];
    const dispatchPids = [];
    const worktreeChecks = [];
    const seenWorktrees = new Set();
    for (const record of dispatchTasksList) {
      const result = readDispatchRunResult(record.run_dir);
      results.set(record.task_id, result);
      if (record.run_dir) {
        const cachedRes = DISPATCH_RUN_RESULT_CACHE.get(record.run_dir);
        runDirChecks.push([
          record.run_dir,
          cachedRes ? cachedRes.dirStamp : fileStamp(record.run_dir),
          cachedRes?.resultPath || null,
          cachedRes ? cachedRes.resultStamp : '0',
        ]);
      }
      if (record.status === 'running' && record.pid != null) {
        dispatchPids.push([record.pid, isPidAlive(record.pid)]);
      }
      if (record.worktree_path) {
        const cleanWt = stripExtendedPathPrefix(record.worktree_path);
        if (cleanWt && !seenWorktrees.has(cleanWt)) {
          seenWorktrees.add(cleanWt);
          worktreeChecks.push([cleanWt, fs.existsSync(cleanWt)]);
        }
      }
      const id = record.session_id || record.task_id;
      if (byId.has(id) || linkedDispatchTaskIds.has(record.task_id)) continue;
      const card = this._buildSyntheticDispatchCard(record, {
        pref: prefsMap.get(id) || null,
        result,
        projectsById,
        projectRoots,
        threadBindings: bindingsByThread.get(id) || [],
        threadOps: opsByThread.get(id) || [],
        nowMs,
      });
      byId.set(id, card);
      threadByDispatchTaskId.set(record.task_id, card);
      tasks.push(card);
    }
    tasks.sort((a, b) => b.updatedAtMs - a.updatedAtMs);

    const managedAgents = dispatchTasksList
      .map((t) => {
        const result = results.get(t.task_id);
        const linkedThread = byId.get(t.session_id || t.task_id) || threadByDispatchTaskId.get(t.task_id);
        const cleanRepo = stripExtendedPathPrefix(t.repo_root || t.original_cwd || '');
        const cleanWt = stripExtendedPathPrefix(t.worktree_path || t.workdir || '');
        const opList = opsByThread.get(linkedThread?.id || t.session_id || t.task_id) || [];
        const hasRunningOp = opList.some((o) => o.status === 'running');
        const effectiveStatus =
          t.status === 'running' && t.pid != null && !hasRunningOp && !isPidAlive(t.pid)
            ? 'interrupted'
            : (t.status || linkedThread?.status?.code || 'unknown');
        const isRunning = effectiveStatus === 'running';
        const hasPendingActiveTurn = Boolean(
          isRunning &&
          t.active_run_dir &&
          !fs.existsSync(path.join(stripExtendedPathPrefix(t.active_run_dir), 'result.json'))
        );
        const resultIsFailed = Boolean(
          result && (result.report?.status === 'failed' || (result.exit_code != null && result.exit_code !== 0))
        );
        const hideStaleResult = isRunning && (hasPendingActiveTurn || resultIsFailed);
        return {
          kind: 'dispatch',
          id: t.task_id,
          taskId: t.task_id,
          threadId: linkedThread?.id || t.session_id || null,
          title:
            linkedThread?.title ||
            `${path.basename(cleanRepo)} · ${t.task_id}`,
          projectName: cleanRepo ? path.basename(cleanRepo) : '',
          status: effectiveStatus,
          outcome: classifyDispatchOutcome({ ...t, status: effectiveStatus }, result),
          model: t.model || linkedThread?.model || '',
          effort: t.effort || '',
          difficulty: t.difficulty || '',
          branch: t.branch || '',
          worktreePath: cleanWt,
          repoRoot: cleanRepo,
          isolation: t.isolation || '',
          sandbox: t.sandbox || '',
          approvalPolicy: t.approval_policy || null,
          exitCode: isRunning ? null : (t.exit_code ?? null),
          createdAt: t.created_at,
          updatedAt: t.updated_at,
          tokensUsed: linkedThread?.tokensUsed || tokensFromUsage(result?.usage),
          summary: hideStaleResult
            ? (linkedThread?.latestReply || '')
            : (result?.report?.summary || result?.summary || linkedThread?.latestReply || ''),
          changedFiles: hideStaleResult ? [] : (result?.report?.files_modified || result?.changed_files || []),
          verificationPassed: hideStaleResult ? false : Boolean(result?.report?.verification_passed),
          risks: hideStaleResult ? [] : (result?.report?.risks_or_followups || []),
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
      runningCount: nonSubagentTasks.filter((t) => !t.settled && t.status.code === 'running').length,
      goalBlockedCount: tasks.filter((t) => !t.hidden && !t.settled && t.status.code === 'blocked').length,
      goalActiveCount: tasks.filter((t) => t.status.code === 'goal_active').length,
      pinnedCount: tasks.filter((t) => t.pinned).length,
      managedCount: managedAgents.length,
      subagentThreadCount: tasks.filter((t) => t.isSubagent).length,
      collabCount: bindings.length,
      runningOpsCount: recentOps.filter((o) => o.status === 'running').length,
    };

    const projects = [...new Set(tasks.map((t) => t.projectName).filter(Boolean))].sort();
    const worktrees = [...new Set(tasks.map((t) => t.worktreeLabel).filter(Boolean))].sort();

    const version = ++this._snapshotVersion;
    const snapshot = {
      connected: health.stateDbExists && !dbError && !schemaWarning,
      schemaWarning,
      dbError,
      health,
      stats,
      analytics: buildGlobalAnalytics(tasks, managedAgents, nowMs),
      filters: { projects, worktrees },
      tasks,
      managedAgents,
      bindings,
      recentOps: recentOps.slice(0, 25),
      fetchedAt: Date.now(),
      version,
    };

    this._snapshotCache = {
      baseKey,
      version,
      snapshot,
      minStaleAtMs,
      inProgressRollouts,
      dispatchPids,
      worktreeChecks,
      runDirChecks,
      hasWriterLockFiles: activeWriterLocks.size > 0,
      activeLockIds: activeWriterLocks,
    };
    return snapshot;
  }

  _fetchThreadActivityBatch(threadIds, dbErrors) {
    const latestTurnMap = new Map();
    const latestItemMsMap = new Map();
    const durationMap = new Map();
    const latestReplyMap = new Map();
    const latestReplyMetaMap = new Map();
    if (!threadIds.length) return { latestTurnMap, latestItemMsMap, durationMap, latestReplyMap, latestReplyMetaMap };

    const historyStamp = dbFileStamp(this.historyDbPath);
    if (historyStamp === '0|0') {
      this._threadActivityCache.clear();
      this._historyActivityMeta = { dbStamp: '0|0', dataVersion: -1, hasProjectionState: null };
      return { latestTurnMap, latestItemMsMap, durationMap, latestReplyMap, latestReplyMetaMap };
    }

    // Fast path: if the history DB + WAL files are unchanged and all requested threads are cached, skip SQL entirely.
    if (this._historyActivityMeta.dbStamp === historyStamp && this._threadActivityCache.size > 0) {
      let allCached = true;
      for (const id of threadIds) {
        if (!this._threadActivityCache.has(id)) {
          allCached = false;
          break;
        }
      }
      if (allCached) {
        for (const id of threadIds) {
          const c = this._threadActivityCache.get(id);
          if (c.latestTurn) latestTurnMap.set(id, c.latestTurn);
          if (c.latestItemAtMs) latestItemMsMap.set(id, c.latestItemAtMs);
          if (c.durationMs) durationMap.set(id, c.durationMs);
          if (c.latestReply) latestReplyMap.set(id, c.latestReply);
          if (c.latestReplyMeta) latestReplyMetaMap.set(id, c.latestReplyMeta);
        }
        return { latestTurnMap, latestItemMsMap, durationMap, latestReplyMap, latestReplyMetaMap };
      }
    }

    this._withDb(
      this.historyDbPath,
      (db) => {
        const placeholders = threadIds.map(() => '?').join(',');
        const turnRows = db.prepare(`
          SELECT thread_id, turn_id, status, started_at, completed_at, duration_ms, rollout_ordinal, error_json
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

        const inProgressIds = [...latestTurnMap.entries()]
          .filter(([, row]) => row.status === 'inProgress')
          .map(([id]) => id);
        if (inProgressIds.length) {
          const ipPh = inProgressIds.map(() => '?').join(',');
          const itemRows = db.prepare(`
            SELECT thread_id, MAX(created_at_ms) AS max_ms
            FROM thread_items
            WHERE thread_id IN (${ipPh})
            GROUP BY thread_id
          `).all(...inProgressIds);
          for (const r of itemRows) {
            if (r.max_ms) latestItemMsMap.set(r.thread_id, Number(r.max_ms));
          }
        }

        // Determine per-thread item version keys cheaply so only dirty/uncached threads scan thread_items.
        const historyDbChanged = this._historyActivityMeta.dbStamp !== historyStamp;
        if (historyDbChanged || this._historyActivityMeta.hasProjectionState === null) {
          const tables = tableNames(db);
          this._historyActivityMeta.hasProjectionState = tables.has('thread_history_projection_state');
        }
        const versionByThread = new Map();
        if (this._historyActivityMeta.hasProjectionState) {
          const projRows = db.prepare(`
            SELECT thread_id, next_rollout_byte_offset, next_rollout_ordinal
            FROM thread_history_projection_state
            WHERE thread_id IN (${placeholders})
          `).all(...threadIds);
          for (const p of projRows) {
            versionByThread.set(p.thread_id, `p:${p.next_rollout_ordinal}:${p.next_rollout_byte_offset}`);
          }
        }
        const missingProjIds = threadIds.filter(id => !versionByThread.has(id));
        if (missingProjIds.length) {
          const mPh = missingProjIds.map(() => '?').join(',');
          const ordRows = db.prepare(`
            SELECT thread_id, MAX(rollout_ordinal) AS max_ord, COUNT(*) AS cnt
            FROM thread_items
            WHERE thread_id IN (${mPh})
            GROUP BY thread_id
          `).all(...missingProjIds);
          for (const o of ordRows) {
            versionByThread.set(o.thread_id, `o:${o.max_ord}:${o.cnt}`);
          }
        }

        const dirtyReplyIds = [];
        for (const id of threadIds) {
          const itemVer = versionByThread.get(id) || 'empty';
          const cached = this._threadActivityCache.get(id);
          if (cached && cached.itemVer === itemVer) {
            if (cached.latestReply) latestReplyMap.set(id, cached.latestReply);
            if (cached.latestReplyMeta) latestReplyMetaMap.set(id, cached.latestReplyMeta);
          } else {
            dirtyReplyIds.push(id);
          }
        }

        if (dirtyReplyIds.length) {
          const latestAgentStmt = db.prepare(`
            SELECT turn_id, item_json
            FROM thread_items
            WHERE thread_id = ? AND item_type = 'agentMessage'
            ORDER BY rollout_ordinal DESC
            LIMIT 1
          `);
          for (const id of dirtyReplyIds) {
            const r = latestAgentStmt.get(id);
            if (r) {
              const parsed = parseItemJson(r.item_json);
              const text = extractTextFromItem('agentMessage', parsed);
              if (text) latestReplyMap.set(id, text);
              latestReplyMetaMap.set(id, {
                turnId: r.turn_id || null,
                isFinal: parsed?.phase !== 'commentary',
              });
            }
          }
        }

        for (const id of threadIds) {
          const itemVer = versionByThread.get(id) || 'empty';
          setLru(this._threadActivityCache, id, {
            itemVer,
            latestTurn: latestTurnMap.get(id) || null,
            latestItemAtMs: latestItemMsMap.get(id) || 0,
            durationMs: durationMap.get(id) || 0,
            latestReply: latestReplyMap.get(id) || '',
            latestReplyMeta: latestReplyMetaMap.get(id) || null,
          }, 600);
        }
        this._historyActivityMeta.dbStamp = historyStamp;
      },
      null, dbErrors
    );

    return { latestTurnMap, latestItemMsMap, durationMap, latestReplyMap, latestReplyMetaMap };
  }

  /**
   * Resolve a single thread by exact ID, task_id, or unambiguous prefix directly
   * without scanning 200+ threads via getSnapshot().
   */
  resolveThread(threadIdOrPrefix) {
    const dispatchTasksList = this._loadDispatchTasks();
    const stateMatch = this._withDb(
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
      const dispatchTask =
        dispatchTasksList.find(t => t.session_id === row.id || t.task_id === row.id) ||
        matchUnlinkedDispatchTask(row, dispatchTasksList.filter(t => !t.session_id)) ||
        null;
      const goal = this._withDb(
        this.goalsDbPath,
        db => db.prepare('SELECT * FROM thread_goals WHERE thread_id = ? LIMIT 1').get(row.id) || null,
        null
      );
      const queuedCount = this._withDb(
        this.queueDbPath,
        db => db.prepare('SELECT COUNT(*) AS cnt FROM queued_items WHERE thread_id = ?').get(row.id)?.cnt || 0,
        0
      );
      const nowMs = Date.now();
      const { latestTurnMap, latestItemMsMap, durationMap, latestReplyMap, latestReplyMetaMap } = this._fetchThreadActivityBatch([row.id]);
      const activeWriterLocks = readActiveWriterLockIds(this.codexHome, nowMs);
      const ops = this.consoleDb.listOps({ threadId: row.id, limit: 25 });
      const bindings = this.consoleDb.listBindings({ threadId: row.id, limit: 20 });
      const task = this._buildTaskCard(row, {
        pref: this.consoleDb.getThreadPref(row.id),
        goal,
        dispatchTask,
        latestTurn: latestTurnMap.get(row.id) || null,
        latestReplyMeta: latestReplyMetaMap.get(row.id) || null,
        latestItemAtMs: latestItemMsMap.get(row.id) || 0,
        durationMs: durationMap.get(row.id) || 0,
        latestReplyText: latestReplyMap.get(row.id) || '',
        spawnEdge: stateMatch.spawnEdge,
        childEdges: stateMatch.childEdges,
        projectsById,
        projectRoots,
        queuedCount,
        threadBindings: bindings,
        threadOps: ops,
        hasLiveWriterLock: activeWriterLocks.has(row.id),
        nowMs,
      });
      return { ambiguous: false, task, dispatchRecord: dispatchTask, childEdges: stateMatch.childEdges, ops, bindings };
    }

    // Fallback: dispatch task match (redirect to real thread in state_5.sqlite when linked!)
    const exactDispatch = dispatchTasksList.find(t => t.session_id === threadIdOrPrefix || t.task_id === threadIdOrPrefix);
    const dispatchMatches = exactDispatch
      ? [exactDispatch]
      : dispatchTasksList.filter(t => (t.session_id || t.task_id).startsWith(threadIdOrPrefix));
    if (dispatchMatches.length > 1) {
      return { ambiguous: true, task: null, dispatchRecord: null };
    }
    if (dispatchMatches.length === 1) {
      const record = dispatchMatches[0];
      if (record.session_id && record.session_id !== threadIdOrPrefix) {
        const redirected = this.resolveThread(record.session_id);
        if (redirected.task) return redirected;
      }
      if (!record.session_id && (record.worktree_path || record.workdir)) {
        const liveMatchId = this._withDb(
          this.stateDbPath,
          (db) => {
            const tables = tableNames(db);
            if (!tables.has('threads')) return null;
            const cols = tableColumns(db, 'threads');
            const orderExpr = cols.has('updated_at_ms') ? 'COALESCE(updated_at_ms, updated_at * 1000)' : 'updated_at';
            const candidates = db.prepare(`SELECT * FROM threads WHERE source = 'exec' ORDER BY ${orderExpr} DESC LIMIT 40`).all();
            const found = candidates.find(r => matchUnlinkedDispatchTask(r, [record]) != null);
            return found?.id || null;
          },
          null
        );
        if (liveMatchId && liveMatchId !== threadIdOrPrefix) {
          const redirected = this.resolveThread(liveMatchId);
          if (redirected.task) return redirected;
        }
      }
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

  getThreadDetail(threadId, { resolved: preResolved = null } = {}) {
    const resolved = preResolved || this.resolveThread(threadId);
    const task = resolved.task;
    if (!task) return { task: null, turns: [], messages: [], latestError: null, queuedItems: [], childThreads: [], ops: [], bindings: [] };
    threadId = task.id;

    if (task.source === 'dispatch') {
      const record = resolved.dispatchRecord;
      const messages = dispatchMessages(record, task);
      const subAgentItems = task.sessionId ? this._withDb(this.historyDbPath, db => readSubAgentItems(db, threadId), []) : [];
      const failedOrLimited = task.status.code === 'failed' || task.status.code === 'limited';
      const errMsg = failedOrLimited ? (record?.error || task.summary || '') : '';
      const latestError = errMsg
        ? { message: errMsg, code: task.status.code === 'limited' ? 'usageLimitExceeded' : null, details: null, turnId: null }
        : null;
      return {
        task,
        turns: [],
        messages,
        latestError,
        progress: buildThreadProgress({ task, items: messages, subAgentItems, latestError }),
        queuedItems: [],
        childThreads: [],
        ops: resolved.ops,
        bindings: resolved.bindings,
      };
    }

    const detailStamp = `${threadId}|${currentLocale()}|${dbFileStamp(this.historyDbPath)}|${dbFileStamp(this.queueDbPath)}|${dbFileStamp(this.stateDbPath)}|${task.status?.code || ''}|${task.updatedAtMs || 0}|${task.latestTurnStatus || ''}|${resolved.ops?.length || 0}`;
    const cachedDetail = this._detailCache.get(threadId);
    if (cachedDetail && cachedDetail.stamp === detailStamp && task.status?.code !== 'running') {
      return {
        ...cachedDetail.value,
        task,
        ops: resolved.ops,
        bindings: resolved.bindings,
      };
    }

    const history = this._withDb(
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

    const queuedItems = this._withDb(
      this.queueDbPath,
      (db) => db.prepare(`
        SELECT id, payload_json, queue_order, created_at_ms
        FROM queued_items
        WHERE thread_id = ?
        ORDER BY queue_order ASC
      `).all(threadId),
      []
    );

    const latestTurn = history.turns[0] || null;
    let latestError = null;
    if (latestTurn?.status === 'failed') {
      const parsed = parseTurnError(latestTurn.error_json);
      if (parsed) latestError = { ...parsed, turnId: latestTurn.turn_id };
    }
    if (!latestError && (task.status.code === 'failed' || task.status.code === 'limited')) {
      const rec = resolved.dispatchRecord;
      const runResult = rec?.run_dir ? readDispatchRunResult(rec.run_dir) : null;
      let fallbackMsg = rec?.error || runResult?.error || '';
      let fallbackCode = task.status.code === 'limited' ? 'usageLimitExceeded' : null;
      if (!fallbackMsg && rec?.status === 'timed_out') {
        const exitCode = Number(runResult?.exit_code ?? rec?.exit_code ?? 0);
        fallbackMsg = exitCode === 125
          ? msg("Task stopped after exceeding the idle output timeout.")
          : msg("Task timed out before finishing.");
        fallbackCode = exitCode === 125 ? 'idle_timeout' : 'timed_out';
      } else if (!fallbackMsg && runResult?.report?.status === 'failed') {
        fallbackMsg = runResult.report.summary || '';
      }
      if (fallbackMsg) {
        latestError = {
          message: fallbackMsg,
          code: fallbackCode,
          details: null,
          turnId: latestTurn?.turn_id || null,
        };
      }
    }

    const childIds = (resolved.childEdges || []).map(e => e.child_thread_id);
    const childNowMs = Date.now();
    const childActivity = childIds.length ? this._fetchThreadActivityBatch(childIds) : null;
    const childWriterLocks = childIds.length ? readActiveWriterLockIds(this.codexHome, childNowMs) : new Set();
    const childThreads = childIds.length ? this._withDb(
      this.stateDbPath,
      (db) => {
        const ph = childIds.map(() => '?').join(',');
        const cols = tableColumns(db, 'threads');
        const selectCols = ['id', 'updated_at', 'source']
          .concat(['title', 'name', 'preview', 'updated_at_ms', 'archived', 'rollout_path', 'agent_nickname', 'agent_path', 'agent_role', 'tokens_used', 'thread_source'].filter(c => cols.has(c)))
          .join(', ');
        return db.prepare(`SELECT ${selectCols} FROM threads WHERE id IN (${ph})`)
          .all(...childIds)
          .map(row => {
            const subMeta = parseSubagentMeta(row);
            const latestChildTurn = childActivity?.latestTurnMap.get(row.id) || null;
            const childRolloutTail = latestChildTurn?.status === 'inProgress'
              ? readRolloutTailOutcome(row.rollout_path)
              : { mtimeMs: 0, outcome: null };
            return {
              id: row.id,
              shortId: row.id.slice(0, 8),
              title: cleanDisplayTitle({
                threadName: row.name,
                rawTitle: row.title,
                preview: row.preview,
                agentNickname: subMeta.nickname || row.agent_nickname,
                agentPath: subMeta.agentPath,
                id: row.id,
              }),
              agentNickname: subMeta.nickname || row.agent_nickname || null,
              agentPath: subMeta.agentPath || null,
              agentRole: row.agent_role || null,
              tokensUsed: Number(row.tokens_used || 0),
              status: computeEffectiveStatus({
                thread: row,
                latestTurn: latestChildTurn,
                latestReplyMeta: childActivity?.latestReplyMetaMap.get(row.id) || null,
                hasLiveWriterLock: childWriterLocks.has(row.id),
                latestItemAtMs: childActivity?.latestItemMsMap.get(row.id) || 0,
                rolloutMtimeMs: childRolloutTail.mtimeMs,
                rolloutOutcome: childRolloutTail.outcome,
                nowMs: childNowMs,
              }),
              updatedAtMs: row.updated_at_ms || (row.updated_at ? row.updated_at * 1000 : 0),
            };
          });
      },
      []
    ) : [];

    const detail = {
      task,
      turns: history.turns,
      messages: history.messages.map(m => m.text.length > 4000 ? { ...m, text: m.text.slice(0, 4000) + msg("\n…(truncated)") } : m),
      latestError,
      progress: buildThreadProgress({
        task,
        turns: history.turns,
        items: history.progressItems,
        subAgentItems: history.subAgentItems,
        latestError,
      }),
      queuedItems,
      childThreads,
      ops: resolved.ops,
      bindings: resolved.bindings,
    };
    if (task.status?.code !== 'running') {
      setLru(this._detailCache, threadId, { stamp: detailStamp, value: detail }, 32);
    }
    return detail;
  }
}
