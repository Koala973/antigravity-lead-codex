import { consoleError } from '../shared/server-messages.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const IS_WIN = process.platform === 'win32';
const catalogCache = new Map();
const binCache = new Map();
const BIN_CACHE_TTL_MS = 10_000;
let envSnapshotCache = null;

function expandPath(value) {
  if (!value) return value;
  if (value === '~') return os.homedir();
  return value.startsWith('~/') || value.startsWith('~\\')
    ? path.join(os.homedir(), value.slice(2))
    : value;
}

function hasControlChars(value) {
  return /[\x00\r\n]/.test(value);
}

function isFile(file, executable = false) {
  if (!file || hasControlChars(file)) return false;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return false;
    if (executable && !IS_WIN) fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function candidateNames(name) {
  if (!IS_WIN) return [name];
  if (path.extname(name)) return [name];
  const rawExts = (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM')
    .split(';')
    .map(e => e.trim().toLowerCase())
    .filter(Boolean);
  const ordered = ['.exe', '.cmd', '.bat', ...rawExts.filter(e => !['.exe', '.cmd', '.bat'].includes(e))];
  return [...ordered.map(ext => name + ext), name];
}

function extraBinDirs() {
  if (IS_WIN) {
    const dirs = [];
    if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'npm'));
    if (process.env.LOCALAPPDATA) {
      dirs.push(path.join(process.env.LOCALAPPDATA, 'Volta', 'bin'));
      dirs.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'nodejs'));
    }
    if (process.env.ProgramFiles) {
      dirs.push(path.join(process.env.ProgramFiles, 'nodejs'));
      dirs.push(path.join(process.env.ProgramFiles, 'Git', 'cmd'));
    }
    return dirs;
  }
  const base = ['~/.local/bin', '~/.npm-global/bin', '~/.volta/bin', '/opt/homebrew/bin', '/usr/local/bin'];
  const dirs = [path.dirname(process.execPath)];
  for (const raw of base) {
    const expanded = expandPath(raw);
    dirs.push(expanded);
    try {
      const nodeSibling = path.join(expanded, 'node');
      if (fs.existsSync(nodeSibling)) {
        dirs.push(path.dirname(fs.realpathSync(nodeSibling)));
      }
    } catch { /* ignore */ }
  }
  return [...new Set(dirs)];
}

export function validateBinaryOverride(override, envName) {
  if (!override) return null;
  const trimmed = String(override).trim();
  if (!trimmed || hasControlChars(trimmed)) {
    throw consoleError('invalid_binary_override', 'Invalid {0} override: contains control characters', envName);
  }
  const expanded = expandPath(trimmed);
  const direct = candidateNames(expanded).find(f => isFile(f, true));
  if (direct) return fs.realpathSync(direct);
  if (!expanded.includes(path.sep) && !expanded.includes('/')) {
    const fromPath = findExecutable(expanded);
    if (fromPath) return fs.realpathSync(fromPath);
  }
  throw consoleError('binary_not_found', 'Invalid {0} override: executable not found', envName);
}

function findExecutable(name) {
  if (!name || hasControlChars(name)) return null;
  const bin = expandPath(name);
  if (bin.includes(path.sep) || bin.includes('/')) {
    const hit = candidateNames(bin).find(f => isFile(f, true));
    return hit ? path.resolve(hit) : null;
  }
  const dirs = [
    ...(process.env.PATH || '').split(path.delimiter).filter(Boolean),
    ...extraBinDirs(),
  ];
  if (IS_WIN && !path.extname(bin)) {
    for (const dir of dirs) {
      const exe = path.resolve(expandPath(dir), bin + '.exe');
      if (isFile(exe, true)) return exe;
    }
  }
  for (const dir of dirs) {
    const base = path.resolve(expandPath(dir), bin);
    const hit = candidateNames(base).find(f => isFile(f, true));
    if (hit) return hit;
  }
  return null;
}

function cachedBinLookup(cacheKey, envKey, resolver) {
  const sig = `${process.env[envKey] || ''}\0${process.env.PATH || ''}\0${process.env.PATHEXT || ''}`;
  const now = Date.now();
  const cached = binCache.get(cacheKey);
  if (cached && cached.sig === sig && now - cached.checkedAtMs < BIN_CACHE_TTL_MS) {
    if (!cached.value || isFile(cached.value, true)) return cached.value;
  }
  const value = resolver();
  binCache.set(cacheKey, { sig, checkedAtMs: now, value });
  return value;
}

export function resolveCodexBin() {
  return cachedBinLookup('codex', 'CODEX_BIN', () => {
    if (process.env.CODEX_BIN) {
      try {
        return validateBinaryOverride(process.env.CODEX_BIN, 'CODEX_BIN');
      } catch {
        return null;
      }
    }
    return findExecutable('codex')
      || (!IS_WIN ? findExecutable('/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex') : null);
  });
}

