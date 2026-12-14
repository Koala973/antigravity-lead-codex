import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readRolloutTelemetry } from '../plugins/codex-console/server/codex-store.mjs';
import { ConsoleDB } from '../plugins/codex-console/server/console-db.mjs';
import { QuotaTracker } from '../plugins/codex-console/server/quota.mjs';
import { buildExecEnv, CodexRunner } from '../plugins/codex-console/server/runner.mjs';
import { CodexAppServerBridge } from '../plugins/codex-console/server/app-server-bridge.mjs';
import { clearCatalogCache, getCodexEnvironmentSnapshot, resolveCodexBin } from '../plugins/codex-console/server/engine-config.mjs';
import { PluginUpdater, resolveTarBin } from '../plugins/codex-console/server/updater.mjs';
import { registerConsoleActions } from '../plugins/codex-console/server/console-actions.mjs';

test('console discovers Codex next to the installed Node runtime outside PATH', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wave4-node-'));
  const env = { GEMINI_CONFIG_DIR: tmp, PATH: '', CODEX_BIN: '' };
  const previous = { ...process.env };
  try {
    Object.assign(process.env, env);
    const stat = fs.statSync;
    t.mock.method(fs, 'statSync', (file, ...args) => {
      if (/^codex(?:\.exe)?$/i.test(path.basename(file)) && !file.startsWith(tmp + path.sep)) {
        throw new Error('Outside fixture');
      }
      return stat(file, ...args);
    });
    const directory = path.join(tmp, 'custom runtime', 'bin');
    const suffix = process.platform === 'win32' ? '.exe' : '';
    const command = path.join(directory, 'node' + suffix);
    const codex = path.join(directory, 'codex' + suffix);
    fs.mkdirSync(directory, { recursive: true });
    for (const bin of [command, codex]) fs.writeFileSync(bin, '', { mode: 0o755 });
    const config = path.join(tmp, 'plugins', 'codex-console', 'mcp_config.json');
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, JSON.stringify({ mcpServers: { codex_console: { command } } }));
    assert.equal(resolveCodexBin(), codex);
    const child = buildExecEnv({ includeDispatchVars: true });
    assert.equal(child.GEMINI_CONFIG_DIR, tmp);
    assert.ok((child.PATH || child.Path).split(path.delimiter).includes(directory));
    fs.writeFileSync(config, '{');
    clearCatalogCache();
    assert.notEqual(resolveCodexBin(), codex);
  } finally {
    for (const key of Object.keys(env)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    clearCatalogCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Codex picks the newest PATH or pinned CLI, caches probes and honors overrides', {
  skip: process.platform === 'win32' && 'uses POSIX shell fixtures',
}, t => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wave4-version-')));
  const old = path.join(tmp, 'old', 'codex');
  const alias = path.join(tmp, 'alias', 'codex');
  const newer = path.join(tmp, 'new', 'codex');
  const pinned = path.join(tmp, 'pinned', 'codex');
  const probes = path.join(tmp, 'probes');
  const env = { GEMINI_CONFIG_DIR: tmp, AGY_MODELS_CACHE_FILE: path.join(tmp, 'models.json'),
    PATH: [old, alias, newer].map(file => path.dirname(file)).join(path.delimiter), CODEX_BIN: '' };
  const previous = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(env)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    clearCatalogCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  Object.assign(process.env, env);
  const stat = fs.statSync;
  t.mock.method(fs, 'statSync', (file, ...args) => {
    if (path.basename(file) === 'codex' && !file.startsWith(tmp + path.sep)) throw new Error('Outside fixture');
    return stat(file, ...args);
  });
  const install = (file, version) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `#!/bin/sh
[ "$1" = "--warmup" ] && exit 0
[ "$1" = "--version" ] || exit 1
echo probe >> "${probes}"
${version ? 'echo codex-cli ' + version : 'exec /bin/sleep 3'}
`, { mode: 0o755 });
    // Keep macOS first-launch checks outside the version probe timeout.
    if (process.platform === 'darwin') execFileSync(file, ['--warmup']);
  };
  const probeCount = () => fs.readFileSync(probes, 'utf8').trim().split('\n').length;
  install(old, '1.9.0');
  fs.mkdirSync(path.dirname(alias));
  fs.symlinkSync(old, alias);
  assert.equal(resolveCodexBin(), old);
  assert.equal(fs.existsSync(probes), false, 'aliases of a single CLI need no probes');
  install(newer, '1.10.0-alpha.2');
  assert.equal(resolveCodexBin(), newer);
  assert.equal(resolveCodexBin(), newer);
  assert.equal(probeCount(), 2);
  install(pinned, '1.10.0');
  const command = path.join(path.dirname(pinned), 'node');
  fs.symlinkSync(process.execPath, command);
  const config = path.join(tmp, 'plugins', 'codex-console', 'mcp_config.json');
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, JSON.stringify({ mcpServers: { codex_console: { command } } }));
  assert.equal(resolveCodexBin(), pinned);
  assert.equal(probeCount(), 3);
  install(newer, '1.11.0');
  assert.equal(resolveCodexBin(), newer);
  assert.equal(probeCount(), 4);
  install(pinned, '1.12.0-beta.10');
  install(newer, '1.12.0-rc.1');
  assert.equal(resolveCodexBin(), newer);
  assert.equal(probeCount(), 6);
  install(old, '1.12.0-rc.10');
  assert.equal(resolveCodexBin(), old);
  assert.equal(probeCount(), 7);
  process.env.CODEX_BIN = pinned;
  assert.equal(resolveCodexBin(), pinned);
  assert.equal(probeCount(), 7);

  process.env.CODEX_BIN = '';
  install(old, null);
  const before = performance.now();
  assert.equal(resolveCodexBin(), newer);
  assert.ok(performance.now() - before < 1800, 'a broken launcher must time out promptly');
  assert.equal(probeCount(), 8);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 60_000);
  assert.equal(resolveCodexBin(), newer);
  clearCatalogCache();
  assert.equal(getCodexEnvironmentSnapshot().binPath, newer);
  const runner = new CodexRunner(null);
  const quota = new QuotaTracker({ codexBin: runner.codexBin });
  assert.equal(quota.codexBin, newer);
  assert.equal(probeCount(), 8, 'neither TTL nor model refresh evicts positive or negative probes');
  install(old, '1.13.0');
  assert.equal(resolveCodexBin(), old);
  assert.equal(probeCount(), 9, 'only the repaired launcher needs a new probe');
});

