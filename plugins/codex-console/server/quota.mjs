import { localeMessage } from '../shared/server-messages.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_CLIENT_VERSION = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8')
).version;

const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const CACHE_TTL_MS = 60_000;
const ROLLOUT_CACHE_TTL_MS = 15_000;
const rolloutCache = new Map();

function formatWindowMeta(windowMins, locale = 'en') {
  const mins = Number(windowMins || 0);
  if (!mins) return { key: 'unknown', label: localeMessage(locale, "Quota window"), shortLabel: localeMessage(locale, "Quota") };
  if (mins <= 360) {
    const hrs = Math.round(mins / 60) || 5;
    return { key: '5h', label: localeMessage(locale, "{0}-hour quota", hrs), shortLabel: `${hrs}h` };
  }
  if (mins >= 1440) {
    const days = Math.round(mins / 1440);
    return { key: 'weekly', label: days === 7 ? localeMessage(locale, "Weekly quota (7 days)") : localeMessage(locale, "{0}-day quota", days), shortLabel: `${days}d` };
  }
  const hrs = Math.round(mins / 60);
  return { key: `${hrs}h`, label: localeMessage(locale, "{0}-hour quota", hrs), shortLabel: `${hrs}h` };
}

export function localizeQuota(quota, locale) {
  if (!quota?.windows?.length || locale !== 'zh-CN') return quota;
  const windows = quota.windows.map(window => ({ ...window, ...formatWindowMeta(window.windowMinutes, locale) }));
  return { ...quota, windows, bottleneck: windows[quota.windows.indexOf(quota.bottleneck)] ??
    windows.find(window => window.key === quota.bottleneck?.key) };
}

function normalizeWindow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const usedRaw = raw.usedPercent ?? raw.used_percent;
  if (typeof usedRaw !== 'number' || Number.isNaN(usedRaw)) return null;
  const windowMins = raw.windowDurationMins ?? raw.window_minutes ?? 0;
  const resetsAtSec = raw.resetsAt ?? raw.resets_at ?? null;
  const usedPercent = Math.max(0, Math.min(100, Math.round(usedRaw * 10) / 10));
  const remainingPercent = Math.max(0, Math.min(100, Math.round((100 - usedPercent) * 10) / 10));
  const meta = formatWindowMeta(windowMins);
  return {
    key: meta.key,
    label: meta.label,
    shortLabel: meta.shortLabel,
    windowMinutes: Number(windowMins || 0),
    usedPercent,
    remainingPercent,
    resetsAtMs: resetsAtSec ? Number(resetsAtSec) * 1000 : null,
  };
}

function normalizeRateLimitsPayload(rl, extra = {}) {
  if (!rl || typeof rl !== 'object') return null;
  const windows = [];
  const p = normalizeWindow(rl.primary);
  const s = normalizeWindow(rl.secondary);
  if (p) windows.push(p);
  if (s) windows.push(s);
  if (!windows.length) return null;

  windows.sort((a, b) => (a.windowMinutes || 999999) - (b.windowMinutes || 999999));

  const bottleneck = windows.reduce(
    (min, cur) => (cur.remainingPercent < min.remainingPercent ? cur : min),
    windows[0]
  );

  const credits = rl.credits
    ? {
        hasCredits: Boolean(rl.credits.hasCredits ?? rl.credits.has_credits),
        unlimited: Boolean(rl.credits.unlimited),
        balance: String(rl.credits.balance ?? '0'),
      }
    : null;

  return {
    available: true,
    source: extra.source || 'rollout',
    planType: rl.planType ?? rl.plan_type ?? null,
    limitId: rl.limitId ?? rl.limit_id ?? 'codex',
    bottleneck,
    windows,
    credits,
    resetCreditsAvailable: Number(extra.resetCreditsAvailable || 0),
    spendControlReached: Boolean(rl.spendControlReached ?? rl.spend_control_reached),
    updatedAtMs: extra.updatedAtMs || Date.now(),
  };
}

function isDateDirName(name, depth) {
  if (depth === 0) return /^\d{4}$/.test(name);
  if (depth === 1 || depth === 2) return /^\d{2}$/.test(name);
  return false;
}

function statMtime(p) {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return -1;
  }
}

