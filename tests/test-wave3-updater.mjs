import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ConsoleDB } from '../plugins/codex-console/server/console-db.mjs';
import {
  PluginUpdater,
  compareSemver,
  isAllowedReleaseUrl,
  isLoopbackAddress,
  parseRepoSlug,
  parseSemver,
  parseSha256Sums,
  resolveTarBin,
  resolveTargetConfigDir,
  triggerAntigravityHotReload,
  validateTarEntries,
} from '../plugins/codex-console/server/updater.mjs';
import { parseReleaseNotes } from '../plugins/codex-console/shared/release-notes.mjs';

function makeReleaseTarball(tmpDir, { version = '2.1.0', pkgVersion = version, lockContent = '{"name":"codex-console","lockfileVersion":3}', includeRouter = true, includeSkill = true, includeSymlinkEscape = false } = {}) {
  const stageRoot = path.join(tmpDir, `stage-${version}-${Math.random().toString(36).slice(2, 8)}`);
  const rootName = `antigravity-lead-codex-v${version}`;
  const pkgRoot = path.join(stageRoot, rootName);

  const consoleDir = path.join(pkgRoot, 'plugins', 'codex-console');
  fs.mkdirSync(path.join(consoleDir, 'dist'), { recursive: true });
  fs.mkdirSync(path.join(consoleDir, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(consoleDir, 'server'), { recursive: true });
  fs.writeFileSync(path.join(consoleDir, 'package.json'), JSON.stringify({ name: 'codex-console', version: pkgVersion }, null, 2));
  fs.writeFileSync(path.join(consoleDir, 'package-lock.json'), lockContent);
  fs.writeFileSync(path.join(consoleDir, 'plugin.json'), JSON.stringify({ name: 'codex-console', version: pkgVersion, repository: 'https://github.com/Koala973/antigravity-lead-codex' }, null, 2));
  fs.writeFileSync(path.join(consoleDir, 'dist', 'app.html'), `<!doctype html><html><body>v${pkgVersion}</body></html>`);
  fs.writeFileSync(path.join(consoleDir, 'bin', 'boot.mjs'), '#!/usr/bin/env node\n');
  fs.writeFileSync(path.join(consoleDir, 'bin', 'run-server.sh'), '#!/usr/bin/env bash\n');
  fs.writeFileSync(path.join(consoleDir, 'server', 'index.mjs'), `export const version = "${pkgVersion}";\n`);

  if (includeSymlinkEscape) {
    try {
      fs.symlinkSync('../../../../../etc/passwd', path.join(consoleDir, 'escape-link'));
    } catch (err) {
      if (process.platform === 'win32' && err?.code === 'EPERM') return null;
      throw err;
    }
  }

  if (includeRouter) {
    const routerDir = path.join(pkgRoot, 'plugins', 'codex-auto-router');
    fs.mkdirSync(path.join(routerDir, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(routerDir, 'plugin.json'), JSON.stringify({ name: 'codex-auto-router', version: pkgVersion }, null, 2));
    fs.writeFileSync(path.join(routerDir, 'hooks', 'allow_dispatch.py'), '#!/usr/bin/env python3\n');
    fs.writeFileSync(path.join(routerDir, 'hooks', 'run_hook.mjs'), '#!/usr/bin/env node\n');
  }

  if (includeSkill) {
    const skillDir = path.join(pkgRoot, 'skills', 'multi-agent-dispatch');
    fs.mkdirSync(path.join(skillDir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), `# Dispatch v${pkgVersion}\n`);
    fs.writeFileSync(path.join(skillDir, 'scripts', 'dispatch.py'), '#!/usr/bin/env python3\n');
  }

  const assetName = `${rootName}.tar.gz`;
  const tarballPath = path.join(tmpDir, assetName);
  const stageRel = path.relative(tmpDir, stageRoot).replace(/\\/g, '/');
  execFileSync(resolveTarBin(), ['-czf', assetName, '-C', stageRel, rootName], { cwd: tmpDir, windowsHide: true });
  const buffer = fs.readFileSync(tarballPath);
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  return { assetName, tarballPath, buffer, sha256 };
}

function seedInstalledConfig(configDir, { version = '2.0.0', lockContent = '{"name":"codex-console","lockfileVersion":3}', withRouter = true, withSkill = true } = {}) {
  const consoleDir = path.join(configDir, 'plugins', 'codex-console');
  fs.mkdirSync(path.join(consoleDir, 'dist'), { recursive: true });
  fs.mkdirSync(path.join(consoleDir, 'node_modules', '@modelcontextprotocol', 'sdk'), { recursive: true });
  fs.mkdirSync(path.join(consoleDir, 'node_modules', 'zod'), { recursive: true });
  fs.writeFileSync(path.join(consoleDir, 'package.json'), JSON.stringify({ name: 'codex-console', version }, null, 2));
  fs.writeFileSync(path.join(consoleDir, 'package-lock.json'), lockContent);
  fs.writeFileSync(path.join(consoleDir, 'plugin.json'), JSON.stringify({ name: 'codex-console', version, repository: 'https://github.com/Koala973/antigravity-lead-codex' }, null, 2));
  fs.writeFileSync(path.join(consoleDir, 'dist', 'app.html'), `<!doctype html><html><body>v${version}</body></html>`);
  fs.writeFileSync(path.join(consoleDir, 'stale-old-file.txt'), 'remove me on upgrade');
  fs.writeFileSync(path.join(consoleDir, 'node_modules', '@modelcontextprotocol', 'sdk', 'package.json'), '{"name":"@modelcontextprotocol/sdk"}');
  fs.writeFileSync(path.join(consoleDir, 'node_modules', 'zod', 'package.json'), '{"name":"zod"}');

  if (withRouter) {
    const routerDir = path.join(configDir, 'plugins', 'codex-auto-router');
    fs.mkdirSync(routerDir, { recursive: true });
    fs.writeFileSync(path.join(routerDir, 'plugin.json'), JSON.stringify({ name: 'codex-auto-router', version }, null, 2));
  }
  if (withSkill) {
    const skillDir = path.join(configDir, 'skills', 'multi-agent-dispatch');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), `# Dispatch v${version}\n`);
  }
  return consoleDir;
}