test('readRolloutTelemetry parses context occupancy, cache hit rate, cache drop warning, and caches by mtime+size', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wave4-telemetry-'));
  try {
    const rollout = path.join(tmp, 'rollout.jsonl');
    const t0 = Date.now();
    const lines = [
      JSON.stringify({
        timestamp: new Date(t0 - 120_000).toISOString(),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            model_context_window: 200_000,
            last_token_usage: { input_tokens: 50_000, cached_input_tokens: 45_000, output_tokens: 400 },
            total_token_usage: { input_tokens: 50_000, cached_input_tokens: 45_000, output_tokens: 400, reasoning_output_tokens: 120 },
          },
        },
      }),
      JSON.stringify({
        timestamp: new Date(t0).toISOString(),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            model_context_window: 200_000,
            last_token_usage: { input_tokens: 80_000, cached_input_tokens: 16_000, output_tokens: 600 },
            total_token_usage: { input_tokens: 130_000, cached_input_tokens: 61_000, output_tokens: 1000, reasoning_output_tokens: 300 },
          },
        },
      }),
    ];
    fs.writeFileSync(rollout, lines.join('\n') + '\n');
    const first = readRolloutTelemetry(rollout);
    assert.ok(first);
    assert.equal(first.contextTokens, 80_000);
    assert.equal(first.contextWindow, 200_000);
    assert.equal(first.contextPercent, 40);
    assert.equal(first.lastCacheHitRate, 20);
    assert.equal(first.cacheHitRate, 46.9);
    assert.equal(first.cacheDropWarning, true, 'drop from 90% to 20% within 2m with >=20k tokens should trigger cacheDropWarning');
    // Cached object returned when mtime & size unchanged
    const second = readRolloutTelemetry(rollout);
    assert.strictEqual(second, first);
    // Append stable high-cache sample -> invalidates cache and clears drop warning
    fs.appendFileSync(rollout, JSON.stringify({
      timestamp: new Date(t0 + 60_000).toISOString(),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          model_context_window: 200_000,
          last_token_usage: { input_tokens: 82_000, cached_input_tokens: 73_800, output_tokens: 200 },
          total_token_usage: { input_tokens: 212_000, cached_input_tokens: 134_800, output_tokens: 1200 },
        },
      },
    }) + '\n');
    const third = readRolloutTelemetry(rollout);
    assert.equal(third.lastCacheHitRate, 90);
    assert.equal(third.cacheDropWarning, false);

    // Append >100KB of non-token output at the tail (e.g., giant command log) -> progressive 512KB fallback still finds telemetry
    fs.appendFileSync(rollout, JSON.stringify({
      type: 'response_item',
      payload: { type: 'function_call_output', output: 'X'.repeat(120_000) },
    }) + '\n');
    const fourth = readRolloutTelemetry(rollout);
    assert.ok(fourth, 'progressive tail read must still find token_count beyond 64KB');
    assert.equal(fourth.contextTokens, 82_000);
    assert.equal(fourth.lastCacheHitRate, 90);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ConsoleDB validates and persists Wave 1 plugin-level UI preferences without touching ~/.codex', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wave4-prefs-'));
  const db = new ConsoleDB(tmp);
  try {
    const initial = db.getUiPrefs();
    assert.equal(initial.defaultModel, '');
    assert.equal(initial.defaultEffort, 'auto');
    assert.equal(initial.fastMode, false);
    assert.equal(initial.warmupMode, 'auto');
    assert.equal(initial.idleTimeoutSec, 180);
    assert.equal(initial.notifySound, false);
    assert.equal('autoSortNeedsAttention' in initial, false);

    const saved = db.setUiPrefs({
      defaultModel: 'gpt-5.4-codex',
      defaultEffort: 'xhigh',
      fastMode: true,
      warmupMode: 'symlink',
      idleTimeoutSec: 240,
      notifySound: true,
    });
    assert.equal(saved.defaultModel, 'gpt-5.4-codex');
    assert.equal(saved.defaultEffort, 'xhigh');
    assert.equal(saved.fastMode, true);
    assert.equal(saved.warmupMode, 'symlink');
    assert.equal(saved.idleTimeoutSec, 240);
    assert.equal(saved.notifySound, true);
    assert.throws(() => db.setUiPrefs({ autoSortNeedsAttention: false }), /Invalid UI preference/);
    for (const defaultEffort of ['ultra', 'persistent']) {
      db.setUiPrefs({ defaultEffort });
      assert.equal(db.getUiPrefs().defaultEffort, defaultEffort);
    }

    assert.throws(() => db.setUiPrefs({ defaultEffort: 'turbo' }), TypeError);
    assert.throws(() => db.setUiPrefs({ warmupMode: 'hardlink' }), TypeError);
    assert.throws(() => db.setUiPrefs({ idleTimeoutSec: -5 }), TypeError);
    assert.throws(() => db.setUiPrefs({ fastMode: 'yes' }), TypeError);
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('PluginUpdater defers hot reload when active managed operations exist', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wave4-upd-defer-'));
  const db = new ConsoleDB(path.join(tmp, 'data'));
  let mock;
  try {
    const configDir = path.join(tmp, 'cfg');
    const consoleDir = path.join(configDir, 'plugins', 'codex-console');
    fs.mkdirSync(path.join(consoleDir, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(consoleDir, 'node_modules', '@modelcontextprotocol', 'sdk'), { recursive: true });
    fs.mkdirSync(path.join(consoleDir, 'node_modules', 'zod'), { recursive: true });
    fs.writeFileSync(path.join(consoleDir, 'package.json'), JSON.stringify({ name: 'codex-console', version: '2.0.0' }));
    fs.writeFileSync(path.join(consoleDir, 'package-lock.json'), '{"lockfileVersion":3}');
    fs.writeFileSync(path.join(consoleDir, 'dist', 'app.html'), '<html>v2.0.0</html>');
    fs.writeFileSync(path.join(consoleDir, 'node_modules', '@modelcontextprotocol', 'sdk', 'package.json'), '{}');
    fs.writeFileSync(path.join(consoleDir, 'node_modules', 'zod', 'package.json'), '{}');

    const stage = path.join(tmp, 'stage');
    const pkgConsole = path.join(stage, 'antigravity-lead-codex-v2.1.0', 'plugins', 'codex-console');
    fs.mkdirSync(path.join(pkgConsole, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(pkgConsole, 'package.json'), JSON.stringify({ name: 'codex-console', version: '2.1.0' }));
    fs.writeFileSync(path.join(pkgConsole, 'package-lock.json'), '{"lockfileVersion":3}');
    fs.writeFileSync(path.join(pkgConsole, 'dist', 'app.html'), '<html>v2.1.0</html>');
    const assetName = 'antigravity-lead-codex-v2.1.0.tar.gz';
    execFileSync(resolveTarBin(), ['-czf', assetName, '-C', 'stage', 'antigravity-lead-codex-v2.1.0'], { cwd: tmp, windowsHide: true });
    const buf = fs.readFileSync(path.join(tmp, assetName));
    const sha = createHash('sha256').update(buf).digest('hex');

    mock = http.createServer((req, res) => {
      if (req.url.endsWith('/releases/latest')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          tag_name: 'v2.1.0',
          assets: [
            { name: assetName, browser_download_url: `http://127.0.0.1:${mock.address().port}/dl/${assetName}`, size: buf.length },
            { name: 'SHA256SUMS.txt', browser_download_url: `http://127.0.0.1:${mock.address().port}/dl/SHA256SUMS.txt`, size: 120 },
          ],
        }));
        return;
      }
      if (req.url.endsWith(assetName)) { res.writeHead(200); res.end(buf); return; }
      if (req.url.endsWith('SHA256SUMS.txt')) { res.writeHead(200); res.end(`${sha}  ${assetName}\n`); return; }
      res.writeHead(404); res.end();
    });
    await new Promise(r => mock.listen(0, '127.0.0.1', r));

    let hotReloadCalled = false;
    const updater = new PluginUpdater({
      pluginRoot: consoleDir,
      currentVersion: '2.0.0',
      consoleDb: db,
      apiBaseUrl: `http://127.0.0.1:${mock.address().port}`,
      configDir,
      hotReloadDelayMs: 5,
      hotReloadFn: async () => { hotReloadCalled = true; },
      getActiveOpsCount: () => 2,
    });
    const res = await updater.applyUpdate();
    assert.equal(res.updated, true);
    assert.equal(res.reloadDeferred, true);
    assert.equal(res.reloadTriggered, false);
    assert.equal(res.activeOpsCount, 2);
    assert.equal(res.updateInfo.reloadDeferred, true);
    await new Promise(r => setTimeout(r, 30));
    assert.equal(hotReloadCalled, false, 'hotReloadFn must NOT run while active ops exist');
  } finally {
    if (mock) await new Promise(r => mock.close(r));
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('persistent routing honors actual model capabilities across CLI, dispatch and live turns', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wave4-effort-'));
  const db = new ConsoleDB(path.join(tmp, 'data'));
  const previous = process.env.AGY_MODELS_CACHE_FILE;
  const cache = path.join(tmp, 'models.json');
  process.env.AGY_MODELS_CACHE_FILE = path.relative(process.cwd(), cache);
  t.after(() => {
    if (previous === undefined) delete process.env.AGY_MODELS_CACHE_FILE;
    else process.env.AGY_MODELS_CACHE_FILE = previous;
    clearCatalogCache();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const runner = new CodexRunner(db);
  assert.equal(buildExecEnv({ includeDispatchVars: true }).AGY_MODELS_CACHE_FILE, path.resolve(cache));
  db.setUiPrefs({ defaultEffort: 'persistent' });
  const bridge = new CodexAppServerBridge({ consoleDb: db });
  const connected = t.mock.method(bridge, 'ensureConnected', async () => {});
  const rpc = t.mock.method(bridge, '_sendRpc', async () => ({ threadId: 'test', turnId: 'turn' }));
  const launched = t.mock.method(runner, '_startManagedProcess', () => {});
  const args = { cwd: tmp, prompt: 'Edit', threadId: 'test', taskId: 'task' };
  const run = () => runner.spawnWorker(args);
  const resume = () => runner.sendMessage({ ...args, mode: 'dispatch_resume', message: 'Edit', allowDuplicate: true });
  const review = () => runner.startReview(args);
  const direct = () => runner.startCodexExec({ ...args, opType: 'exec_resume', mode: 'resume' });
  const live = () => bridge.startOrResumeInteractiveTurn(args);
  const flagship = { slug: 'gpt-6.3-astra', supported_reasoning_levels: ['high', 'max'] };
  const wide = { slug: 'gpt-6.2-sol', context_window: 500000, supported_reasoning_levels: ['max'] };
  const third = { slug: 'gpt-6.1-special', supported_reasoning_levels: [{ effort: 'persistent' }] };
  const unknown = { slug: 'gpt-6.0' };
  const setCatalog = models => fs.writeFileSync(cache, JSON.stringify({ models }));
  setCatalog([wide, flagship, { ...third, supported_reasoning_levels: [] },
    { ...third, slug: 'gpt-7', visibility: 'hide' }, { ...third, slug: 'gpt-8', supported_in_api: false }]);
  for (const action of [run, resume, review, direct, live]) {
    await assert.rejects(async () => action(), /No listed model supports persistent/);
  }
  assert.equal(launched.mock.callCount(), 0);
  assert.equal(connected.mock.callCount(), 0);
  setCatalog([{ slug: 'gpt-5', supported_efforts: ['persistent'] }, third, wide, flagship]);
  assert.throws(() => runner.spawnWorker({ ...args, model: wide.slug }), /does not support persistent/);
  for (const action of [run, resume, review, direct]) {
    await action();
    const argv = launched.mock.calls.at(-1).arguments[0].args;
    assert.equal(argv[argv.indexOf(action === direct ? '-m' : '--model') + 1], third.slug);
  }
  await live();
  assert.equal(rpc.mock.calls.at(-1).arguments[1].model, third.slug);
  assert.equal(rpc.mock.calls.at(-1).arguments[1].effort, 'persistent');
  setCatalog([{ slug: flagship.slug }, wide, third]);
  assert.equal(runner._resolveExecDefaults().model, third.slug);
  setCatalog([flagship, wide, unknown]);
  assert.equal(runner._resolveExecDefaults().model, unknown.slug);
  setCatalog([{ ...wide, supported_efforts: ['persistent'], supported_reasoning_levels: undefined }, flagship, third]);
  assert.equal(runner._resolveExecDefaults().model, wide.slug);
  setCatalog([flagship, wide].map(entry => ({ ...entry, supported_reasoning_levels: ['persistent'] })));
  assert.equal(runner._resolveExecDefaults().model, flagship.slug);
  assert.equal(runner._resolveExecDefaults({ dispatch: true }).model, '', 'dispatch retains difficulty-based selection');
  assert.equal(runner._resolveExecDefaults({ model: wide.slug, dispatch: true }).model, wide.slug);
  db.setUiPrefs({ defaultModel: wide.slug });
  assert.equal(runner._resolveExecDefaults().model, wide.slug);
  setCatalog([flagship, wide, third]);
  assert.equal(runner._resolveExecDefaults().model, third.slug);
  fs.unlinkSync(cache);
  assert.equal(runner._resolveExecDefaults().model, 'gpt-6.3-astra');
  assert.equal(runner._resolveExecDefaults({ model: 'custom' }).model, 'custom');
});

test('CodexRunner forwards plugin defaults, rescue preset, and adversarial review flags', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wave4-runner-'));
  const db = new ConsoleDB(path.join(tmp, 'data'));
  const prevDispatch = process.env.AGY_DISPATCH_SCRIPT;
  const prevCodex = process.env.CODEX_BIN;
  const prevCache = process.env.AGY_MODELS_CACHE_FILE;
  try {
    const fakeDispatch = path.join(tmp, 'fake_dispatch.py');
    fs.writeFileSync(fakeDispatch, [
      'import json, pathlib, sys',
      'args = sys.argv[1:]',
      'payload = {"args": args, "session_id": "s-1", "report": {"status": "completed", "summary": "ok"}}',
      'if "--result-file" in args:',
      '    pathlib.Path(args[args.index("--result-file") + 1]).write_text(json.dumps(payload), encoding="utf-8")',
      'print(json.dumps(payload))',
    ].join('\n'));
    const fakeCodex = path.join(tmp, process.platform === 'win32' ? 'fake-codex.mjs' : 'fake-codex');
    fs.writeFileSync(fakeCodex, (process.platform === 'win32' ? '' : '#!/usr/bin/env node\n') +
      'import fs from "node:fs"; const a = process.argv.slice(2); const i = a.indexOf("-o"); if (i>=0) fs.writeFileSync(a[i+1], JSON.stringify(a)); else console.log(JSON.stringify(a));',
      { mode: 0o755 });
    process.env.AGY_DISPATCH_SCRIPT = fakeDispatch;
    process.env.CODEX_BIN = fakeCodex;
    process.env.AGY_MODELS_CACHE_FILE = path.join(tmp, 'models.json');

    db.setUiPrefs({ defaultModel: 'gpt-5.4-codex', defaultEffort: 'xhigh', fastMode: true, warmupMode: 'symlink', idleTimeoutSec: 90 });
    const runner = new CodexRunner(db);
    const waitOp = async (op) => {
      for (let i = 0; i < 240 && db.getOp(op.id).status === 'running'; i++) {
        await new Promise(r => setTimeout(r, 25));
      }
      return db.getOp(op.id);
    };

    // 1. spawnWorker inherits plugin defaults and applies rescue preset
    const spawnOp = await waitOp(runner.spawnWorker({ cwd: tmp, prompt: 'Fix build', preset: 'rescue' }));
    assert.equal(spawnOp.status, 'succeeded', spawnOp.errorText);
    const spawnOut = JSON.parse(spawnOp.outputText);
    assert.equal(spawnOut.args[spawnOut.args.indexOf('--model') + 1], 'gpt-5.4-codex');
    assert.equal(spawnOut.args[spawnOut.args.indexOf('--effort') + 1], 'xhigh');
    assert.equal(spawnOut.args[spawnOut.args.indexOf('--service-tier') + 1], 'fast');
    assert.equal(spawnOut.args[spawnOut.args.indexOf('--warmup-mode') + 1], 'symlink');
    assert.equal(spawnOut.args[spawnOut.args.indexOf('--idle-timeout') + 1], '90');
    assert.match(spawnOut.args[spawnOut.args.indexOf('--prompt') + 1], /Rescue a stalled engineering task/);

    // 2. startReview with mode: 'adversarial' passes --adversarial and tier/effort
    const revOp = await waitOp(runner.startReview({ threadId: 'th-1', taskId: 't-1', cwd: tmp, mode: 'adversarial' }));
    assert.equal(revOp.status, 'succeeded', revOp.errorText);
    assert.equal(revOp.mode, 'read-only/adversarial');
    const revOut = JSON.parse(revOp.outputText);
    assert.ok(revOut.args.includes('--adversarial'));
    assert.equal(revOut.args[revOut.args.indexOf('--service-tier') + 1], 'fast');

    // 3. startCodexExec inherits model, effort, priority tier
    const execOp = await waitOp(runner.startCodexExec({ threadId: 'th-1', prompt: 'Check', cwd: tmp, opType: 'exec_resume', mode: 'resume' }));
    assert.equal(execOp.status, 'succeeded', execOp.errorText);
    const execArgs = JSON.parse(execOp.outputText);
    assert.equal(execArgs[execArgs.indexOf('-m') + 1], 'gpt-5.4-codex');
    assert.ok(execArgs.includes('model_reasoning_effort="xhigh"'));
    assert.ok(execArgs.includes('service_tier="priority"'));

    db.setUiPrefs({ defaultModel: 'gpt-6.3-astra', defaultEffort: 'persistent' });
    const persistent = await waitOp(runner.spawnWorker({ cwd: tmp, prompt: 'Build' }));
    assert.equal(persistent.status, 'succeeded', persistent.errorText);
    const { args } = JSON.parse(persistent.outputText);
    assert.equal(args[args.indexOf('--effort') + 1], 'persistent');
    const auto = await waitOp(runner.spawnWorker({ cwd: tmp, prompt: 'Edit', effort: 'auto' }));
    assert.equal(auto.status, 'succeeded', auto.errorText);
    assert.ok(!JSON.parse(auto.outputText).args.includes('--effort'));
  } finally {
    if (prevDispatch === undefined) delete process.env.AGY_DISPATCH_SCRIPT; else process.env.AGY_DISPATCH_SCRIPT = prevDispatch;
    if (prevCodex === undefined) delete process.env.CODEX_BIN; else process.env.CODEX_BIN = prevCodex;
    if (prevCache === undefined) delete process.env.AGY_MODELS_CACHE_FILE; else process.env.AGY_MODELS_CACHE_FILE = prevCache;
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('cleanWorktree exempts warmup.json paths from WORKTREE_DIRTY and detaches symlinks without deleting main repo deps', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wave4-clean-warm-')));
  const repo = path.join(tmp, 'repo');
  const stateDir = path.join(tmp, 'dispatch');
  const taskId = 'warm-clean';
  const branch = 'agy-worker/' + taskId;
  const wt = path.join(stateDir, 'worktrees', 'repo', taskId);
  const runDir = path.join(stateDir, 'runs', taskId);
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true }).trim();
  try {
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'config', 'user.email', 'test@example.invalid');
    git(repo, 'config', 'commit.gpgsign', 'false');
    git(repo, 'config', 'core.autocrlf', 'false');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'hi\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'init');
    const baseSha = git(repo, 'rev-parse', 'HEAD');
    // Main repo has real node_modules
    fs.mkdirSync(path.join(repo, 'node_modules', 'dep'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'node_modules', 'dep', 'keep.txt'), 'sacred');
    git(repo, 'worktree', 'add', '-b', branch, wt);
    // Warm symlink inside worktree + warmup.json manifest
    fs.symlinkSync(path.join(repo, 'node_modules'), path.join(wt, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    fs.writeFileSync(path.join(runDir, 'warmup.json'), JSON.stringify({
      mode: 'symlink',
      warmed: [{ path: 'node_modules', strategy: process.platform === 'win32' ? 'junction' : 'symlink' }],
      skipped: [],
    }));
    const record = {
      task_id: taskId, session_id: 'th-warm', branch, backend: 'codex',
      worktree_path: wt, repo_root: repo, workdir: wt, original_cwd: repo,
      run_dir: runDir, isolation: 'worktree', status: 'completed', base_sha: baseSha,
    };
    const stateFile = path.join(stateDir, 'state.json');
    fs.writeFileSync(stateFile, JSON.stringify({ tasks: { [taskId]: record } }));

    const tools = new Map();
    const fakeStore = {
      dispatchFile: stateFile,
      _loadDispatchTasks: () => [record],
      resolveThread: () => ({ task: null }),
    };
    const fakeRunner = { activeOps: new Map(), pythonBin: null };
    registerConsoleActions(
      { registerTool: (name, _cfg, handler) => tools.set(name, handler) },
      { store: fakeStore, runner: fakeRunner, consoleDb: {}, guarded: fn => fn, ok: (_t, data) => data, meta: {} },
    );

    const res = await tools.get('console_clean_worktree')({ threadId: 'th-warm' });
    assert.equal(res.cleaned, true, 'worktree with ONLY warmed node_modules symlink must clean without WORKTREE_DIRTY');
    assert.equal(fs.existsSync(wt), false);
    assert.equal(fs.readFileSync(path.join(repo, 'node_modules', 'dep', 'keep.txt'), 'utf8'), 'sacred', 'main repo node_modules must stay untouched');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
