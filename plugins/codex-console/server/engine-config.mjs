import { consoleError } from '../shared/server-messages.mjs';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const IS_WIN = process.platform === 'win32';
const FALLBACK_FLAGSHIP = 'gpt-6.3-astra';
const FALLBACK_WIDE_FAST = 'gpt-6.2-sol';
export const VALID_EFFORTS = Object.freeze(['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
const catalogCache = new Map();
const binCache = new Map();
const codexVersions = new Map();
const BIN_CACHE_TTL_MS = 10_000;
const CODEX_VERSION_TIMEOUT_MS = 750;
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

function fileStat(file, executable = false) {
  if (!file || hasControlChars(file)) return null;
  try {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) return null;
    if (executable && !IS_WIN) fs.accessSync(file, fs.constants.X_OK);
    return stat;
  } catch {
    return null;
  }
}

function isFile(file, executable = false) {
  return Boolean(fileStat(file, executable));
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

function consoleNodeDir() {
  const root = expandPath(process.env.GEMINI_CONFIG_DIR || '~/.gemini/config');
  try {
    const config = path.join(root, 'plugins', 'codex-console', 'mcp_config.json');
    const servers = JSON.parse(fs.readFileSync(config, 'utf8'))?.mcpServers;
    const command = (servers?.codex_console || servers?.['codex-console'])?.command;
    if (typeof command === 'string' && path.isAbsolute(command) && isFile(command, true)) {
      const dir = path.dirname(command);
      if (!dir.includes(path.delimiter)) return dir;
    }
  } catch { /* No installed runtime. */ }
  return null;
}

export function extraBinDirs() {
  const pinned = consoleNodeDir();
  const dirs = [pinned, path.dirname(process.execPath)].filter(Boolean);
  if (IS_WIN) {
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
  for (const raw of pinned ? [pinned, ...base] : base) {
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
  const sig = [process.env[envKey], process.env.PATH, process.env.PATHEXT, process.env.GEMINI_CONFIG_DIR].join('\0');
  const now = Date.now();
  const cached = binCache.get(cacheKey);
  if (cached && cached.sig === sig && now - cached.checkedAtMs < BIN_CACHE_TTL_MS) {
    if (!cached.value || isFile(cached.value, true)) return cached.value;
  }
  const value = resolver();
  binCache.set(cacheKey, { sig, checkedAtMs: now, value });
  return value;
}

function codexVersion(file, real, stat, env) {
  // Cache failures too. A broken launcher should block only once per file revision.
  const cached = codexVersions.get(real);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.version;
  }
  const result = spawnSync(file, ['--version'], {
    env, encoding: 'utf8', timeout: CODEX_VERSION_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 65536, windowsHide: true,
  });
  const line = result.status === 0 ? (result.stdout || result.stderr || '').trim().split('\n')[0] : '';
  const match = line.match(/(\d+)\.(\d+)\.(\d+)(?:-([A-Za-z0-9.-]+))?/);
  const version = match ? [
    Number(match[1]), Number(match[2]), Number(match[3]), match[4] ? 0 : 1,
    ...(match[4]?.split('.') || []).map(part => /^\d+$/.test(part) ? Number(part) : part),
  ] : [-1];
  codexVersions.set(real, { mtimeMs: stat.mtimeMs, size: stat.size, version });
  return version;
}

function compareVersions(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] === b[i]) continue;
    if (typeof a[i] !== typeof b[i]) return typeof a[i] === 'number' ? -1 : 1;
    return a[i] > b[i] ? 1 : -1;
  }
  return a.length - b.length;
}

