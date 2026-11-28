import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { redactSensitiveText } from './console-db.mjs';
import { realPath, samePath, sameResolvedPath } from './path-utils.mjs';
import { CuError } from './cu-contract.mjs';

const MAX_REPAIR_ROUNDS = 2;
const REQUEST_LIFETIME_MS = 86_400_000;
const REPAIR_START_GRACE_MS = 15_000;
const CONFIRMATION_LIFETIME_MS = 120_000;
const TERMINAL_TASK_STATES = new Set(['completed', 'partial', 'blocked', 'failed', 'timed_out']);
const ACTIVE = new Set(['pending', 'claimed', 'running', 'waiting_user']);
const LEASED = new Set(['claimed', 'running']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const digest = data => createHash('sha256').update(data).digest('hex');

function checkedText(text) {
  return redactSensitiveText(text)
    .replace(/[\p{Cf}\x00-\x08\x0b\x0c\x0e-\x1f]/gu, '')
    .replace(/\b(password|passwd|passcode|pin|otp|credentials?|authorization|api[_ -]?key|[\w-]*token|(?:set-)?cookie|secret|card[_ -]?number|cvv)["']?\s*[:=]\s*[^\r\n]*/gi,
      '$1=[REDACTED]');
}

function localUrl(value) {
  let base;
  try { base = new URL(value); } catch { /* validated below */ }
  if (!base || !['http:', 'https:'].includes(base.protocol) || !LOOPBACK_HOSTS.has(base.hostname) ||
      base.username || base.password || base.search || base.hash || /[\x00-\x20\\]/.test(value)) {
    throw new CuError('unsafe_target', 'A browser check requires a local HTTP(S) URL without credentials or query parameters.');
  }
  return base;
}

function localPath(value, base) {
  if (!/^\/(?!\/)/.test(value) || /[\\?#\x00-\x20]|%(?:2f|5c|25|0[0-9a-f])/i.test(value)) {
    throw new CuError('unsafe_target', 'Navigation must use a same-origin local path.');
  }
  const url = new URL(value, base);
  if (url.origin !== base.origin || /(?:^|\/)\.{1,2}(?:\/|$)/.test(value)) {
    throw new CuError('unsafe_target', 'Navigation must use a same-origin local path.');
  }
  return url.pathname;
}

export function normalizeTarget(binding) {
  if (binding.type === 'desktop') return binding;
  const base = localUrl(binding.origin);
  if (base.pathname !== '/') throw new CuError('unsafe_target', 'Configure a browser origin without a path.');
  const paths = binding.paths.map(value => localPath(value, base));
  return { type: 'browser', origin: base.origin, paths: [...new Set(paths)].sort() };
}

function manualReason(step, binding) {
  const source = step.path || step.instruction;
  let decoded = source;
  try { decoded = decodeURIComponent(source); } catch { /* retain the original text */ }
  const words = decoded.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/[_./-]/g, ' ');
  if (/\b(?:login|log ?in|sign ?in|sign ?up|auth(?:enticate|entication)?|password|passcode|oauth|credentials?)\b/i.test(words)) return 'login';
  if (/\b(?:2fa|mfa|otp|two.factor|verification code)\b/i.test(words)) return 'two_factor';
  if (/\b(?:pay(?:ment)?|purchase|checkout|billing|transfer|card number|buy|subscribe)\b/i.test(words)) return 'payment';
  if (/\b(?:delete|erase|destroy|drop|remove|wipe|publish|post|deploy|release|send|submit|reset|revoke|grant)\b/i.test(words)) return 'irreversible';
  if (step.action === 'interact' || step.action === 'manual' ||
      (step.action === 'navigate' && !binding.paths.includes(step.path)) ||
      /\b(?:click|tap|press|type|enter|select|drag|upload|download|save|change|edit|confirm)\b/i.test(words)) return 'sensitive';
  return null;
}

function localPlan(args, binding) {
  const { targetType, baseUrl, appId, steps, assertions, headSha } = args;
  if (binding?.type !== targetType) throw new CuError('target_changed', 'The task is not authorized for this target type.');
  let base;
  if (targetType === 'browser') {
    base = localUrl(baseUrl);
    if (base.origin !== binding.origin || base.pathname !== '/' || appId !== undefined) {
      throw new CuError('unsafe_target', 'Use the browser origin authorized for this task.');
    }
  } else if (baseUrl !== undefined || appId !== binding.appId) {
    throw new CuError('unsafe_target', 'Use the desktop application authorized for this task.');
  }
  const normalizedSteps = steps.map(step => {
    if (step.action === 'navigate' && !base) throw new CuError('unsafe_target', 'Desktop checks cannot navigate to a URL.');
    const normalized = step.action === 'navigate' ? { ...step, path: localPath(step.path, base) } : step;
    const reason = manualReason(normalized, binding);
    if (reason) return { action: 'manual', reason, instruction: checkedText(normalized.path ?? normalized.instruction) };
    return normalized.action === 'observe' ? { ...normalized, instruction: checkedText(normalized.instruction) } : normalized;
  });
  return { targetType, baseUrl: base?.href ?? null, appId: appId ?? null, steps: normalizedSteps,
    assertions: assertions.map(checkedText), headSha };
}

function prepareEvidence(items, row, steps, lastStep, now) {
  return items.map(item => {
    const { kind, requestId, headSha, captureId, capturedAt, step } = item;
    if (requestId !== row.id || headSha !== row.head_sha || !row.capture_id || captureId !== row.capture_id ||
        capturedAt < row.capture_started_at || capturedAt > now || step > lastStep || steps[step - 1]?.action === 'manual') {
      throw new CuError('evidence_scope_invalid', 'Evidence must be captured during the current verification phase at an allowed step.');
    }
    let bytes = Buffer.from(item.text ?? '', 'utf8');
    if (kind === 'screenshot') {
      bytes = Buffer.from(item.pngBase64, 'base64');
      if (bytes.length < 57 || bytes.length > 2 * 1024 * 1024 || bytes.toString('base64') !== item.pngBase64 ||
          !bytes.subarray(0, 8).equals(PNG_SIGNATURE) || bytes.toString('ascii', 12, 16) !== 'IHDR' ||
          bytes.readUInt32BE(8) !== 13 || bytes.readUInt32BE(16) < 1 || bytes.readUInt32BE(20) < 1 ||
          !bytes.subarray(-12).equals(Buffer.from('0000000049454e44ae426082', 'hex'))) {
        throw new CuError('invalid_evidence', 'Screenshot evidence must be a PNG under 2 MiB.');
      }
    }
    // Store typed provenance and the fingerprint without retaining pixels or page/console text.
    return { kind, requestId, headSha, captureId, capturedAt, step, sha256: digest(bytes) };
  });
}

export class CuStore {
  constructor(dataDir, resolveTask, now = Date.now) {
    this.dataDir = realPath(dataDir);
    this.resolveTask = resolveTask;
    this.now = now;
    this.owner = randomUUID();
    this.confirmations = new Map();
    this.db = new DatabaseSync(path.join(this.dataDir, 'console.sqlite'));
    this.db.exec(`
      PRAGMA busy_timeout = 3000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS cu_requests (
        id TEXT PRIMARY KEY,
        thread_id TEXT,
        task_id TEXT NOT NULL,
        change_key TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        worktree_path TEXT NOT NULL,
        git_dir TEXT NOT NULL,
        target_type TEXT NOT NULL CHECK (target_type IN ('browser', 'desktop')),
        base_url TEXT,
        steps_json TEXT NOT NULL,
        assertions_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN (
          'pending','claimed','running','waiting_user','passed','failed','expired','cancelled'
        )),
        lease_owner TEXT,
        lease_token TEXT,
        lease_expires_at INTEGER,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        idempotency_key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        submission_hash TEXT,
        waiting_reason TEXT,
        waiting_step INTEGER,
        manual_steps_json TEXT NOT NULL DEFAULT '[]',
        result_json TEXT,
        repair_round INTEGER,
        repair_status TEXT,
        repair_until INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (task_id, change_key, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS idx_cu_requests_status ON cu_requests(status, created_at);
      CREATE INDEX IF NOT EXISTS idx_cu_requests_task ON cu_requests(task_id, created_at);
      CREATE TABLE IF NOT EXISTS cu_evidence (
        id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL REFERENCES cu_requests(id),
        head_sha TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('screenshot','ax_tree','dom','console_log')),
        file_path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        summary TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cu_evidence_request ON cu_evidence(request_id);
    `);
    this.transaction(() => {
      const columns = new Set(this.db.prepare('PRAGMA table_info(cu_requests)').all().map(column => column.name));
      for (const [column, type] of Object.entries({
        target_binding: 'TEXT', capture_id: 'TEXT', capture_started_at: 'INTEGER', repair_run_id: 'TEXT',
      })) {
        if (!columns.has(column)) this.db.exec('ALTER TABLE cu_requests ADD COLUMN ' + column + ' ' + type);
      }
    });
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  row(id) {
    return this.db.prepare('SELECT * FROM cu_requests WHERE id = ?').get(id);
  }

  workerRow(scope, requestId) {
    const row = this.row(requestId);
    if (!row || row.task_id !== scope.taskId || row.change_key !== scope.changeKey) {
      throw new CuError('request_not_found', 'Verification request not found for this task.');
    }
    return row;
  }

  snapshot(row, host = false) {
    const evidence = this.db.prepare(`
      SELECT id, kind, summary, sha256, file_path AS filePath FROM cu_evidence
      WHERE request_id = ? ORDER BY rowid
    `).all(row.id);
    return {
      requestId: row.id, taskId: row.task_id, threadId: row.thread_id, changeKey: row.change_key,
      headSha: row.head_sha, status: row.status, attemptCount: row.attempt_count,
      leaseExpiresAt: row.lease_expires_at,
      waitingReason: row.waiting_reason, waitingStep: row.waiting_step,
      result: JSON.parse(row.result_json),
      repair: row.repair_status ? { status: row.repair_status, round: row.repair_round } : null,
      evidence: host ? evidence : evidence.map(({ id, kind, summary, sha256 }) => ({ id, kind, summary, sha256 })),
      ...(host ? {
        worktreePath: row.worktree_path, targetType: row.target_type, baseUrl: row.base_url,
        target: JSON.parse(row.target_binding),
        steps: row.status === 'waiting_user' ? [] : JSON.parse(row.steps_json).map(step =>
          step.action === 'manual' ? { action: 'manual', reason: step.reason } : step),
        assertions: row.status === 'waiting_user' ? [] : JSON.parse(row.assertions_json),
        completedManualSteps: JSON.parse(row.manual_steps_json),
        leaseToken: row.lease_owner === this.owner ? row.lease_token : null,
        captureId: row.lease_owner === this.owner ? row.capture_id : null,
        captureStartedAt: row.lease_owner === this.owner ? row.capture_started_at : null,
      } : {}),
    };
  }

  liveTask(row) {
    const task = this.resolveTask(row.task_id);
    if (!task.target || JSON.stringify(task.target) !== row.target_binding) {
      throw new CuError('target_changed', 'The authorized verification target changed.');
    }
    if (task.headSha !== row.head_sha) throw new CuError('head_changed', 'The worktree HEAD changed.');
    if (!samePath(task.cwd, row.worktree_path) || !samePath(task.gitDir, row.git_dir) ||
        (row.thread_id && task.threadId !== row.thread_id)) {
      throw new CuError('task_changed', 'The task worktree or Codex session changed.');
    }
    return task;
  }

  expire(row, code) {
    this.db.prepare(`
      UPDATE cu_requests SET status = 'expired', lease_owner = NULL, lease_token = NULL,
        lease_expires_at = NULL, waiting_reason = NULL, waiting_step = NULL, capture_id = NULL, capture_started_at = NULL,
        result_json = ?, updated_at = ? WHERE id = ?
    `).run(JSON.stringify({ code }), this.now(), row.id);
    return this.row(row.id);
  }

  refresh(row) {
    if (!ACTIVE.has(row.status)) return { row };
    const now = this.now();
    if (LEASED.has(row.status) && row.lease_expires_at <= now) return { row: this.expire(row, 'lease_expired') };
    if (row.created_at + REQUEST_LIFETIME_MS <= now) {
      return { row: this.expire(row, 'request_expired') };
    }
    let task;
    try {
      task = this.liveTask(row);
    } catch (error) {
      if (!(error instanceof CuError)) throw error;
      return { row: this.expire(row, error.code) };
    }
    if (!row.thread_id && task.threadId) {
      this.db.prepare('UPDATE cu_requests SET thread_id = ? WHERE id = ?').run(task.threadId, row.id);
      row = this.row(row.id);
    }
    return { row, task };
  }

  request(scope, args) {
    return this.transaction(() => {
      const task = this.resolveTask(scope.taskId);
      const plan = localPlan(args, task.target);
      const hash = digest(JSON.stringify(plan));
      const existing = this.db.prepare(`
        SELECT * FROM cu_requests WHERE task_id = ? AND change_key = ? AND idempotency_key = ?
      `).get(scope.taskId, scope.changeKey, args.idempotencyKey);
      if (existing) {
        if (existing.request_hash !== hash) {
          throw new CuError('idempotency_conflict', 'This idempotency key is bound to a different verification plan.');
        }
        return this.snapshot(this.refresh(existing).row);
      }
      if (task.headSha !== plan.headSha) throw new CuError('head_changed', 'The requested HEAD is not the managed worktree HEAD.');
      const active = this.db.prepare(`
        SELECT * FROM cu_requests WHERE task_id = ? AND status IN ('pending','claimed','running','waiting_user')
      `).all(scope.taskId);
      if (active.some(row => ACTIVE.has(this.refresh(row).row.status))) {
        throw new CuError('verification_pending', 'This task already has an active verification request.');
      }
      const finished = this.db.prepare(`
        SELECT id FROM cu_requests WHERE task_id = ? AND head_sha = ? AND status IN ('passed','failed')
      `).get(scope.taskId, task.headSha);
      if (finished) throw new CuError('head_already_verified', 'This task already has a result for the requested HEAD.');
      const id = randomUUID();
      const now = this.now();
      this.db.prepare(`
        INSERT INTO cu_requests (id, thread_id, task_id, change_key, head_sha, worktree_path, git_dir,
          target_type, base_url, target_binding, steps_json, assertions_json, status, idempotency_key, request_hash, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)
      `).run(id, task.threadId, scope.taskId, scope.changeKey, task.headSha, task.cwd, task.gitDir,
        plan.targetType, plan.baseUrl, JSON.stringify(task.target), JSON.stringify(plan.steps), JSON.stringify(plan.assertions),
        args.idempotencyKey, hash, now, now);
      return this.snapshot(this.row(id));
    });
  }

  getStatus(scope, args) {
    return this.transaction(() => this.snapshot(this.refresh(this.workerRow(scope, args.requestId)).row));
  }

  cancel(scope, args) {
    return this.transaction(() => {
      const { row } = this.refresh(this.workerRow(scope, args.requestId));
      if (ACTIVE.has(row.status)) {
        this.db.prepare(`
          UPDATE cu_requests SET status = 'cancelled', lease_owner = NULL, lease_token = NULL,
            lease_expires_at = NULL, waiting_reason = NULL, waiting_step = NULL, capture_id = NULL,
            capture_started_at = NULL, updated_at = ?
          WHERE id = ?
        `).run(this.now(), row.id);
      }
      return this.snapshot(this.row(row.id));
    });
  }

  takeLease(row, seconds, status) {
    const now = this.now();
    this.db.prepare(`
      UPDATE cu_requests SET status = ?, lease_owner = ?, lease_token = ?, lease_expires_at = ?,
        waiting_reason = NULL, waiting_step = NULL, capture_id = ?, capture_started_at = ?,
        attempt_count = attempt_count + 1, updated_at = ?
      WHERE id = ?
    `).run(status, this.owner, randomUUID(), now + seconds * 1000, status === 'running' ? randomUUID() : null,
      status === 'running' ? now : null, now, row.id);
    return this.snapshot(this.row(row.id), true);
  }

  assertLease(row, args, statuses) {
    if (row.lease_owner !== this.owner || row.lease_token !== args.leaseToken || !statuses.has(row.status)) {
      throw new CuError('lease_invalid', 'This operation requires a current host lease in the appropriate state.');
    }
  }

  pause(row, step, reason, hash = null) {
    this.confirmations.delete(row.id);
    this.db.prepare(`
      UPDATE cu_requests SET status = 'waiting_user', waiting_reason = ?, waiting_step = ?, submission_hash = ?,
        lease_owner = ?, lease_token = NULL, lease_expires_at = NULL, capture_id = NULL,
        capture_started_at = NULL, updated_at = ? WHERE id = ?
    `).run(reason, step, hash, this.owner, this.now(), row.id);
    return this.snapshot(this.row(row.id), true);
  }

  nextManualStep(row) {
    const completed = JSON.parse(row.manual_steps_json);
    const steps = JSON.parse(row.steps_json);
    const index = steps.findIndex((step, index) => step.action === 'manual' && !completed.includes(index + 1));
    return index < 0 ? null : this.pause(row, index + 1, steps[index].reason ?? 'sensitive');
  }

  handoff(args, confirm = false) {
    return this.withHostRow(args, row => {
      if (row.status !== 'waiting_user' || row.waiting_step !== args.step) {
        throw new CuError('state_invalid', 'This request is not waiting for the specified step.');
      }
      if (!confirm) return {
        requestId: row.id, headSha: row.head_sha, step: row.waiting_step, reason: row.waiting_reason,
        target: JSON.parse(row.target_binding), action: JSON.parse(row.steps_json)[row.waiting_step - 1],
      };
      const receipt = randomBytes(32).toString('base64url');
      this.confirmations.set(row.id, {
        headSha: row.head_sha, step: row.waiting_step, hash: digest(receipt), expiresAt: this.now() + CONFIRMATION_LIFETIME_MS,
      });
      return { confirmationReceipt: receipt };
    });
  }

  recoverLeases() {
    this.db.prepare(`
      UPDATE cu_requests SET status = 'pending', lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL,
        capture_id = NULL, capture_started_at = NULL, updated_at = ? WHERE status IN ('claimed', 'running')
    `).run(this.now());
  }

  withHostRow(args, fn) {
    const output = this.transaction(() => {
      const prior = this.row(args.requestId);
      if (!prior) throw new CuError('request_not_found', 'Verification request not found.');
      if (prior.head_sha !== args.headSha) throw new CuError('head_changed', 'Supply the HEAD bound to this verification request.');
      const { row } = this.refresh(prior);
      if (ACTIVE.has(prior.status) && row.status === 'expired') {
        const { code } = JSON.parse(row.result_json);
        return new CuError(code, 'The verification request has expired.');
      }
      return fn(row);
    });
    if (output instanceof CuError) throw output;
    return output;
  }

  claim(args) {
    if (args.action === 'claim') {
      return this.transaction(() => {
        const rows = this.db.prepare(`
          SELECT * FROM cu_requests WHERE status = 'pending' OR
            (status = 'waiting_user' AND (lease_owner IS NULL OR lease_owner <> ?)) ORDER BY created_at, rowid
        `).all(this.owner);
        for (const pending of rows) {
          const { row, task } = this.refresh(pending);
          if (row.status === 'waiting_user') {
            this.db.prepare('UPDATE cu_requests SET lease_owner = ? WHERE id = ?').run(this.owner, row.id);
            return { request: this.snapshot(this.row(row.id), true) };
          }
          // The first dispatch persists its session ID after the worker exits.
          if (row.status !== 'pending' || !row.thread_id || !TERMINAL_TASK_STATES.has(task.status)) continue;
          return { request: this.nextManualStep(row) ?? this.takeLease(row, args.leaseSeconds, 'claimed') };
        }
        return { request: null };
      });
    }
    return this.withHostRow(args, row => {
      if (args.action === 'resume_waiting') {
        if (row.status !== 'waiting_user') throw new CuError('state_invalid', 'The request is not waiting for the user.');
        const receipt = this.confirmations.get(row.id);
        if (!receipt || receipt.headSha !== row.head_sha || receipt.step !== row.waiting_step ||
            receipt.expiresAt <= this.now() || receipt.hash !== digest(args.confirmationReceipt)) {
          throw new CuError('confirmation_invalid', 'A current operator receipt is required for this step.');
        }
        const done = [...new Set([...JSON.parse(row.manual_steps_json), row.waiting_step])];
        this.db.prepare('UPDATE cu_requests SET manual_steps_json = ? WHERE id = ?').run(JSON.stringify(done), row.id);
        this.confirmations.delete(row.id);
        const confirmed = this.row(row.id);
        return { request: this.nextManualStep(confirmed) ?? this.takeLease(confirmed, args.leaseSeconds, 'running') };
      }
      this.assertLease(row, args, args.action === 'start' ? new Set(['claimed']) : LEASED);
      const manual = this.nextManualStep(row);
      if (manual) return { request: manual };
      const now = this.now();
      const starting = args.action === 'start';
      this.db.prepare(`
        UPDATE cu_requests SET status = ?, lease_expires_at = ?, updated_at = ?, capture_id = ?, capture_started_at = ? WHERE id = ?
      `).run(starting ? 'running' : row.status, now + args.leaseSeconds * 1000, now,
        starting ? randomUUID() : row.capture_id, starting ? now : row.capture_started_at, row.id);
      return { request: this.snapshot(this.row(row.id), true) };
    });
  }

  saveEvidence(row, items, createdFiles) {
    if (!items.length) return;
    const directory = path.join(this.dataDir, 'cu-evidence', row.id);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!sameResolvedPath(directory, realPath(directory))) {
      throw new CuError('invalid_evidence_dir', 'The evidence directory must be within the private console state.');
    }
    const insert = this.db.prepare(`
      INSERT INTO cu_evidence (id, request_id, head_sha, kind, file_path, sha256, summary, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const item of items) {
      const id = randomUUID();
      const file = path.join(directory, id + '.json');
      const descriptor = fs.openSync(file, 'wx', 0o600);
      createdFiles.push(file);
      try { fs.writeFileSync(descriptor, JSON.stringify(item) + '\n'); } finally { fs.closeSync(descriptor); }
      insert.run(id, row.id, row.head_sha, item.kind, file, item.sha256, 'Captured at step ' + item.step, this.now());
    }
  }

  submit(args) {
    const createdFiles = [];
    try {
      return this.withHostRow(args, row => {
        const hash = digest(JSON.stringify(args));
        if (row.submission_hash === hash && row.status === args.outcome) return this.snapshot(row, true);
        this.assertLease(row, args, new Set(['running']));
        const steps = JSON.parse(row.steps_json);
        if (args.outcome === 'waiting_user') {
          if (!steps[args.step - 1]) throw new CuError('invalid_step', 'Supply a valid step for user handoff.');
          return this.pause(row, args.step, args.reason, hash);
        }
        if (args.outcome === 'passed' && args.assertionResults.length !== JSON.parse(row.assertions_json).length) {
          throw new CuError('missing_assertions', 'Report a passing result for each assertion.');
        }
        if (args.outcome === 'failed' && !steps[args.failedStep - 1]) {
          throw new CuError('invalid_step', 'Supply a valid failed step.');
        }
        const completed = JSON.parse(row.manual_steps_json);
        const checkedSteps = steps.slice(0, args.outcome === 'failed' ? args.failedStep : steps.length);
        if (checkedSteps.some((step, index) => step.action === 'manual' && !completed.includes(index + 1))) {
          throw new CuError('user_handoff_required', 'Use the waiting state before completing a sensitive step.');
        }
        if (!args.evidence.length) {
          throw new CuError('evidence_required', 'A verification result requires at least one captured observation.');
        }
        const lastStep = args.outcome === 'failed' ? args.failedStep : steps.length;
        this.saveEvidence(row, prepareEvidence(args.evidence, row, steps, lastStep, this.now()), createdFiles);
        const failed = args.outcome === 'failed';
        const result = failed ? { failedStep: args.failedStep, summary: checkedText(args.summary) }
          : { assertionResults: args.assertionResults };
        const { count } = this.db.prepare('SELECT COUNT(*) AS count FROM cu_requests WHERE task_id = ? AND repair_round IS NOT NULL')
          .get(row.task_id);
        const canRepair = failed && count < MAX_REPAIR_ROUNDS && this.liveTask(row).sandbox === 'workspace-write';
        const repairStatus = canRepair ? 'queued' : failed ? (count >= MAX_REPAIR_ROUNDS ? 'limit_reached' : 'not_authorized') : null;
        this.db.prepare(`
          UPDATE cu_requests SET status = ?, result_json = ?, submission_hash = ?, lease_owner = NULL,
            lease_token = NULL, lease_expires_at = NULL, capture_id = NULL, capture_started_at = NULL,
            repair_round = ?, repair_status = ?, updated_at = ?
          WHERE id = ?
        `).run(args.outcome, JSON.stringify(result), hash, canRepair ? count + 1 : null, repairStatus, this.now(), row.id);
        return this.snapshot(this.row(row.id), true);
      });
    } catch (error) {
      for (const file of createdFiles) fs.rmSync(file, { force: true });
      throw error;
    }
  }

  reserveRepair() {
    return this.transaction(() => {
      const queued = this.db.prepare(`
        SELECT * FROM cu_requests AS request WHERE repair_status = 'queued' AND NOT EXISTS (
          SELECT 1 FROM cu_requests AS other WHERE other.task_id = request.task_id AND other.repair_status = 'dispatching'
        ) ORDER BY created_at, rowid
      `).all();
      for (const row of queued) {
        let task;
        try { task = this.liveTask(row); } catch (error) {
          if (!(error instanceof CuError)) throw error;
          this.finishRepair(row.id, 'worktree_changed');
          continue;
        }
        if (task.status === 'running') continue;
        if (!TERMINAL_TASK_STATES.has(task.status) || task.sandbox !== 'workspace-write' || !task.threadId) {
          this.finishRepair(row.id, 'not_authorized');
          continue;
        }
        this.db.prepare(`
          UPDATE cu_requests SET repair_status = 'dispatching', repair_until = ?, repair_run_id = ? WHERE id = ?
        `).run(this.now() + REPAIR_START_GRACE_MS, row.id.replaceAll('-', ''), row.id);
        const snapshot = this.snapshot(row);
        const report = {
          requestId: row.id, headSha: row.head_sha, round: row.repair_round, ...snapshot.result,
          observations: snapshot.evidence,
        };
        return { requestId: row.id, runId: row.id.replaceAll('-', ''), taskId: row.task_id, changeKey: row.change_key, task, report };
      }
      return null;
    });
  }

  interruptedRepairs() {
    return this.db.prepare("SELECT id, task_id, thread_id, worktree_path, head_sha, repair_run_id, repair_until FROM cu_requests WHERE repair_status = 'dispatching'")
      .all();
  }

  finishRepair(id, status) {
    this.db.prepare("UPDATE cu_requests SET repair_status = ?, repair_until = NULL WHERE id = ? AND repair_status IN ('queued','dispatching')")
      .run(status, id);
  }

  close() {
    this.db.close();
  }
}