export function resolveNodeBin() {
  return cachedBinLookup('node', 'NODE_BIN', () => {
    if (process.env.NODE_BIN) {
      try {
        return validateBinaryOverride(process.env.NODE_BIN, 'NODE_BIN');
      } catch {
        return null;
      }
    }
    return findExecutable('node') || findExecutable(process.execPath);
  });
}

function parseCatalogFile(cachePath) {
  let stat;
  try {
    stat = fs.statSync(cachePath);
    if (!stat.isFile()) return null;
  } catch {
    catalogCache.delete(cachePath);
    return null;
  }
  const cached = catalogCache.get(cachePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.models;
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  } catch {
    catalogCache.delete(cachePath);
    return null;
  }
  const entries = raw?.models ?? raw;
  if (!Array.isArray(entries)) return null;
  const models = new Map();
  for (const entry of entries) {
    const id = entry?.slug || entry?.id;
    if (typeof id !== 'string' || !/^[A-Za-z0-9._/:@-]{1,160}$/.test(id) || models.has(id)
        || (entry.visibility != null && entry.visibility !== 'list') || entry.supported_in_api === false) continue;
    models.set(id, {
      id, label: id, description: typeof entry.description === 'string' ? entry.description : '',
      priority: Number.isInteger(entry.priority) ? entry.priority : 9999,
      contextWindow: Number.isInteger(entry.context_window) ? entry.context_window : 0,
    });
  }
  const sorted = [...models.values()].sort(compareModels);
  if (sorted.length) {
    catalogCache.set(cachePath, { mtimeMs: stat.mtimeMs, size: stat.size, models: sorted });
    return sorted;
  }
  return null;
}

function loadCatalog(file) {
  const override = process.env.AGY_MODELS_CACHE_FILE || file;
  const home = expandPath(process.env.CODEX_HOME || '~/.codex');
  const paths = override ? [expandPath(override)] :
    ['models_cache.json', 'models_cache.codex_work_desktop.json'].map(name => path.join(home, name));

  for (const cachePath of paths) {
    const models = parseCatalogFile(cachePath);
    if (models && models.length) return { cachePath, models };
  }
  return { cachePath: paths.find(p => isFile(p)) || paths[0], models: [] };
}

function modelGeneration(id) {
  const match = id.match(/(\d+)(?:\.(\d+))?/);
  return match ? [Number(match[1]), Number(match[2] || 0)] : [-1, -1];
}

function compareGeneration(left, right) {
  const [a, b] = modelGeneration(left.id);
  const [c, d] = modelGeneration(right.id);
  return c - a || d - b;
}

function compareModels(a, b) {
  return compareGeneration(a, b) || a.priority - b.priority || a.id.localeCompare(b.id);
}

export function discoverCodexModels(file) {
  return loadCatalog(file).models;
}

export function clearCatalogCache() {
  catalogCache.clear();
  binCache.clear();
  envSnapshotCache = null;
}

function flagshipRank(model) {
  if (/(?:^|-)(astra|pro|max)(?:-|$)/i.test(model.id)) return 0;
  return /most capable|complex/i.test(model.description) ? 1 : 2;
}

function fastRank(model) {
  return /go-to|fast|sol|mini|flash/i.test(model.id + ' ' + model.description) ? 0 : 1;
}

export function getCodexEnvironmentSnapshot() {
  const { cachePath, models } = loadCatalog();
  const binPath = resolveCodexBin();
  const cacheExists = models.length > 0 || isFile(cachePath);
  if (
    envSnapshotCache &&
    envSnapshotCache.cachePath === cachePath &&
    envSnapshotCache.modelsRef === models &&
    envSnapshotCache.binPath === binPath &&
    envSnapshotCache.cacheExists === cacheExists
  ) {
    return envSnapshotCache.value;
  }
  const newest = models.filter(model => compareGeneration(model, models[0]) === 0);
  const candidates = newest.length && modelGeneration(newest[0].id)[0] < 0 ? newest.slice(0, 3) : newest;
  const flagship = [...candidates].sort((a, b) =>
    flagshipRank(a) - flagshipRank(b) || a.priority - b.priority || b.contextWindow - a.contextWindow)[0];
  const wideFast = candidates.filter(model => model !== flagship).sort((a, b) =>
    b.contextWindow - a.contextWindow || fastRank(a) - fastRank(b) || a.priority - b.priority)[0];
  const value = {
    available: Boolean(binPath), binPath, cacheExists, cachePath,
    flagshipModel: flagship?.id || 'gpt-6.2-astra',
    wideFastModel: wideFast?.id || flagship?.id || 'gpt-6.2-sol',
    models,
  };
  envSnapshotCache = { cachePath, modelsRef: models, binPath, cacheExists, value };
  return value;
}
