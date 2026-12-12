import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { VALID_EFFORTS } from './engine-config.mjs';

const DEFAULT_UI_PREFS = Object.freeze({
  locale: 'en',
  uiStyle: 'minimal',
  catEnabled: true,
  catLinkTaskStatus: false,
  progressCardEnabled: true,
  traceDisplayMode: 'grouped',
  autoCheckUpdates: true,
  defaultModel: '',
  defaultEffort: 'auto',
  fastMode: false,
  warmupMode: 'auto',
  idleTimeoutSec: 180,
  notifySound: false,
  autoSortNeedsAttention: true,
});

const DEFAULT_MAX_OPS = 500;
const DEFAULT_OPS_RETENTION_DAYS = 30;

export function redactSensitiveText(text) {
  if (typeof text !== 'string' || !text) return text;
  return text
    .replace(/(?<![A-Za-z0-9_-])sk-(?:proj-|svcacct-|admin-|ant-)?[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g, '[REDACTED_KEY]')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '[REDACTED_GH_TOKEN]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED_GH_PAT]')
    .replace(/\bAIza[0-9A-Za-z_-]{30,}\b/g, '[REDACTED_API_KEY]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]')
    .replace(/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, '[REDACTED_SLACK_TOKEN]')
    .replace(/(x-codeium-csrf-token\s*[:=]\s*["']?)[^\s"',]+/gi, '$1[REDACTED]')
    .replace(/(ANTIGRAVITY_CSRF_TOKEN\s*=\s*["']?)[^\s"',]+/gi, '$1[REDACTED]')
    .replace(/(Authorization\s*:\s*Bearer\s+)[^\s"',]+/gi, '$1[REDACTED]')
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+:[^/\s@]+)@/gi, '$1[REDACTED]@');
}

function sanitizeMetaValue(val) {
  if (typeof val === 'string') return redactSensitiveText(val);
  if (Array.isArray(val)) return val.map(sanitizeMetaValue);
  if (val && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (/(token|secret|password|api_?key|csrf)/i.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeMetaValue(v);
      }
    }
    return out;
  }
  return val;
}

function validUiPref(key, value) {
  if (key === 'locale') return value === 'en' || value === 'zh-CN';
  if (key === 'uiStyle') return value === 'minimal' || value === 'glow';
  if (key === 'traceDisplayMode') return value === 'grouped' || value === 'expanded';
  if (key === 'defaultModel') return typeof value === 'string' && value.length <= 160 && !/[\x00-\x1f]/.test(value);
  if (key === 'defaultEffort') return VALID_EFFORTS.includes(value);
  if (key === 'warmupMode') return ['auto', 'copy', 'symlink', 'off'].includes(value);
  if (key === 'idleTimeoutSec') return Number.isInteger(value) && value >= 0 && value <= 3600;
  return ['catEnabled', 'catLinkTaskStatus', 'progressCardEnabled', 'autoCheckUpdates', 'fastMode', 'notifySound', 'autoSortNeedsAttention'].includes(key) && typeof value === 'boolean';
}

export class ConsoleDB {
  constructor(dataDir) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      try { fs.chmodSync(dataDir, 0o700); } catch { /* ignore */ }
    }
    this.dbPath = path.join(dataDir, 'console.sqlite');
    this.db = new DatabaseSync(this.dbPath);
    this._lastPruneMs = 0;
    this._mutationSeq = 0;
    this._uiPrefsCache = null;
    this._allPrefsCache = null;
    this._opsCache = new Map();
    this._bindingsCache = new Map();
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 3000;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS ui_prefs (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS app_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS thread_prefs (
        thread_id TEXT PRIMARY KEY,
        pinned INTEGER NOT NULL DEFAULT 0,
        pinned_at INTEGER,
        hidden INTEGER NOT NULL DEFAULT 0,
        settled INTEGER NOT NULL DEFAULT 0,
        settled_at INTEGER,
        custom_title TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS console_ops (
        id TEXT PRIMARY KEY,
        thread_id TEXT,
        op_type TEXT NOT NULL,
        prompt TEXT NOT NULL,
        mode TEXT,
        status TEXT NOT NULL,
        output_text TEXT,
        error_text TEXT,
        meta_json TEXT,
        dedup_key TEXT,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        duration_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_console_ops_thread ON console_ops(thread_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_console_ops_started ON console_ops(started_at DESC);

      CREATE TABLE IF NOT EXISTS collab_bindings (
        id TEXT PRIMARY KEY,
        change_key TEXT NOT NULL,
        goal_title TEXT NOT NULL,
        thread_id TEXT,
        task_id TEXT,
        owner_role TEXT NOT NULL DEFAULT 'codex',
        status TEXT NOT NULL DEFAULT 'active',
        repo_path TEXT,
        branch TEXT,
        notes TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_collab_bindings_thread ON collab_bindings(thread_id);
      CREATE INDEX IF NOT EXISTS idx_collab_bindings_updated ON collab_bindings(updated_at DESC);

      CREATE TABLE IF NOT EXISTS collab_messages (
        id TEXT PRIMARY KEY,
        binding_id TEXT,
        thread_id TEXT,
        direction TEXT NOT NULL DEFAULT 'note',
        author TEXT NOT NULL DEFAULT 'antigravity',
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_collab_messages_binding ON collab_messages(binding_id, created_at DESC);
    `);

    for (const ddl of [
      'ALTER TABLE thread_prefs ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE thread_prefs ADD COLUMN settled INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE thread_prefs ADD COLUMN settled_at INTEGER',
    ]) {
      try {
        this.db.exec(ddl);
      } catch {
        // column already exists
      }
    }

    // Mark orphaned running ops from previous server lifetime as interrupted with explicit restart diagnostics
    const now = Date.now();
    const staleRunning = this.db.prepare(`SELECT id, started_at, meta_json FROM console_ops WHERE status = 'running'`).all();
    if (staleRunning.length) {
      const updateStmt = this.db.prepare(`
        UPDATE console_ops
        SET status = 'interrupted',
            error_text = COALESCE(error_text, 'The MCP server restarted and interrupted the background operation. Check for any remaining worktree.'),
            meta_json = ?,
            finished_at = COALESCE(finished_at, ?),
            duration_ms = COALESCE(duration_ms, ?)
        WHERE id = ? AND status = 'running'
      `);
      this.db.exec('BEGIN IMMEDIATE');
      try {
        for (const row of staleRunning) {
          let meta = {};
          try { meta = row.meta_json ? JSON.parse(row.meta_json) : {}; } catch { meta = {}; }
          const nextMeta = JSON.stringify({
            ...meta,
            recoveredOnStartup: true,
            interruptedReason: 'server_restart',
            recoveredAt: now,
          });
          const durationMs = Math.max(0, now - Number(row.started_at || now));
          updateStmt.run(nextMeta, now, durationMs, row.id);
        }
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }

    this.pruneOldOps();
    this._stmts = {
      dataVersion: this.db.prepare('PRAGMA data_version'),
      getUiPrefs: this.db.prepare('SELECT key, value FROM ui_prefs'),
      upsertUiPref: this.db.prepare(`
        INSERT INTO ui_prefs (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `),
      getMeta: this.db.prepare('SELECT value, updated_at FROM app_meta WHERE key = ?'),
      setMeta: this.db.prepare(`
        INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `),
      deleteMeta: this.db.prepare('DELETE FROM app_meta WHERE key = ?'),
      getAllPrefs: this.db.prepare(`
        SELECT thread_id, pinned, pinned_at, hidden, settled, settled_at, custom_title, updated_at
        FROM thread_prefs
      `),
      getThreadPref: this.db.prepare(`
        SELECT thread_id, pinned, pinned_at, hidden, settled, settled_at, custom_title, updated_at
        FROM thread_prefs WHERE thread_id = ?
      `),
      getThreadPrefBasic: this.db.prepare(
        'SELECT pinned, pinned_at, hidden, settled, settled_at, custom_title FROM thread_prefs WHERE thread_id = ?'
      ),
      upsertThreadPref: this.db.prepare(`
        INSERT INTO thread_prefs (thread_id, pinned, pinned_at, hidden, settled, settled_at, custom_title, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(thread_id) DO UPDATE SET
          pinned = excluded.pinned,
          pinned_at = excluded.pinned_at,
          hidden = excluded.hidden,
          settled = excluded.settled,
          settled_at = excluded.settled_at,
          custom_title = excluded.custom_title,
          updated_at = excluded.updated_at
      `),
      findRecentDuplicate: this.db.prepare(`
        SELECT id, status, started_at
        FROM console_ops
        WHERE dedup_key = ? AND started_at >= ? AND status IN ('running', 'succeeded')
        ORDER BY started_at DESC
        LIMIT 1
      `),
      insertOp: this.db.prepare(`
        INSERT INTO console_ops (id, thread_id, op_type, prompt, mode, status, meta_json, dedup_key, started_at)
        VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?)
      `),
      getOpTiming: this.db.prepare('SELECT started_at, meta_json FROM console_ops WHERE id = ?'),
      finishOp: this.db.prepare(`
        UPDATE console_ops
        SET status = ?, output_text = ?, error_text = ?, meta_json = ?, finished_at = ?, duration_ms = ?
        WHERE id = ?
      `),
      getOp: this.db.prepare('SELECT * FROM console_ops WHERE id = ?'),
      listOpsByThread: this.db.prepare('SELECT * FROM console_ops WHERE thread_id = ? ORDER BY started_at DESC LIMIT ?'),
      listOpsAll: this.db.prepare('SELECT * FROM console_ops ORDER BY started_at DESC LIMIT ?'),
      getBinding: this.db.prepare('SELECT * FROM collab_bindings WHERE id = ?'),
      listBindingsByThread: this.db.prepare('SELECT * FROM collab_bindings WHERE thread_id = ? ORDER BY updated_at DESC LIMIT ?'),
      listBindingsAll: this.db.prepare('SELECT * FROM collab_bindings ORDER BY updated_at DESC LIMIT ?'),
      findBindingByKey: this.db.prepare(
        "SELECT * FROM collab_bindings WHERE change_key = ? AND COALESCE(thread_id, '') = COALESCE(?, '') LIMIT 1"
      ),
      updateBinding: this.db.prepare(`
        UPDATE collab_bindings
        SET change_key = ?, goal_title = ?, thread_id = ?, task_id = ?,
            owner_role = ?, status = ?, repo_path = ?, branch = ?, notes = ?, updated_at = ?
        WHERE id = ?
      `),
      insertBinding: this.db.prepare(`
        INSERT INTO collab_bindings (
          id, change_key, goal_title, thread_id, task_id, owner_role,
          status, repo_path, branch, notes, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      deleteBindingMessages: this.db.prepare('DELETE FROM collab_messages WHERE binding_id = ?'),
      deleteBinding: this.db.prepare('DELETE FROM collab_bindings WHERE id = ?'),
      insertCollabMessage: this.db.prepare(`
        INSERT INTO collab_messages (id, binding_id, thread_id, direction, author, content, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `),
      touchBinding: this.db.prepare('UPDATE collab_bindings SET updated_at = ? WHERE id = ?'),
    };
  }

  _bumpRevision() {
    this._mutationSeq += 1;
    this._uiPrefsCache = null;
    this._allPrefsCache = null;
    this._opsCache.clear();
    this._bindingsCache.clear();
  }

  getRevision() {
    let dv = 0;
    try {
      dv = Number(this._stmts?.dataVersion?.get()?.data_version || 0);
    } catch {
      dv = 0;
    }
    return `${this._mutationSeq}:${dv}`;
  }

  pruneOldOps({ maxRows = null, retentionDays = null } = {}) {
    const maxKeep = Math.max(
      1,
      Number.isInteger(maxRows) ? maxRows : Number(process.env.CODEX_CONSOLE_MAX_OPS) || DEFAULT_MAX_OPS
    );
    const days = Math.max(
      0,
      Number.isInteger(retentionDays)
        ? retentionDays
        : Number(process.env.CODEX_CONSOLE_OPS_RETENTION_DAYS ?? DEFAULT_OPS_RETENTION_DAYS)
    );
    let deleted = 0;
    if (days > 0) {
      const cutoff = Date.now() - days * 86_400_000;
      const res = this.db.prepare(`
        DELETE FROM console_ops WHERE status != 'running' AND started_at < ?
      `).run(cutoff);
      deleted += Number(res.changes || 0);
    }
    const overflow = this.db.prepare(`
      DELETE FROM console_ops
      WHERE id IN (
        SELECT id FROM console_ops
        WHERE status != 'running'
        ORDER BY started_at DESC
        LIMIT -1 OFFSET ?
      )
    `).run(maxKeep);
    deleted += Number(overflow.changes || 0);
    this._lastPruneMs = Date.now();
    if (deleted > 0) this._bumpRevision();
    return { deleted };
  }

  getUiPrefs() {
    const rev = this.getRevision();
    if (this._uiPrefsCache && this._uiPrefsCache.rev === rev) {
      return { ...this._uiPrefsCache.value };
    }
    const prefs = { ...DEFAULT_UI_PREFS };
    for (const { key, value } of this._stmts.getUiPrefs.all()) {
      let parsed = value === 'true' ? true : value === 'false' ? false : value;
      if (key === 'idleTimeoutSec' && typeof parsed === 'string' && /^\d+$/.test(parsed)) {
        parsed = Number(parsed);
      }
      if (validUiPref(key, parsed)) prefs[key] = parsed;
    }
    this._uiPrefsCache = { rev, value: prefs };
    return { ...prefs };
  }

  setUiPrefs(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new TypeError('UI preferences must be an object.');
    }
    const entries = Object.entries(patch);
    for (const [key, value] of entries) {
      if (!validUiPref(key, value)) throw new TypeError(`Invalid UI preference: ${key}`);
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const now = Date.now();
      for (const [key, value] of entries) this._stmts.upsertUiPref.run(key, String(value), now);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    this._bumpRevision();
    return this.getUiPrefs();
  }

  resetUiPrefs() {
    this.db.exec('DELETE FROM ui_prefs');
    this._bumpRevision();
    return this.getUiPrefs();
  }

  getMeta(key) {
    const row = this._stmts.getMeta.get(key);
    if (!row) return null;
    try {
      return JSON.parse(row.value);
    } catch {
      return null;
    }
  }

  setMeta(key, value) {
    const now = Date.now();
    this._stmts.setMeta.run(key, JSON.stringify(value), now);
    this._bumpRevision();
    return value;
  }

  deleteMeta(key) {
    this._stmts.deleteMeta.run(key);
    this._bumpRevision();
  }

  getAllPrefs() {
    const rev = this.getRevision();
    if (this._allPrefsCache && this._allPrefsCache.rev === rev) {
      return new Map(this._allPrefsCache.value);
    }
    const rows = this._stmts.getAllPrefs.all();
    const map = new Map();
    for (const row of rows) {
      map.set(row.thread_id, {
        pinned: Boolean(row.pinned),
        pinnedAt: row.pinned_at ?? null,
        hidden: Boolean(row.hidden),
        settled: Boolean(row.settled),
        settledAt: row.settled_at ?? null,
        customTitle: row.custom_title ?? null,
        updatedAt: row.updated_at,
      });
    }
    this._allPrefsCache = { rev, value: map };
    return new Map(map);
  }

  getThreadPref(threadId) {
    const row = this._stmts.getThreadPref.get(threadId);
    if (!row) return null;
    return {
      pinned: Boolean(row.pinned),
      pinnedAt: row.pinned_at ?? null,
      hidden: Boolean(row.hidden),
      settled: Boolean(row.settled),
      settledAt: row.settled_at ?? null,
      customTitle: row.custom_title ?? null,
      updatedAt: row.updated_at,
    };
  }

  setThreadPref(threadId, { pinned, hidden, settled, customTitle }) {
    const now = Date.now();
    const existing = this._stmts.getThreadPrefBasic.get(threadId);

    const nextHidden = hidden !== undefined ? (hidden ? 1 : 0) : (existing?.hidden ?? 0);
    const nextSettled = settled !== undefined ? (settled ? 1 : 0) : (existing?.settled ?? 0);
    const nextSettledAt =
      nextSettled === 0
        ? null
        : settled !== undefined
          ? now
          : (existing?.settled_at ?? now);
    const nextPinned =
      hidden === true || settled === true
        ? 0
        : pinned !== undefined
          ? (pinned ? 1 : 0)
          : (existing?.pinned ?? 0);
    const nextPinnedAt =
      nextPinned === 0
        ? null
        : pinned !== undefined
          ? now
          : (existing?.pinned_at ?? now);
    const nextTitle = customTitle !== undefined
      ? (customTitle && customTitle.trim() ? customTitle.trim() : null)
      : (existing?.custom_title ?? null);

    this._stmts.upsertThreadPref.run(threadId, nextPinned, nextPinnedAt, nextHidden, nextSettled, nextSettledAt, nextTitle, now);
    this._bumpRevision();

    return {
      threadId,
      pinned: Boolean(nextPinned),
      pinnedAt: nextPinnedAt,
      hidden: Boolean(nextHidden),
      settled: Boolean(nextSettled),
      settledAt: nextSettledAt,
      customTitle: nextTitle,
    };
  }

  makeDedupKey(threadId, mode, prompt) {
    return crypto
      .createHash('sha256')
      .update(`${threadId || ''}::${mode || ''}::${(prompt || '').trim()}`)
      .digest('hex')
      .slice(0, 24);
  }

  findRecentDuplicate(dedupKey, windowMs = 60_000) {
    const cutoff = Date.now() - windowMs;
    return this._stmts.findRecentDuplicate.get(dedupKey, cutoff) || null;
  }

  createOp({ threadId = null, opType, prompt, mode = null, meta = null, dedupKey = null }) {
    const id = `op_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const now = Date.now();
    const cleanPrompt = redactSensitiveText(prompt);
    const cleanMeta = meta ? JSON.stringify(sanitizeMetaValue(meta)) : null;
    this._stmts.insertOp.run(id, threadId, opType, cleanPrompt, mode, cleanMeta, dedupKey, now);
    this._bumpRevision();
    return this.getOp(id);
  }

  finishOp(id, { status, outputText = null, errorText = null, metaPatch = null }) {
    const now = Date.now();
    const cur = this._stmts.getOpTiming.get(id);
    if (!cur) return null;
    let nextMeta = cur.meta_json;
    if (metaPatch) {
      let parsed = {};
      try {
        parsed = cur.meta_json ? JSON.parse(cur.meta_json) : {};
      } catch {
        parsed = {};
      }
      nextMeta = JSON.stringify(sanitizeMetaValue({ ...parsed, ...metaPatch }));
    }
    const cleanOut = outputText == null ? null : redactSensitiveText(String(outputText));
    const cleanErr = errorText == null ? null : redactSensitiveText(String(errorText));
    const durationMs = Math.max(0, now - Number(cur.started_at || now));
    this._stmts.finishOp.run(status, cleanOut, cleanErr, nextMeta, now, durationMs, id);
    this._bumpRevision();

    if (now - this._lastPruneMs > 5 * 60_000) {
      try { this.pruneOldOps(); } catch { /* ignore background prune error */ }
    }
    return this.getOp(id);
  }

  getOp(id) {
    const row = this._stmts.getOp.get(id);
    return row ? this._formatOp(row) : null;
  }

  listOps({ threadId = null, limit = 30 } = {}) {
    if (!threadId) {
      const rev = this.getRevision();
      const cached = this._opsCache.get(limit);
      if (cached && cached.rev === rev) return cached.value;
      const rows = this._stmts.listOpsAll.all(limit).map((r) => this._formatOp(r));
      if (this._opsCache.size >= 8) this._opsCache.clear();
      this._opsCache.set(limit, { rev, value: rows });
      return rows;
    }
    return this._stmts.listOpsByThread.all(threadId, limit).map((r) => this._formatOp(r));
  }

  _formatOp(row) {
    let meta = null;
    if (row.meta_json) {
      try {
        meta = JSON.parse(row.meta_json);
      } catch {
        meta = null;
      }
    }
    return {
      id: row.id,
      threadId: row.thread_id,
      opType: row.op_type,
      prompt: row.prompt,
      mode: row.mode,
      status: row.status,
      outputText: row.output_text || '',
      errorText: row.error_text || '',
      meta,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      durationMs: row.duration_ms,
    };
  }

  _hydrateBindings(rows) {
    if (!rows.length) return [];
    const ids = rows.map(r => r.id);
    const placeholders = ids.map(() => '?').join(',');
    const msgRows = this.db.prepare(`
      SELECT * FROM collab_messages
      WHERE binding_id IN (${placeholders})
      ORDER BY created_at DESC
    `).all(...ids);

    const msgsByBinding = new Map();
    for (const m of msgRows) {
      const list = msgsByBinding.get(m.binding_id) || [];
      if (list.length < 10) {
        list.push({
          id: m.id,
          bindingId: m.binding_id,
          threadId: m.thread_id,
          direction: m.direction,
          author: m.author,
          content: m.content,
          createdAt: m.created_at,
        });
        msgsByBinding.set(m.binding_id, list);
      }
    }

    return rows.map((r) => ({
      id: r.id,
      changeKey: r.change_key,
      goalTitle: r.goal_title,
      threadId: r.thread_id,
      taskId: r.task_id,
      ownerRole: r.owner_role,
      status: r.status,
      repoPath: r.repo_path,
      branch: r.branch,
      notes: r.notes || '',
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      messages: msgsByBinding.get(r.id) || [],
    }));
  }

  getBinding(id) {
    const row = this._stmts.getBinding.get(id);
    return row ? this._hydrateBindings([row])[0] : null;
  }

  listBindings({ threadId = null, limit = 100 } = {}) {
    if (!threadId) {
      const rev = this.getRevision();
      const cached = this._bindingsCache.get(limit);
      if (cached && cached.rev === rev) return cached.value;
      const hydrated = this._hydrateBindings(this._stmts.listBindingsAll.all(limit));
      if (this._bindingsCache.size >= 8) this._bindingsCache.clear();
      this._bindingsCache.set(limit, { rev, value: hydrated });
      return hydrated;
    }
    return this._hydrateBindings(this._stmts.listBindingsByThread.all(threadId, limit));
  }

  upsertBinding({
    id = null,
    changeKey,
    goalTitle,
    threadId = null,
    taskId = null,
    ownerRole = 'codex',
    status = 'active',
    repoPath = null,
    branch = null,
    notes = '',
  }) {
    const now = Date.now();
    const existing = id
      ? this._stmts.getBinding.get(id)
      : this._stmts.findBindingByKey.get(changeKey, threadId || '');

    if (existing) {
      this._stmts.updateBinding.run(
        changeKey || existing.change_key,
        goalTitle || existing.goal_title,
        threadId !== undefined ? threadId : existing.thread_id,
        taskId !== undefined ? taskId : existing.task_id,
        ownerRole || existing.owner_role,
        status || existing.status,
        repoPath !== undefined ? repoPath : existing.repo_path,
        branch !== undefined ? branch : existing.branch,
        notes !== undefined ? notes : existing.notes,
        now,
        existing.id
      );
      this._bumpRevision();
      return this.getBinding(existing.id);
    }

    const newId = `bnd_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    this._stmts.insertBinding.run(
      newId,
      changeKey,
      goalTitle || changeKey,
      threadId,
      taskId,
      ownerRole,
      status,
      repoPath,
      branch,
      notes || '',
      now,
      now
    );
    this._bumpRevision();
    return this.getBinding(newId);
  }

  deleteBinding(id) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this._stmts.deleteBindingMessages.run(id);
      const res = this._stmts.deleteBinding.run(id);
      this.db.exec('COMMIT');
      if (res.changes > 0) this._bumpRevision();
      return { deleted: res.changes > 0, id };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  addCollabMessage({ bindingId = null, threadId = null, direction = 'note', author = 'antigravity', content }) {
    const id = `msg_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const now = Date.now();
    this._stmts.insertCollabMessage.run(id, bindingId, threadId, direction, author, content, now);
    if (bindingId) {
      this._stmts.touchBinding.run(now, bindingId);
    }
    this._bumpRevision();
    return { id, bindingId, threadId, direction, author, content, createdAt: now };
  }

  close() {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }
}
