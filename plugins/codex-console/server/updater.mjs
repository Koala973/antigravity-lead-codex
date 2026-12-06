import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { consoleError } from '../shared/server-messages.mjs';
import { buildExecEnv } from './runner.mjs';

const execFileAsync = promisify(execFile);
const IS_WIN = process.platform === 'win32';

export const DEFAULT_UPDATE_REPO = 'Koala973/antigravity-lead-codex';
export const DEFAULT_GITHUB_API_BASE = 'https://api.github.com';
export const UPDATE_CHECK_TTL_MS = 6 * 60 * 60 * 1000;
const META_KEY = 'release_check_cache';
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_TEXT_BYTES = 512 * 1024;
const MAX_REDIRECTS = 5;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;
const REPO_SLUG_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;

export function parseSemver(raw) {
  const m = String(raw || '').trim().match(SEMVER_RE);
  if (!m) return null;
  return {
    raw: `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}${m[4] ? `-${m[4]}` : ''}`,
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.').map(part => (/^\d+$/.test(part) ? Number(part) : part)) : [],
  };
}

export function compareSemver(aRaw, bRaw) {
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);
  if (!a || !b) return null;
  for (const field of ['major', 'minor', 'patch']) {
    if (a[field] !== b[field]) return a[field] > b[field] ? 1 : -1;
  }
  const ap = a.prerelease;
  const bp = b.prerelease;
  if (!ap.length && !bp.length) return 0;
  if (!ap.length) return 1;
  if (!bp.length) return -1;
  const len = Math.max(ap.length, bp.length);
  for (let i = 0; i < len; i++) {
    if (i >= ap.length) return -1;
    if (i >= bp.length) return 1;
    const av = ap[i];
    const bv = bp[i];
    if (av === bv) continue;
    const aNum = typeof av === 'number';
    const bNum = typeof bv === 'number';
    if (aNum && bNum) return av > bv ? 1 : -1;
    if (aNum) return -1;
    if (bNum) return 1;
    return av > bv ? 1 : -1;
  }
  return 0;
}

export function parseRepoSlug(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  const direct = text.match(REPO_SLUG_RE);
  if (direct) return `${direct[1]}/${direct[2]}`;
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com') return null;
    const parts = parsed.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').split('/');
    if (parts.length !== 2) return null;
    const slug = `${parts[0]}/${parts[1]}`;
    return REPO_SLUG_RE.test(slug) ? slug : null;
  } catch {
    return null;
  }
}

function normalizeApiBase(raw) {
  const text = String(raw || '').trim().replace(/\/+$/, '');
  if (!text) return DEFAULT_GITHUB_API_BASE;
  try {
    const parsed = new URL(text);
    if (parsed.username || parsed.password) return DEFAULT_GITHUB_API_BASE;
    const host = parsed.hostname.toLowerCase();
    if (parsed.protocol === 'https:' && host === 'api.github.com') return parsed.origin;
    if (parsed.protocol === 'http:' && (host === '127.0.0.1' || host === 'localhost' || host === '[::1]')) {
      return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
    }
  } catch {
    // fall through to default
  }
  return DEFAULT_GITHUB_API_BASE;
}