async function startMockReleaseServer(handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

test('semver parser, comparator, repo slug, URL allowlist, checksum parser and tar path validation', () => {
  assert.equal(parseSemver('v2.0.0').raw, '2.0.0');
  assert.equal(compareSemver('2.1.0', '2.0.0'), 1);
  assert.equal(compareSemver('2.0.0', '2.0.0'), 0);
  assert.equal(compareSemver('1.9.9', '2.0.0'), -1);
  assert.equal(compareSemver('2.0.0', '2.0.0-beta.1'), 1);
  assert.equal(compareSemver('2.0.0-beta.10', '2.0.0-beta.2'), 1);
  assert.equal(compareSemver('not-a-version', '2.0.0'), null);

  assert.equal(parseRepoSlug('https://github.com/Koala973/antigravity-lead-codex.git'), 'Koala973/antigravity-lead-codex');
  assert.equal(parseRepoSlug('Koala973/antigravity-lead-codex'), 'Koala973/antigravity-lead-codex');
  assert.equal(parseRepoSlug('https://evil.example/Koala973/antigravity-lead-codex'), null);

  assert.equal(isAllowedReleaseUrl('https://github.com/Koala973/antigravity-lead-codex/releases/download/v2.0.0/antigravity-lead-codex-v2.0.0.tar.gz', 'Koala973/antigravity-lead-codex'), true);
  assert.equal(isAllowedReleaseUrl('https://api.github.com/repos/Koala973/antigravity-lead-codex/releases/latest', 'Koala973/antigravity-lead-codex'), true);
  assert.equal(isAllowedReleaseUrl('https://objects.githubusercontent.com/github-production-release-asset-123/foo', 'Koala973/antigravity-lead-codex'), true);
  assert.equal(isAllowedReleaseUrl('https://github.com/OtherOwner/other-repo/releases/download/v2.0.0/a.tar.gz', 'Koala973/antigravity-lead-codex'), false);
  assert.equal(isAllowedReleaseUrl('https://evil.example/a.tar.gz', 'Koala973/antigravity-lead-codex'), false);
  assert.equal(isAllowedReleaseUrl('http://github.com/Koala973/antigravity-lead-codex/releases/tag/v2.0.0', 'Koala973/antigravity-lead-codex'), false);
  assert.equal(isAllowedReleaseUrl('https://user:pass@github.com/Koala973/antigravity-lead-codex/releases/tag/v2.0.0', 'Koala973/antigravity-lead-codex'), false);

  const sha = 'a'.repeat(64);
  assert.equal(parseSha256Sums(`${sha}  antigravity-lead-codex-v2.1.0.tar.gz\n`, 'antigravity-lead-codex-v2.1.0.tar.gz'), sha);
  assert.equal(parseSha256Sums(`${sha} *./antigravity-lead-codex-v2.1.0.tar.gz\n`, 'antigravity-lead-codex-v2.1.0.tar.gz'), sha);
  assert.equal(parseSha256Sums(`${sha}  other.tar.gz\n`, 'antigravity-lead-codex-v2.1.0.tar.gz'), null);

  assert.doesNotThrow(() => validateTarEntries(['antigravity-lead-codex-v2.1.0/plugins/codex-console/package.json']));
  assert.throws(() => validateTarEntries(['../escape.txt']), /path traversal/i);
  assert.throws(() => validateTarEntries(['/etc/passwd']), /unsafe file path/i);
  assert.throws(() => validateTarEntries(['C:\\Windows\\evil.dll']), /unsafe file path/i);
  assert.throws(() => validateTarEntries([]), /empty/i);

  const rawAuto = [
    "## What's Changed",
    '* **Inline diff**: inspect workspace changes by @Koala973 in https://github.com/Koala973/antigravity-lead-codex/pull/4',
    '**Full Changelog**: https://github.com/Koala973/antigravity-lead-codex/compare/v1.0.2...v2.0.0',
  ].join('\n');
  const parsedAuto = parseReleaseNotes(rawAuto, 'en');
  assert.equal(parsedAuto.length, 1);
  assert.equal(parsedAuto[0].type, 'list');
  const flatAuto = parsedAuto[0].items[0].map(t => t.text).join('');
  assert.equal(flatAuto, 'Inline diff: inspect workspace changes');

  const bilingual = '### English\n#### Fixes\n- Fixed restart leftovers.\n### 简体中文\n#### 修复\n- 修复重启后残留进程的问题。';
  assert.deepEqual(parseReleaseNotes(bilingual, 'zh-CN').map(b => b.type), ['heading', 'list']);
  assert.equal(parseReleaseNotes(bilingual, 'zh-CN')[0].text, '修复');
  assert.equal(parseReleaseNotes(bilingual, 'en')[0].text, 'Fixes');
});

test('resolveTargetConfigDir avoids overwriting a source git checkout', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alc-cfg-resolve-'));
  try {
    const repo = path.join(tmp, 'repo');
    const repoPlugin = path.join(repo, 'plugins', 'codex-console');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(repoPlugin, { recursive: true });
    assert.equal(
      resolveTargetConfigDir({ pluginRoot: repoPlugin, env: {}, homedir: path.join(tmp, 'home') }),
      path.join(tmp, 'home', '.gemini', 'config')
    );

    const installedCfg = path.join(tmp, 'installed-cfg');
    const installedPlugin = path.join(installedCfg, 'plugins', 'codex-console');
    fs.mkdirSync(installedPlugin, { recursive: true });
    assert.equal(
      resolveTargetConfigDir({ pluginRoot: installedPlugin, env: {}, homedir: path.join(tmp, 'home') }),
      installedCfg
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('updater checks with 6h cache, verifies SHA-256, updates all installed components and marks restart required', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alc-upd-full-'));
  const db = new ConsoleDB(path.join(tmp, 'data'));
  let mock;
  try {
    const configDir = path.join(tmp, 'gemini-config');
    const consoleDir = seedInstalledConfig(configDir, { version: '2.0.0', withRouter: true, withSkill: true });
    const pkg = makeReleaseTarball(tmp, { version: '2.1.0' });

    let releaseHits = 0;
    mock = await startMockReleaseServer((req, res) => {
      if (req.url === '/repos/Koala973/antigravity-lead-codex/releases/latest') {
        releaseHits++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          tag_name: 'v2.1.0',
          name: 'v2.1.0 Release',
          published_at: '2026-12-01T00:00:00Z',
          html_url: `${mock.baseUrl}/releases/tag/v2.1.0`,
          body: '## Highlights\n- Self-update support',
          assets: [
            { name: pkg.assetName, browser_download_url: `${mock.baseUrl}/download/${pkg.assetName}`, size: pkg.buffer.length },
            { name: 'SHA256SUMS.txt', browser_download_url: `${mock.baseUrl}/download/SHA256SUMS.txt`, size: 120 },
          ],
        }));
        return;
      }
      if (req.url === `/download/${pkg.assetName}`) {
        res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': String(pkg.buffer.length) });
        res.end(pkg.buffer);
        return;
      }
      if (req.url === '/download/SHA256SUMS.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(`${pkg.sha256}  ${pkg.assetName}\n`);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    let fakeNow = 1_700_000_000_000;
    const updater = new PluginUpdater({
      pluginRoot: consoleDir,
      currentVersion: '2.0.0',
      consoleDb: db,
      apiBaseUrl: mock.baseUrl,
      configDir,
      nowFn: () => fakeNow,
    });

    assert.equal(updater.getCachedState().status, 'idle');
    assert.equal(updater.getCachedState().autoCheckDue, true);

    const first = await updater.checkForUpdates({ force: false, autoEnabled: true });
    assert.equal(first.status, 'update_available');
    assert.equal(first.latestVersion, '2.1.0');
    assert.equal(first.hasUpdate, true);
    assert.equal(first.autoCheckDue, false);
    assert.equal(releaseHits, 1);

    // Within 6h window, non-forced check uses SQLite cache without hitting network
    fakeNow += 60_000;
    const cached = await updater.checkForUpdates({ force: false, autoEnabled: true });
    assert.equal(cached.latestVersion, '2.1.0');
    assert.equal(releaseHits, 1);

    // Apply update downloads, verifies SHA-256, updates all 3 installed components, removes stale files, preserves node_modules
    const applied = await updater.applyUpdate({ autoEnabled: true });
    assert.equal(applied.updated, true);
    assert.equal(applied.checksumVerified, true);
    assert.equal(applied.depsReinstalled, false);
    assert.equal(applied.restartRequired, true);
    assert.equal(applied.installedVersion, '2.1.0');
    assert.deepEqual(applied.updatedComponents, ['codex-console', 'codex-auto-router', 'multi-agent-dispatch']);
    assert.equal(applied.updateInfo.status, 'restart_required');

    // Verify files on disk
    assert.equal(JSON.parse(fs.readFileSync(path.join(consoleDir, 'package.json'), 'utf8')).version, '2.1.0');
    assert.equal(fs.existsSync(path.join(consoleDir, 'stale-old-file.txt')), false);
    assert.equal(fs.existsSync(path.join(consoleDir, 'node_modules', 'zod', 'package.json')), true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(configDir, 'plugins', 'codex-auto-router', 'plugin.json'), 'utf8')).version, '2.1.0');
    assert.match(fs.readFileSync(path.join(configDir, 'skills', 'multi-agent-dispatch', 'SKILL.md'), 'utf8'), /v2\.1\.0/);

    // Subsequent apply reports already up to date with restartRequired still true
    const repeat = await updater.applyUpdate({ autoEnabled: true });
    assert.equal(repeat.updated, false);
    assert.equal(repeat.alreadyUpToDate, true);
    assert.equal(repeat.restartRequired, true);
  } finally {
    if (mock) await mock.close();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('updater respects console-only install scope and rejects checksum mismatch or symlink escapes', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alc-upd-sec-'));
  const db = new ConsoleDB(path.join(tmp, 'data'));
  let mock;
  try {
    const configDir = path.join(tmp, 'gemini-config');
    const consoleDir = seedInstalledConfig(configDir, { version: '2.0.0', withRouter: false, withSkill: false });
    const goodPkg = makeReleaseTarball(tmp, { version: '2.1.0' });
    const escapePkg = makeReleaseTarball(tmp, { version: '2.2.0', includeSymlinkEscape: true });

    let mode = 'bad_sha';
    mock = await startMockReleaseServer((req, res) => {
      const activePkg = mode === 'escape' ? escapePkg : goodPkg;
      const ver = mode === 'escape' ? '2.2.0' : '2.1.0';
      if (req.url === '/repos/Koala973/antigravity-lead-codex/releases/latest') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          tag_name: `v${ver}`,
          name: `v${ver}`,
          assets: [
            { name: activePkg.assetName, browser_download_url: `${mock.baseUrl}/download/${activePkg.assetName}`, size: activePkg.buffer.length },
            { name: 'SHA256SUMS.txt', browser_download_url: `${mock.baseUrl}/download/SHA256SUMS.txt`, size: 120 },
          ],
        }));
        return;
      }
      if (req.url === `/download/${activePkg.assetName}`) {
        res.writeHead(200, { 'Content-Type': 'application/gzip' });
        res.end(activePkg.buffer);
        return;
      }
      if (req.url === '/download/SHA256SUMS.txt') {
        const sum = mode === 'bad_sha' ? '0'.repeat(64) : activePkg.sha256;
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(`${sum}  ${activePkg.assetName}\n`);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const updater = new PluginUpdater({
      pluginRoot: consoleDir,
      currentVersion: '2.0.0',
      consoleDb: db,
      apiBaseUrl: mock.baseUrl,
      configDir,
    });

    // 1. Bad SHA-256 is rejected and installed files remain at 2.0.0
    await assert.rejects(() => updater.applyUpdate(), err => err.code === 'checksum_mismatch');
    assert.equal(JSON.parse(fs.readFileSync(path.join(consoleDir, 'package.json'), 'utf8')).version, '2.0.0');

    // 2. Symlink escape archive is rejected and installed files remain at 2.0.0
    if (escapePkg) {
      mode = 'escape';
      await assert.rejects(() => updater.applyUpdate(), err => err.code === 'unsafe_archive' || err.code === 'archive_extract_failed');
      assert.equal(JSON.parse(fs.readFileSync(path.join(consoleDir, 'package.json'), 'utf8')).version, '2.0.0');
    }

    // 3. Valid console-only install updates ONLY codex-console and does NOT install router or skill
    mode = 'good';
    const applied = await updater.applyUpdate();
    assert.equal(applied.updated, true);
    assert.equal(applied.reloadTriggered, false, 'mock test updates must not trigger host live reload automatically');
    assert.deepEqual(applied.updatedComponents, ['codex-console']);
    assert.equal(fs.existsSync(path.join(configDir, 'plugins', 'codex-auto-router')), false);
    assert.equal(fs.existsSync(path.join(configDir, 'skills', 'multi-agent-dispatch')), false);
  } finally {
    if (mock) await mock.close();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('hot-reload helper validates loopback address, sends CSRF header, and schedules reload after applyUpdate', async () => {
  assert.equal(isLoopbackAddress('localhost:5387'), true);
  assert.equal(isLoopbackAddress('127.0.0.1:5387'), true);
  assert.equal(isLoopbackAddress('evil.example:5387'), false);

  // Missing CSRF token or non-loopback address returns false without fetching
  let fetchCalls = 0;
  const stubFetch = async (url, init) => {
    fetchCalls++;
    return { ok: true, url, init };
  };
  assert.equal(await triggerAntigravityHotReload({ env: {}, fetchImpl: stubFetch }), false);
  assert.equal(await triggerAntigravityHotReload({ env: { ANTIGRAVITY_CSRF_TOKEN: 'tok', ANTIGRAVITY_LS_ADDRESS: 'evil.example:5387' }, fetchImpl: stubFetch }), false);
  assert.equal(fetchCalls, 0);

  // Valid loopback + CSRF sends RefreshMcpServers with exact serverName
  let captured = null;
  const okReload = await triggerAntigravityHotReload({
    env: { ANTIGRAVITY_CSRF_TOKEN: 'csrf-test-123', ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5387' },
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return { ok: true };
    },
  });
  assert.equal(okReload, true);
  assert.equal(captured.url, 'http://127.0.0.1:5387/exa.language_server_pb.LanguageServerService/RefreshMcpServers');
  assert.equal(captured.init.headers['x-codeium-csrf-token'], 'csrf-test-123');
  assert.deepEqual(JSON.parse(captured.init.body), { serverName: 'codex-console_codex_console' });

  // PluginUpdater schedules hotReloadFn asynchronously after applyUpdate returns
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alc-upd-reload-'));
  const db = new ConsoleDB(path.join(tmp, 'data'));
  let mock;
  try {
    const configDir = path.join(tmp, 'gemini-config');
    const consoleDir = seedInstalledConfig(configDir, { version: '2.0.0', withRouter: false, withSkill: false });
    const pkg = makeReleaseTarball(tmp, { version: '2.1.0' });
    mock = await startMockReleaseServer((req, res) => {
      if (req.url === '/repos/Koala973/antigravity-lead-codex/releases/latest') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          tag_name: 'v2.1.0',
          assets: [
            { name: pkg.assetName, browser_download_url: `${mock.baseUrl}/download/${pkg.assetName}`, size: pkg.buffer.length },
            { name: 'SHA256SUMS.txt', browser_download_url: `${mock.baseUrl}/download/SHA256SUMS.txt`, size: 120 },
          ],
        }));
        return;
      }
      if (req.url === `/download/${pkg.assetName}`) {
        res.writeHead(200, { 'Content-Type': 'application/gzip' });
        res.end(pkg.buffer);
        return;
      }
      if (req.url === '/download/SHA256SUMS.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(`${pkg.sha256}  ${pkg.assetName}\n`);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    let reloaded = false;
    const updater = new PluginUpdater({
      pluginRoot: consoleDir,
      currentVersion: '2.0.0',
      consoleDb: db,
      apiBaseUrl: mock.baseUrl,
      configDir,
      hotReloadDelayMs: 10,
      hotReloadFn: async () => { reloaded = true; },
    });
    const res = await updater.applyUpdate();
    assert.equal(res.updated, true);
    assert.equal(res.reloadTriggered, true);
    assert.equal(res.updateInfo.reloadTriggered, true);
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(reloaded, true);
  } finally {
    if (mock) await mock.close();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