function collectRecentRollouts(dir, limit = 10) {
  if (!fs.existsSync(dir)) return { files: [], watchedDirs: [[dir, -1]] };
  const files = [];
  const watchedDirs = [];
  const seenDirs = new Set();
  const trackDir = (d) => {
    if (seenDirs.has(d)) return;
    seenDirs.add(d);
    watchedDirs.push([d, statMtime(d)]);
  };

  const walk = (d, depth = 0) => {
    if (depth > 4) return;
    trackDir(d);
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    const subdirs = [];
    const jsonls = [];
    for (const e of entries) {
      if (e.isDirectory()) subdirs.push(e);
      else if (e.isFile() && e.name.endsWith('.jsonl')) jsonls.push(e);
    }
    for (const e of jsonls) {
      const full = path.join(d, e.name);
      try {
        const st = fs.statSync(full);
        files.push({ path: full, mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        // ignore
      }
    }
    // Descend newest date directories first so large session histories stop early
    subdirs.sort((a, b) => b.name.localeCompare(a.name));
    const allDateDirs = subdirs.length > 0 && subdirs.every(e => isDateDirName(e.name, depth));
    for (const e of subdirs) {
      walk(path.join(d, e.name), depth + 1);
      if (allDateDirs && files.length >= limit) break;
    }
  };
  walk(dir, 0);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { files: files.slice(0, limit), watchedDirs };
}

function readTailLines(filePath, maxBytes = 128 * 1024) {
  let fd = null;
  try {
    const stat = fs.statSync(filePath);
    const start = Math.max(0, stat.size - maxBytes);
    const length = stat.size - start;
    if (length <= 0) return [];
    const buf = Buffer.alloc(length);
    fd = fs.openSync(filePath, 'r');
    fs.readSync(fd, buf, 0, length, start);
    return buf.toString('utf8').split('\n');
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function clearRolloutQuotaCache() {
  rolloutCache.clear();
}

function watchedDirsUnchanged(watchedDirs) {
  if (!Array.isArray(watchedDirs) || !watchedDirs.length) return false;
  for (const [dirPath, prevMtime] of watchedDirs) {
    if (statMtime(dirPath) !== prevMtime) return false;
  }
  return true;
}

export function readQuotaFromRollouts(codexHome = CODEX_HOME, { bypassCache = false } = {}) {
  const sessionsDir = path.join(codexHome, 'sessions');
  const now = Date.now();

  const cached = rolloutCache.get(sessionsDir);
  if (!bypassCache && cached && now - cached.cachedAtMs < ROLLOUT_CACHE_TTL_MS && watchedDirsUnchanged(cached.watchedDirs)) {
    // Verify the source rollout file itself has not changed
    if (!cached.sourceFile) return cached.value;
    try {
      const st = fs.statSync(cached.sourceFile);
      if (st.mtimeMs === cached.sourceMtimeMs && st.size === cached.sourceSize) {
        return cached.value;
      }
    } catch {
      // source file removed; rescan
    }
  }

  const { files: rollouts, watchedDirs } = collectRecentRollouts(sessionsDir, 10);
  for (const file of rollouts) {
    const lines = readTailLines(file.path);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line || !line.includes('"rate_limits"')) continue;
      try {
        const obj = JSON.parse(line);
        const rl = obj?.payload?.rate_limits;
        if (!rl) continue;
        const tsMs = obj.timestamp ? Date.parse(obj.timestamp) : file.mtimeMs;
        const normalized = normalizeRateLimitsPayload(rl, {
          source: 'rollout',
          updatedAtMs: Number.isNaN(tsMs) ? file.mtimeMs : tsMs,
        });
        if (normalized) {
          rolloutCache.set(sessionsDir, {
            cachedAtMs: now,
            watchedDirs,
            sourceFile: file.path,
            sourceMtimeMs: file.mtimeMs,
            sourceSize: file.size ?? 0,
            value: normalized,
          });
          return normalized;
        }
      } catch {
        // ignore malformed line
      }
    }
  }
  const empty = {
    available: false,
    source: 'none',
    planType: null,
    bottleneck: null,
    windows: [],
    credits: null,
    resetCreditsAvailable: 0,
    updatedAtMs: now,
  };
  rolloutCache.set(sessionsDir, {
    cachedAtMs: now,
    watchedDirs,
    sourceFile: null,
    sourceMtimeMs: 0,
    sourceSize: 0,
    value: empty,
  });
  return empty;
}

export function fetchQuotaFromAppServer(codexBin, env, timeoutMs = 5500, clientVersion = DEFAULT_CLIENT_VERSION) {
  return new Promise((resolve) => {
    if (!codexBin) return resolve(null);
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      resolve(val);
    };

    let child;
    try {
      const isWinBatch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(codexBin);
      if (isWinBatch) return resolve(null);
      const nodeEntry = /\.mjs$/i.test(codexBin);
      const spawnBin = nodeEntry ? process.execPath : codexBin;
      const spawnArgs = [...(nodeEntry ? [codexBin] : []), 'app-server', '--stdio'];
      child = spawn(spawnBin, spawnArgs, {
        env,
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch {
      return resolve(null);
    }

    const timer = setTimeout(() => finish(null), timeoutMs);
    let buf = '';
    let pendingId = 1;

    child.on('error', () => finish(null));
    child.on('close', () => finish(null));
    child.stdin.on('error', () => finish(null));
    child.stdout.setEncoding('utf8');

    child.stdout.on('data', (chunk) => {
      if (settled) return;
      buf += chunk;
      if (buf.length > 1024 * 1024) return finish(null);
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== pendingId) continue;
          if (msg.error) return finish(null);
          if (msg.id === 1 && msg.result) {
            pendingId = 2;
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }) + '\n');
            child.stdin.write(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                method: 'account/rateLimits/read',
                params: {},
              }) + '\n'
            );
          } else if (msg.id === 2) {
            const rl = msg.result?.rateLimits || msg.result?.rateLimitsByLimitId?.codex;
            const resetCreditsAvailable = msg.result?.rateLimitResetCredits?.availableCount || 0;
            const normalized = normalizeRateLimitsPayload(rl, {
              source: 'live',
              resetCreditsAvailable,
              updatedAtMs: Date.now(),
            });
            finish(normalized);
            return;
          }
        } catch {
          // ignore non-JSON line
        }
      }
    });

    try {
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            clientInfo: { name: 'codex-console', version: clientVersion },
            capabilities: {},
          },
        }) + '\n'
      );
    } catch {
      finish(null);
    }
  });
}