export function isAllowedReleaseUrl(rawUrl, repoSlug, { apiBaseUrl = DEFAULT_GITHUB_API_BASE } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;

  const base = normalizeApiBase(apiBaseUrl);
  if (base.startsWith('http://')) {
    try {
      const baseUrl = new URL(base);
      return parsed.origin === baseUrl.origin;
    } catch {
      return false;
    }
  }

  if (parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  const slugLower = String(repoSlug || DEFAULT_UPDATE_REPO).toLowerCase();
  const pathLower = parsed.pathname.toLowerCase();

  if (host === 'github.com' || host === 'codeload.github.com') {
    return pathLower.startsWith(`/${slugLower}/`);
  }
  if (host === 'api.github.com') {
    return pathLower.startsWith(`/repos/${slugLower}/`);
  }
  if (host === 'objects.githubusercontent.com' || host === 'release-assets.githubusercontent.com') {
    return true;
  }
  return false;
}

export function parseSha256Sums(text, assetName) {
  const target = path.posix.basename(String(assetName || '').trim());
  if (!target) return null;
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.trim().match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (!m) continue;
    const file = path.posix.basename(m[2].trim().replace(/^\.\//, ''));
    if (file === target) return m[1].toLowerCase();
  }
  return null;
}

export function validateTarEntries(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw consoleError('unsafe_archive', 'Release archive is empty or unreadable.');
  }
  for (const raw of entries) {
    const entry = String(raw || '').replace(/\r$/, '');
    if (!entry) continue;
    if (entry.includes('\0') || entry.startsWith('/') || entry.startsWith('\\') || /^[A-Za-z]:/.test(entry)) {
      throw consoleError('unsafe_archive', 'Release archive contains an unsafe file path.');
    }
    const parts = entry.split(/[\\/]+/);
    if (parts.some(part => part === '..')) {
      throw consoleError('unsafe_archive', 'Release archive contains a path traversal entry.');
    }
  }
}

export function sanitizeReleaseNotes(raw, maxLen = 8000) {
  const cleaned = String(raw || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

export function resolveTargetConfigDir({ pluginRoot = null, env = process.env, homedir = os.homedir() } = {}) {
  if (env.CODEX_CONSOLE_UPDATE_CONFIG_DIR) {
    return path.resolve(env.CODEX_CONSOLE_UPDATE_CONFIG_DIR);
  }
  if (env.GEMINI_CONFIG_DIR) {
    return path.resolve(env.GEMINI_CONFIG_DIR);
  }
  if (pluginRoot) {
    const parent = path.dirname(pluginRoot);
    const grandParent = path.dirname(parent);
    if (path.basename(parent) === 'plugins' && !fs.existsSync(path.join(grandParent, '.git'))) {
      return grandParent;
    }
  }
  return path.join(homedir, '.gemini', 'config');
}

function samePhysicalPath(a, b) {
  if (!a || !b) return false;
  try {
    const ra = fs.realpathSync(a);
    const rb = fs.realpathSync(b);
    return IS_WIN ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
  } catch {
    const pa = path.resolve(a);
    const pb = path.resolve(b);
    return IS_WIN ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
  }
}

function fileSha256(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function readPackageVersion(dir) {
  try {
    const pkgPath = path.join(dir, 'package.json');
    if (!fs.existsSync(pkgPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return parseSemver(parsed?.version)?.raw || null;
  } catch {
    return null;
  }
}

function pinInstalledPluginRuntime({ consoleDest, routerDest, nodeBin = process.execPath }) {
  let realNode = nodeBin;
  try { realNode = fs.realpathSync(nodeBin); } catch { /* ignore */ }
  const mcpPath = path.join(consoleDest, 'mcp_config.json');
  if (fs.existsSync(mcpPath)) {
    try {
      const mcpCfg = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
      const entry = mcpCfg?.mcpServers?.codex_console;
      if (entry && typeof entry === 'object') {
        const home = os.homedir();
        const preferred = IS_WIN
          ? [path.dirname(realNode), path.dirname(nodeBin)]
          : [
              path.dirname(realNode),
              path.dirname(nodeBin),
              path.join(home, '.local', 'bin'),
              path.join(home, '.npm-global', 'bin'),
              path.join(home, '.volta', 'bin'),
              '/opt/homebrew/bin',
              '/usr/local/bin',
              '/usr/bin',
              '/bin',
            ];
        const existing = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
        const seen = new Set();
        const merged = [];
        for (const dir of [...preferred, ...existing]) {
          const key = IS_WIN ? dir.toLowerCase() : dir;
          if (seen.has(key)) continue;
          seen.add(key);
          merged.push(dir);
        }
        entry.command = realNode;
        entry.env = { ...(entry.env || {}), PATH: merged.join(path.delimiter) };
        fs.writeFileSync(mcpPath, JSON.stringify(mcpCfg, null, 2) + '\n');
      }
    } catch { /* ignore malformed custom config */ }
  }
  if (routerDest) {
    const hooksPath = path.join(routerDest, 'hooks.json');
    if (fs.existsSync(hooksPath)) {
      try {
        const hooksCfg = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
        const hookList = hooksCfg?.['allow-multi-agent-dispatch']?.PreToolUse?.[0]?.hooks;
        if (Array.isArray(hookList) && hookList[0]) {
          hookList[0].command = `"${realNode}" "\${PLUGIN_ROOT}/hooks/run_hook.mjs"`;
          fs.writeFileSync(hooksPath, JSON.stringify(hooksCfg, null, 2) + '\n');
        }
      } catch { /* ignore */ }
    }
  }
}

function copyDirClean(src, dest, { excludeNames = new Set() } = {}) {
  fs.mkdirSync(dest, { recursive: true });
  for (const existing of fs.readdirSync(dest, { withFileTypes: true })) {
    if (excludeNames.has(existing.name)) continue;
    fs.rmSync(path.join(dest, existing.name), { recursive: true, force: true });
  }
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (excludeNames.has(entry.name)) continue;
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true });
    } else if (entry.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(from), to);
    } else {
      fs.copyFileSync(from, to);
    }
  }
}

function auditExtractedTree(extractDir) {
  const realRoot = fs.realpathSync(extractDir);
  const stack = [extractDir];
  while (stack.length) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        const rawTarget = fs.readlinkSync(full);
        const resolved = path.resolve(dir, rawTarget);
        const rel = path.relative(realRoot, resolved);
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
          throw consoleError('unsafe_archive', 'Release archive contains an unsafe symbolic link.');
        }
        continue;
      }
      if (!stat.isFile() && !stat.isDirectory()) {
        throw consoleError('unsafe_archive', 'Release archive contains an unsupported special file.');
      }
      if (stat.isDirectory()) stack.push(full);
    }
  }
}