export function resolveCodexBin() {
  if (process.env.CODEX_BIN) {
    try {
      return validateBinaryOverride(process.env.CODEX_BIN, 'CODEX_BIN');
    } catch {
      return null;
    }
  }
  const dirs = [...new Set([...(process.env.PATH || '').split(path.delimiter).filter(Boolean), ...extraBinDirs()])];
  const files = dirs.map(dir => path.resolve(expandPath(dir), IS_WIN ? 'codex.exe' : 'codex'));
  if (process.platform === 'darwin') files.push('/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex');
  const candidates = new Map();
  for (const file of files) {
    const stat = fileStat(file, true);
    if (!stat) continue;
    try {
      const real = fs.realpathSync(file);
      const key = IS_WIN ? real.toLowerCase() : real;
      if (IS_WIN && !key.endsWith('.exe')) continue;
      if (!candidates.has(key)) candidates.set(key, { file, stat });
    } catch { /* Removed during discovery. */ }
  }
  if (candidates.size < 2) return candidates.values().next().value?.file || null;
  const env = { PATH: dirs.join(path.delimiter), HOME: os.homedir() };
  if (IS_WIN) Object.assign(env, { SystemRoot: process.env.SystemRoot, USERPROFILE: os.homedir() });
  let best = null;
  let bestVersion = null;
  for (const [real, { file, stat }] of candidates) {
    const version = codexVersion(file, real, stat, env);
    if (!bestVersion || compareVersions(version, bestVersion) > 0) {
      best = file;
      bestVersion = version;
    }
  }
  return best;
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
    const levels = Array.isArray(entry.supported_reasoning_levels) ? entry.supported_reasoning_levels : entry.supported_efforts;
    models.set(id, {
      id, label: id, description: typeof entry.description === 'string' ? entry.description : '',
      priority: Number.isInteger(entry.priority) ? entry.priority : 9999,
      contextWindow: Number.isInteger(entry.context_window) ? entry.context_window : 0,
      supportedEfforts: Array.isArray(levels)
        ? levels.map(level => typeof level === 'string' ? level : level?.effort).filter(effort => VALID_EFFORTS.includes(effort))
        : null,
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
  return compareGeneration(a, b) || a.priority - b.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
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
  return /\b(?:go-to|fast|sol|mini|flash)\b/i.test(model.id.replaceAll('_', '-') + ' ' + model.description) ? 0 : 1;
}

function compareWide(a, b) {
  return b.contextWindow - a.contextWindow || fastRank(a) - fastRank(b) || a.priority - b.priority;
}

function previousMinorWideModel(models, flagship) {
  const [major, minor] = modelGeneration(flagship.id);
  if (major < 0) return undefined;
  return models.filter(model => {
    const [otherMajor, otherMinor] = modelGeneration(model.id);
    return otherMajor === major && otherMinor === minor - 1 && !/legacy/i.test(model.description)
      && (model.contextWindow > flagship.contextWindow || (fastRank(model) === 0 && flagshipRank(model) !== 0));
  }).sort((a, b) => compareGeneration(a, b) || compareWide(a, b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
}

function frontierRoles(models) {
  const newest = models.filter(model => compareGeneration(model, models[0]) === 0);
  const candidates = newest.length && modelGeneration(newest[0].id)[0] < 0 ? newest.slice(0, 3) : newest;
  const flagship = [...candidates].sort((a, b) =>
    flagshipRank(a) - flagshipRank(b) || a.priority - b.priority || b.contextWindow - a.contextWindow)[0];
  const wideFast = candidates.filter(model => model !== flagship).sort(compareWide)[0]
    ?? (flagship && previousMinorWideModel(models, flagship));
  return { flagship, wideFast };
}

export function resolvePersistentModel(model, { defaultModel = '', dispatch = false } = {}) {
  const models = discoverCodexModels();
  if (model && model !== 'auto') {
    const levels = models.find(entry => entry.id === model)?.supportedEfforts;
    if (levels && !levels.includes('persistent')) {
      throw consoleError('unsupported_effort', 'Model {0} does not support persistent reasoning.', model);
    }
    return model;
  }
  if (!models.length) return FALLBACK_FLAGSHIP;
  const { flagship, wideFast } = frontierRoles(models);
  const preferred = !model && models.find(entry => entry.id === defaultModel);
  const candidates = [preferred, flagship, wideFast, ...models].filter(Boolean);
  const confirmed = candidates.filter(entry => entry.supportedEfforts?.includes('persistent'));
  const compatible = confirmed.length ? confirmed : candidates.filter(entry => entry.supportedEfforts === null);
  if (!compatible.length) throw consoleError('unsupported_effort', 'No listed model supports persistent reasoning.');
  // Only dispatch knows the classified difficulty, alternation slot and review author.
  if (dispatch && compatible[0] === flagship && compatible[0] !== preferred && compatible.includes(wideFast)) {
    return '';
  }
  return compatible[0].id;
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
  const { flagship, wideFast } = frontierRoles(models);
  const value = {
    available: Boolean(binPath), binPath, cacheExists, cachePath,
    flagshipModel: flagship?.id || FALLBACK_FLAGSHIP,
    wideFastModel: wideFast?.id || flagship?.id || FALLBACK_WIDE_FAST,
    models,
  };
  envSnapshotCache = { cachePath, modelsRef: models, binPath, cacheExists, value };
  return value;
}