export class QuotaTracker {
  constructor({ codexBin, env, codexHome = CODEX_HOME, clientVersion = DEFAULT_CLIENT_VERSION, appBridge = null } = {}) {
    this.codexBin = codexBin;
    this.env = env;
    this.codexHome = codexHome;
    this.clientVersion = clientVersion;
    this.appBridge = appBridge;
    this.cachedLive = null;
    this.lastLiveAttemptMs = 0;
    this.inFlight = null;
  }

  getFastQuota() {
    const now = Date.now();
    if (this.cachedLive && now - this.cachedLive.updatedAtMs < CACHE_TTL_MS) {
      return this.cachedLive;
    }
    const rolloutQuota = this.cachedLive || readQuotaFromRollouts(this.codexHome);
    if (now - this.lastLiveAttemptMs > CACHE_TTL_MS && !this.inFlight) {
      if (rolloutQuota?.available) {
        this.lastLiveAttemptMs = now;
        const timer = setTimeout(() => { this._triggerBackgroundRefresh(); }, 1500);
        timer.unref?.();
      } else {
        this._triggerBackgroundRefresh();
      }
    }
    return rolloutQuota;
  }

  async _fetchLiveRateLimits() {
    if (this.appBridge?.isConnected?.()) {
      const result = await this.appBridge.queryRateLimits(5500);
      if (result && typeof result === 'object') {
        const rl = result.rateLimits || result.rateLimitsByLimitId?.codex;
        const resetCreditsAvailable = result.rateLimitResetCredits?.availableCount || 0;
        const normalized = normalizeRateLimitsPayload(rl, {
          source: 'live',
          resetCreditsAvailable,
          updatedAtMs: Date.now(),
        });
        if (normalized?.available) return normalized;
      }
    }
    return fetchQuotaFromAppServer(this.codexBin, this.env, 5500, this.clientVersion);
  }

  async refreshLive() {
    if (this.inFlight) return this.inFlight;
    this.lastLiveAttemptMs = Date.now();
    this.inFlight = this._fetchLiveRateLimits()
      .then((res) => {
        if (res && res.available) {
          this.cachedLive = res;
          return res;
        }
        return this.cachedLive || readQuotaFromRollouts(this.codexHome, { bypassCache: true });
      })
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }

  _triggerBackgroundRefresh() {
    this.refreshLive().catch(() => {});
  }
}