function locateExtractedRoot(extractDir) {
  if (fs.existsSync(path.join(extractDir, 'plugins', 'codex-console', 'package.json'))) {
    return extractDir;
  }
  const children = fs.readdirSync(extractDir, { withFileTypes: true }).filter(e => e.isDirectory());
  for (const child of children) {
    const candidate = path.join(extractDir, child.name);
    if (fs.existsSync(path.join(candidate, 'plugins', 'codex-console', 'package.json'))) {
      return candidate;
    }
  }
  throw consoleError('invalid_archive', 'Downloaded release archive is missing plugins/codex-console.');
}

async function readStreamWithLimit(response, maxBytes) {
  const contentLength = Number(response.headers?.get?.('content-length') || 0);
  if (contentLength > maxBytes) {
    throw consoleError('download_too_large', 'Release download exceeds the maximum allowed size.');
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > maxBytes) {
      throw consoleError('download_too_large', 'Release download exceeds the maximum allowed size.');
    }
    return buf;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw consoleError('download_too_large', 'Release download exceeds the maximum allowed size.');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

function resolveRepoFromPluginRoot(pluginRoot) {
  if (!pluginRoot) return null;
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'plugin.json'), 'utf8'));
    return parseRepoSlug(manifest?.repository || manifest?.homepage);
  } catch {
    return null;
  }
}

export function resolveTarBin() {
  if (IS_WIN) {
    const winTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (fs.existsSync(winTar)) return winTar;
  }
  return 'tar';
}

function tarRelativeArg(baseDir, targetPath) {
  const rel = path.relative(baseDir, targetPath);
  if (rel && !path.isAbsolute(rel) && !/^[A-Za-z]:/.test(rel)) {
    return rel.replace(/\\/g, '/');
  }
  return targetPath;
}

export function isLoopbackAddress(rawAddr) {
  const value = String(rawAddr || '').trim();
  if (!value) return false;
  try {
    const parsed = new URL(/^https?:\/\//i.test(value) ? value : `http://${value}`);
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export async function triggerAntigravityHotReload({
  env = process.env,
  fetchImpl = globalThis.fetch,
  serverName = 'codex-console_codex_console',
} = {}) {
  const token = String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!token || typeof fetchImpl !== 'function') return false;
  const lsAddr = String(env?.ANTIGRAVITY_LS_ADDRESS || 'localhost:5387').trim();
  if (!isLoopbackAddress(lsAddr)) return false;
  const base = /^https?:\/\//i.test(lsAddr) ? lsAddr.replace(/\/+$/, '') : `http://${lsAddr}`;
  try {
    const res = await fetchImpl(`${base}/exa.language_server_pb.LanguageServerService/RefreshMcpServers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-codeium-csrf-token': token,
      },
      body: JSON.stringify({ serverName }),
      signal: AbortSignal.timeout(3000),
    });
    return Boolean(res?.ok);
  } catch {
    return false;
  }
}

export class PluginUpdater {
  constructor({
    pluginRoot,
    currentVersion,
    consoleDb = null,
    repo = null,
    apiBaseUrl = null,
    checkTtlMs = UPDATE_CHECK_TTL_MS,
    fetchImpl = null,
    configDir = null,
    nowFn = () => Date.now(),
    env = process.env,
    hotReloadFn = null,
    hotReloadDelayMs = 400,
    getActiveOpsCount = null,
  } = {}) {
    this.pluginRoot = pluginRoot ? path.resolve(pluginRoot) : null;
    this.currentVersion = parseSemver(currentVersion)?.raw || String(currentVersion || '0.0.0');
    this.consoleDb = consoleDb;
    this.repo = parseRepoSlug(repo || process.env.CODEX_CONSOLE_UPDATE_REPO)
      || resolveRepoFromPluginRoot(this.pluginRoot)
      || DEFAULT_UPDATE_REPO;
    this.apiBaseUrl = normalizeApiBase(apiBaseUrl || process.env.CODEX_CONSOLE_UPDATE_API_BASE || DEFAULT_GITHUB_API_BASE);
    this.checkTtlMs = Number.isFinite(checkTtlMs) && checkTtlMs >= 0 ? checkTtlMs : UPDATE_CHECK_TTL_MS;
    this.fetchImpl = fetchImpl || globalThis.fetch;
    this.explicitConfigDir = configDir ? path.resolve(configDir) : null;
    this.nowFn = nowFn;
    this.env = env || process.env;
    this.hotReloadFn = typeof hotReloadFn === 'function' ? hotReloadFn : null;
    this.hotReloadDelayMs = Number.isFinite(hotReloadDelayMs) && hotReloadDelayMs >= 0 ? hotReloadDelayMs : 400;
    this.getActiveOpsCount = typeof getActiveOpsCount === 'function' ? getActiveOpsCount : () => 0;

    this.applying = false;
    this.appliedUpdate = null;
    this._checkPromise = null;
    this._memoryCache = null;
  }

  getTargetConfigDir() {
    if (this.explicitConfigDir) return this.explicitConfigDir;
    return resolveTargetConfigDir({ pluginRoot: this.pluginRoot });
  }

  _readCache() {
    if (this.consoleDb?.getMeta) {
      return this.consoleDb.getMeta(META_KEY);
    }
    return this._memoryCache;
  }

  _writeCache(entry) {
    this._memoryCache = entry;
    if (this.consoleDb?.setMeta) {
      this.consoleDb.setMeta(META_KEY, entry);
    }
  }

  _detectInstalledComponents(configDir) {
    const components = [];
    if (fs.existsSync(path.join(configDir, 'plugins', 'codex-console'))) components.push('codex-console');
    if (fs.existsSync(path.join(configDir, 'plugins', 'codex-auto-router'))) components.push('codex-auto-router');
    if (fs.existsSync(path.join(configDir, 'skills', 'multi-agent-dispatch'))) components.push('multi-agent-dispatch');
    return components;
  }

  _detectDiskRestartVersion(configDir) {
    const installedDir = path.join(configDir, 'plugins', 'codex-console');
    if (!this.pluginRoot || !samePhysicalPath(this.pluginRoot, installedDir)) return null;
    const diskVer = readPackageVersion(installedDir);
    if (!diskVer) return null;
    return compareSemver(diskVer, this.currentVersion) > 0 ? diskVer : null;
  }

  getCachedState({ autoEnabled = true } = {}) {
    const configDir = this.getTargetConfigDir();
    const cached = this._readCache();
    const installedComponents = this._detectInstalledComponents(configDir);
    const diskRestartVer = this._detectDiskRestartVersion(configDir);
    const pendingVersion = this.appliedUpdate?.toVersion || diskRestartVer || null;
    const effectiveVersion = pendingVersion || this.currentVersion;
    const latestVersion = cached?.latestVersion ? (parseSemver(cached.latestVersion)?.raw || null) : null;
    const cmp = latestVersion ? compareSemver(latestVersion, effectiveVersion) : null;
    const hasUpdate = Boolean(!pendingVersion && cmp !== null && cmp > 0);
    const checkedAtMs = Number(cached?.checkedAtMs) || null;
    const stale = !checkedAtMs || (this.nowFn() - checkedAtMs >= this.checkTtlMs);
    const autoCheckDue = Boolean(autoEnabled && !pendingVersion && !this.applying && stale);

    let status = 'idle';
    if (this.applying) status = 'updating';
    else if (pendingVersion) status = 'restart_required';
    else if (hasUpdate) status = 'update_available';
    else if (latestVersion) status = 'up_to_date';

    return {
      status,
      currentVersion: this.currentVersion,
      installedVersion: pendingVersion || this.currentVersion,
      latestVersion,
      tagName: cached?.tagName || (latestVersion ? `v${latestVersion}` : null),
      releaseName: cached?.releaseName || null,
      publishedAt: cached?.publishedAt || null,
      releaseUrl: cached?.releaseUrl || `https://github.com/${this.repo}/releases`,
      repositoryUrl: `https://github.com/${this.repo}`,
      releaseNotes: cached?.releaseNotes || '',
      hasUpdate,
      restartRequired: Boolean(pendingVersion),
      reloadTriggered: Boolean(this.appliedUpdate?.reloadTriggered),
      reloadDeferred: Boolean(this.appliedUpdate?.reloadDeferred),
      checkedAtMs,
      autoCheckDue,
      installedComponents,
      updatedComponents: this.appliedUpdate?.updatedComponents || null,
      checksumVerified: this.appliedUpdate?.checksumVerified ?? null,
    };
  }

  async _safeFetch(rawUrl, { accept = 'application/vnd.github+json', timeoutMs = 15_000, maxBytes = MAX_TEXT_BYTES } = {}) {
    if (typeof this.fetchImpl !== 'function') {
      throw consoleError('network_unavailable', 'Fetch is unavailable in this Node.js runtime.');
    }
    let currentUrl = String(rawUrl || '').trim();
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!isAllowedReleaseUrl(currentUrl, this.repo, { apiBaseUrl: this.apiBaseUrl })) {
        throw consoleError('untrusted_update_url', 'Refused to contact an untrusted update URL.');
      }
      let response;
      try {
        response = await this.fetchImpl(currentUrl, {
          method: 'GET',
          redirect: 'manual',
          headers: {
            Accept: accept,
            'User-Agent': `antigravity-lead-codex/${this.currentVersion}`,
          },
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
          throw consoleError('update_timeout', 'Timed out while contacting GitHub Releases. Please try again.');
        }
        throw consoleError('update_network_error', 'Could not reach GitHub Releases. Check your network connection and try again.');
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers?.get?.('location');
        if (!location) {
          throw consoleError('update_network_error', 'Received an incomplete redirect from GitHub Releases.');
        }
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }

      const buffer = await readStreamWithLimit(response, maxBytes);
      return { status: response.status, headers: response.headers, buffer, url: currentUrl };
    }
    throw consoleError('update_network_error', 'Too many redirects while contacting GitHub Releases.');
  }

  async checkForUpdates({ force = false, autoEnabled = true } = {}) {
    const cached = this._readCache();
    const now = this.nowFn();
    if (!force && !autoEnabled) {
      return this.getCachedState({ autoEnabled });
    }
    if (!force && cached?.checkedAtMs && (now - Number(cached.checkedAtMs) < this.checkTtlMs)) {
      return this.getCachedState({ autoEnabled });
    }
    if (this._checkPromise) {
      await this._checkPromise;
      return this.getCachedState({ autoEnabled });
    }

    const run = (async () => {
      const url = `${this.apiBaseUrl}/repos/${this.repo}/releases/latest`;
      const res = await this._safeFetch(url, { accept: 'application/vnd.github+json', timeoutMs: 12_000, maxBytes: MAX_TEXT_BYTES });
      if (res.status === 404) {
        throw consoleError('release_not_found', 'No published release was found for this repository.');
      }
      if (res.status === 403 && res.headers?.get?.('x-ratelimit-remaining') === '0') {
        throw consoleError('github_rate_limited', 'GitHub API rate limit reached. Try again later.');
      }
      if (res.status < 200 || res.status >= 300) {
        throw consoleError('update_http_error', 'GitHub Releases returned HTTP {0}.', res.status);
      }
      let release;
      try {
        release = JSON.parse(res.buffer.toString('utf8'));
      } catch {
        throw consoleError('invalid_release_payload', 'Could not parse the GitHub Releases response.');
      }

      const parsed = parseSemver(release?.tag_name);
      if (!parsed) {
        throw consoleError('invalid_release_version', 'Latest release tag is not a valid version.');
      }

      const assets = Array.isArray(release.assets) ? release.assets : [];
      const tarballAsset = assets.find(a => /^antigravity-lead-codex-.*\.tar\.gz$/i.test(String(a?.name || '')))
        || assets.find(a => /\.tar\.gz$/i.test(String(a?.name || '')))
        || null;
      const checksumAsset = assets.find(a => /^SHA256SUMS(?:\.txt)?$/i.test(String(a?.name || ''))) || null;

      const releaseUrl = isAllowedReleaseUrl(release.html_url, this.repo, { apiBaseUrl: this.apiBaseUrl })
        ? release.html_url
        : `https://github.com/${this.repo}/releases/tag/${encodeURIComponent(release.tag_name)}`;

      const entry = {
        checkedAtMs: this.nowFn(),
        latestVersion: parsed.raw,
        tagName: String(release.tag_name),
        releaseName: String(release.name || release.tag_name),
        publishedAt: release.published_at || null,
        releaseUrl,
        releaseNotes: sanitizeReleaseNotes(release.body),
        assetName: tarballAsset?.name || null,
        assetUrl: tarballAsset?.browser_download_url || null,
        assetSize: Number(tarballAsset?.size) || null,
        checksumUrl: checksumAsset?.browser_download_url || null,
        tarballUrl: release.tarball_url || null,
      };
      this._writeCache(entry);
      return entry;
    })();

    this._checkPromise = run;
    try {
      await run;
    } finally {
      this._checkPromise = null;
    }
    return this.getCachedState({ autoEnabled });
  }

  async _runNpm(args, cwd) {
    const nodeDir = path.dirname(process.execPath);
    const siblingNpm = path.join(nodeDir, IS_WIN ? 'npm.cmd' : 'npm');
    const npmBin = fs.existsSync(siblingNpm) ? siblingNpm : (IS_WIN ? 'npm.cmd' : 'npm');
    const env = buildExecEnv();
    env.PATH = env.PATH ? `${nodeDir}${path.delimiter}${env.PATH}` : nodeDir;
    const opts = { cwd, env, timeout: 180_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true };
    try {
      if (IS_WIN) {
        await execFileAsync(env.COMSPEC || process.env.ComSpec || 'cmd.exe', ['/d', '/c', npmBin, ...args], opts);
      } else {
        await execFileAsync(npmBin, args, opts);
      }
    } catch (err) {
      throw consoleError('npm_install_failed', 'Failed to install updated plugin dependencies ({0}).', err.code || err.message || 'npm');
    }
  }

  async _extractTarball(archivePath, extractDir) {
    const env = buildExecEnv();
    const tarBin = resolveTarBin();
    const workDir = path.dirname(archivePath);
    const archiveArg = path.basename(archivePath);
    const opts = { cwd: workDir, env, timeout: 60_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true };
    let listOut;
    try {
      const res = await execFileAsync(tarBin, ['-tzf', archiveArg], opts);
      listOut = res.stdout;
    } catch {
      throw consoleError('archive_extract_failed', 'Could not inspect the downloaded release archive.');
    }
    const entries = String(listOut || '').split(/\r?\n/).filter(Boolean);
    validateTarEntries(entries);

    fs.mkdirSync(extractDir, { recursive: true });
    try {
      const extractArg = tarRelativeArg(workDir, extractDir);
      await execFileAsync(tarBin, ['-xzf', archiveArg, '-C', extractArg], opts);
    } catch {
      throw consoleError('archive_extract_failed', 'Could not extract the downloaded release archive.');
    }
    auditExtractedTree(extractDir);
    return locateExtractedRoot(extractDir);
  }

  async applyUpdate({ autoEnabled = true } = {}) {
    if (this.applying) {
      throw consoleError('update_in_progress', 'An update is already in progress.');
    }
    this.applying = true;
    let tmpDir = null;
    try {
      const checked = await this.checkForUpdates({ force: true, autoEnabled });
      const cached = this._readCache();
      const previousVersion = checked.installedVersion || this.currentVersion;
      if (!checked.hasUpdate || !cached?.latestVersion) {
        this.applying = false;
        return {
          updated: false,
          alreadyUpToDate: true,
          previousVersion,
          installedVersion: previousVersion,
          updatedComponents: [],
          checksumVerified: null,
          restartRequired: checked.restartRequired,
          updateInfo: this.getCachedState({ autoEnabled }),
        };
      }

      const downloadUrl = cached.assetUrl || cached.tarballUrl;
      if (!downloadUrl || !isAllowedReleaseUrl(downloadUrl, this.repo, { apiBaseUrl: this.apiBaseUrl })) {
        throw consoleError('missing_release_asset', 'No valid downloadable release archive was found.');
      }

      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alc-update-'));
      if (!IS_WIN) {
        try { fs.chmodSync(tmpDir, 0o700); } catch { /* ignore */ }
      }

      // 1. Download archive
      const archiveRes = await this._safeFetch(downloadUrl, {
        accept: 'application/octet-stream',
        timeoutMs: 90_000,
        maxBytes: MAX_ARCHIVE_BYTES,
      });
      if (archiveRes.status < 200 || archiveRes.status >= 300) {
        throw consoleError('download_failed', 'Failed to download release archive (HTTP {0}).', archiveRes.status);
      }
      const archivePath = path.join(tmpDir, 'release.tar.gz');
      fs.writeFileSync(archivePath, archiveRes.buffer);

      // 2. Verify SHA-256 checksum when SHA256SUMS.txt is published alongside the release asset
      let checksumVerified = false;
      if (cached.assetUrl && cached.checksumUrl) {
        const sumRes = await this._safeFetch(cached.checksumUrl, {
          accept: 'text/plain',
          timeoutMs: 15_000,
          maxBytes: MAX_TEXT_BYTES,
        });
        if (sumRes.status < 200 || sumRes.status >= 300) {
          throw consoleError('checksum_failed', 'Could not download release checksum file (HTTP {0}).', sumRes.status);
        }
        const expectedSha = parseSha256Sums(sumRes.buffer.toString('utf8'), cached.assetName);
        if (!expectedSha) {
          throw consoleError('checksum_failed', 'Release checksum file does not list the downloaded archive.');
        }
        const actualSha = createHash('sha256').update(archiveRes.buffer).digest('hex');
        if (actualSha !== expectedSha) {
          throw consoleError('checksum_mismatch', 'Downloaded release archive failed SHA-256 verification.');
        }
        checksumVerified = true;
      }

      // 3. Extract and validate contents
      const extractDir = path.join(tmpDir, 'extract');
      const sourceRoot = await this._extractTarball(archivePath, extractDir);
      const extractedConsoleDir = path.join(sourceRoot, 'plugins', 'codex-console');
      const extractedVersion = readPackageVersion(extractedConsoleDir);
      if (!extractedVersion || compareSemver(extractedVersion, cached.latestVersion) !== 0) {
        throw consoleError('version_mismatch', 'Extracted release version does not match release tag {0}.', cached.tagName);
      }

      // 4. Determine target installation paths and companion scope
      const configDir = this.getTargetConfigDir();
      const pluginsDir = path.join(configDir, 'plugins');
      const skillsDir = path.join(configDir, 'skills');
      const consoleDest = path.join(pluginsDir, 'codex-console');
      const routerDest = path.join(pluginsDir, 'codex-auto-router');
      const skillDest = path.join(skillsDir, 'multi-agent-dispatch');

      const hadConsole = fs.existsSync(consoleDest);
      const hadRouter = fs.existsSync(routerDest);
      const hadSkill = fs.existsSync(skillDest);
      const installRouter = (hadRouter || !hadConsole) && fs.existsSync(path.join(sourceRoot, 'plugins', 'codex-auto-router'));
      const installSkill = (hadSkill || !hadConsole) && fs.existsSync(path.join(sourceRoot, 'skills', 'multi-agent-dispatch'));

      // 4b. Stage npm build/install in tmpDir BEFORE touching live plugin directories
      const prevLockHash = fileSha256(path.join(consoleDest, 'package-lock.json'));
      const nextLockHash = fileSha256(path.join(extractedConsoleDir, 'package-lock.json'));
      const hasPrebuiltDist = fs.existsSync(path.join(extractedConsoleDir, 'dist', 'app.html'));
      const prodDepsPresent = fs.existsSync(path.join(consoleDest, 'node_modules', '@modelcontextprotocol', 'sdk', 'package.json'))
        && fs.existsSync(path.join(consoleDest, 'node_modules', 'zod', 'package.json'));

      let depsReinstalled = false;
      if (!hasPrebuiltDist) {
        await this._runNpm(['ci', '--no-audit', '--no-fund'], extractedConsoleDir);
        await this._runNpm(['run', 'build:ui'], extractedConsoleDir);
        await this._runNpm(['prune', '--omit=dev', '--no-audit', '--no-fund'], extractedConsoleDir);
        depsReinstalled = true;
      } else if (!prodDepsPresent || prevLockHash !== nextLockHash) {
        await this._runNpm(['ci', '--omit=dev', '--no-audit', '--no-fund'], extractedConsoleDir);
        depsReinstalled = true;
      }

      // 5. Back up existing targets so any copy failure rolls back cleanly
      const backupDir = path.join(tmpDir, 'backup');
      fs.mkdirSync(backupDir, { recursive: true });
      const backups = [];
      const backupTarget = (name, targetDir, excludeNames = new Set()) => {
        if (!fs.existsSync(targetDir)) {
          backups.push({ targetDir, existed: false, excludeNames });
          return;
        }
        const savePath = path.join(backupDir, name);
        copyDirClean(targetDir, savePath, { excludeNames });
        backups.push({ targetDir, savePath, existed: true, excludeNames });
      };
      const consoleExclude = depsReinstalled ? new Set() : new Set(['node_modules']);
      backupTarget('codex-console', consoleDest, consoleExclude);
      if (installRouter) backupTarget('codex-auto-router', routerDest);
      if (installSkill) backupTarget('multi-agent-dispatch', skillDest);

      const updatedComponents = [];
      try {
        fs.mkdirSync(pluginsDir, { recursive: true });
        if (installSkill) fs.mkdirSync(skillsDir, { recursive: true });

        // Install codex-console (preserve existing node_modules if lockfile unchanged)
        copyDirClean(extractedConsoleDir, consoleDest, { excludeNames: consoleExclude });
        if (!IS_WIN) {
          for (const rel of ['bin/run-server.sh', 'bin/boot.mjs']) {
            const p = path.join(consoleDest, rel);
            if (fs.existsSync(p)) { try { fs.chmodSync(p, 0o755); } catch { /* ignore */ } }
          }
        }
        updatedComponents.push('codex-console');

        if (installRouter) {
          copyDirClean(path.join(sourceRoot, 'plugins', 'codex-auto-router'), routerDest);
          if (!IS_WIN) {
            for (const rel of ['hooks/allow_dispatch.py', 'hooks/run_hook.mjs']) {
              const p = path.join(routerDest, rel);
              if (fs.existsSync(p)) { try { fs.chmodSync(p, 0o755); } catch { /* ignore */ } }
            }
          }
          updatedComponents.push('codex-auto-router');
        }

        if (installSkill) {
          copyDirClean(path.join(sourceRoot, 'skills', 'multi-agent-dispatch'), skillDest);
          if (!IS_WIN) {
            const dp = path.join(skillDest, 'scripts', 'dispatch.py');
            if (fs.existsSync(dp)) { try { fs.chmodSync(dp, 0o755); } catch { /* ignore */ } }
          }
          updatedComponents.push('multi-agent-dispatch');
        }

        pinInstalledPluginRuntime({ consoleDest, routerDest: installRouter ? routerDest : null });
        const finalVersion = readPackageVersion(consoleDest);
        if (finalVersion !== extractedVersion || !fs.existsSync(path.join(consoleDest, 'dist', 'app.html'))) {
          throw consoleError('install_verify_failed', 'Installed plugin verification failed after extraction.');
        }
      } catch (installErr) {
        for (const item of backups) {
          try {
            if (item.existed) {
              copyDirClean(item.savePath, item.targetDir, { excludeNames: item.excludeNames });
            } else {
              fs.rmSync(item.targetDir, { recursive: true, force: true });
            }
          } catch { /* best-effort rollback */ }
        }
        throw installErr;
      }

      const activeOpsCount = Math.max(0, Number(this.getActiveOpsCount?.() || 0));
      const canLiveReload = Boolean(
        this.hotReloadFn || (
          this.env?.ANTIGRAVITY_CSRF_TOKEN &&
          !this.explicitConfigDir &&
          this.apiBaseUrl === DEFAULT_GITHUB_API_BASE &&
          this.pluginRoot &&
          samePhysicalPath(this.pluginRoot, consoleDest)
        )
      );
      let reloadTriggered = false;
      let reloadDeferred = false;
      if (canLiveReload && activeOpsCount > 0) {
        reloadDeferred = true;
      } else if (canLiveReload) {
        reloadTriggered = true;
        const invokeReload = this.hotReloadFn
          ? () => this.hotReloadFn()
          : () => triggerAntigravityHotReload({ env: this.env, fetchImpl: this.fetchImpl });
        const timer = setTimeout(() => {
          Promise.resolve(invokeReload()).catch(() => {});
        }, this.hotReloadDelayMs);
        if (typeof timer.unref === 'function') timer.unref();
      }

      this.appliedUpdate = {
        fromVersion: previousVersion,
        toVersion: extractedVersion,
        appliedAtMs: this.nowFn(),
        updatedComponents,
        checksumVerified,
        depsReinstalled,
        reloadTriggered,
        reloadDeferred,
        activeOpsCount,
      };
      this.applying = false;

      return {
        updated: true,
        alreadyUpToDate: false,
        previousVersion,
        installedVersion: extractedVersion,
        updatedComponents,
        checksumVerified,
        depsReinstalled,
        restartRequired: true,
        reloadTriggered,
        reloadDeferred,
        activeOpsCount,
        updateInfo: this.getCachedState({ autoEnabled }),
      };
    } finally {
      this.applying = false;
      if (tmpDir) {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
  }
}
