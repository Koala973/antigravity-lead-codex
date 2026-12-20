import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const consoleDir = 'plugins/codex-console';
const routerDir = 'plugins/codex-auto-router';
const skillDir = 'skills/multi-agent-dispatch';
const components = [consoleDir, routerDir, skillDir];

function fixture(t, existing = components) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alc-install-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const config = path.join(root, 'existing config');
  const source = path.join(root, 'source');
  fs.mkdirSync(path.join(source, 'scripts'), { recursive: true });
  for (const file of ['install.mjs', 'install.sh']) {
    fs.copyFileSync(new URL('../scripts/' + file, import.meta.url), path.join(source, 'scripts', file));
  }
  for (const dir of components) {
    fs.mkdirSync(path.join(source, dir), { recursive: true });
    fs.writeFileSync(path.join(source, dir, 'new'), dir);
  }
  for (const dir of existing) {
    fs.mkdirSync(path.join(config, dir), { recursive: true });
    fs.writeFileSync(path.join(config, dir, 'original'), dir);
  }

  // A dependency-free package exercises real npm ci and build failures offline.
  const plugin = path.join(source, consoleDir);
  fs.mkdirSync(path.join(plugin, 'dist'));
  fs.writeFileSync(path.join(plugin, 'dist', 'app.html'), 'prebuilt');
  fs.writeFileSync(path.join(plugin, 'package.json'), JSON.stringify({
    name: 'install-test',
    scripts: { 'build:ui': 'node build.cjs' },
  }));
  fs.writeFileSync(path.join(plugin, 'package-lock.json'), JSON.stringify({
    lockfileVersion: 3, packages: { '': { name: 'install-test' } },
  }));
  fs.writeFileSync(path.join(plugin, 'build.cjs'), `
    const fs = require('node:fs');
    const path = require('node:path');
    for (const dir of ${JSON.stringify(components)}) {
      const original = path.join(process.env.GEMINI_CONFIG_DIR, dir, 'original');
      if (fs.readFileSync(original, 'utf8') !== dir) throw Error('live directory changed');
    }
    fs.writeFileSync('dist/app.html', 'partial build');
    throw Error('injected build failure');
  `);

  function install(args, { shell = false, piped = false, preload, env = {} } = {}) {
    const command = shell || piped ? 'bash' : process.execPath;
    const script = piped ? ['-s', '--'] : [shell ? 'scripts/install.sh' : 'scripts/install.mjs'];
    const flags = preload ? ['--require', preload] : [];
    const result = spawnSync(command, [...flags, ...script, ...args, '--yes'], {
      cwd: source, encoding: 'utf8', timeout: 60000,
      input: piped ? fs.readFileSync(path.join(source, 'scripts/install.sh')) : undefined,
      env: {
        ...process.env, GEMINI_CONFIG_DIR: config, ANTIGRAVITY_CSRF_TOKEN: '',
        CODEX_CONSOLE_NODE_BIN: process.execPath, npm_config_offline: 'true',
        npm_config_cache: path.join(root, 'cache'), ALC_SOURCE_DIR: '', ALC_REF: '', ...env,
      },
    });
    assert.ifError(result.error);
    return result;
  }

  function checkContents(updated = []) {
    assert.ok(!fs.existsSync(path.join(config, '.alc-install.lock')));
    const expected = [...new Set([...existing, ...updated])];
    for (const parent of ['plugins', 'skills']) {
      const names = expected.filter(dir => dir.startsWith(parent + '/')).map(dir => path.basename(dir));
      assert.deepEqual(fs.readdirSync(path.join(config, parent)).sort(), names.sort());
    }
    for (const dir of expected) {
      const dest = path.join(config, dir);
      const changed = updated.includes(dir);
      assert.equal(fs.readFileSync(path.join(dest, changed ? 'new' : 'original'), 'utf8'), dir);
      if (changed) assert.ok(!fs.existsSync(path.join(dest, 'original')));
      else assert.deepEqual(fs.readdirSync(dest), ['original']);
    }
  }
  return { root, config, source, plugin, install, checkContents };
}

test('failed npm ci leaves the installed suite intact', t => {
  const { plugin, install, checkContents } = fixture(t);
  fs.unlinkSync(path.join(plugin, 'package-lock.json'));
  const result = install(['--no-build']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /npm ci --omit=dev .* exited with code/);
  checkContents();
});

test('a failed UI build never writes into the live directory', t => {
  const { install, checkContents } = fixture(t);
  const result = install(['--all'], { shell: process.platform !== 'win32' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /injected build failure/);
  assert.match(result.stderr, /npm run build:ui exited with code/);
  checkContents();
});

function failSkillRename(root, { persistent = false } = {}) {
  const preload = path.join(root, 'fail-rename.cjs');
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    const path = require('node:path');
    const rename = fs.renameSync;
    const skill = path.join(process.env.GEMINI_CONFIG_DIR, '${skillDir}');
    let failed = false;
    fs.renameSync = (from, to) => {
      const lock = path.join(process.env.GEMINI_CONFIG_DIR, '.alc-install.lock', 'pid-' + process.pid);
      if (!fs.existsSync(lock)) throw Error('missing lock during replacement or rollback');
      if (to === skill && (!failed || ${persistent})) {
        failed = true;
        if (!fs.existsSync(path.join(process.env.GEMINI_CONFIG_DIR, '${routerDir}', 'new'))) {
          throw Error('router not installed');
        }
        throw Error('injected rename failure');
      }
      return rename(from, to);
    };
  `);
  return preload;
}

for (const existing of [components, [consoleDir, skillDir]]) {
  test('failed skill replacement restores ' + existing.join(', '), t => {
    const { root, install, checkContents } = fixture(t, existing);
    const result = install(['--all', '--no-build'], { preload: failSkillRename(root) });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /injected rename failure/);
    checkContents();
  });
}

test('blocked restore preserves the backup and continues rolling back other components', t => {
  const { root, config, install } = fixture(t);
  const preload = failSkillRename(root, { persistent: true });
  const result = install(['--all', '--no-build'], { preload });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Rollback failed/);
  const backup = result.stderr.match(/Original installation preserved at (.+)/)?.[1];
  assert.ok(backup);
  assert.equal(fs.readFileSync(path.join(backup, 'original'), 'utf8'), skillDir);
  assert.deepEqual(fs.readdirSync(path.dirname(backup)), [path.basename(backup)]);
  for (const dir of [consoleDir, routerDir]) {
    assert.equal(fs.readFileSync(path.join(config, dir, 'original'), 'utf8'), dir);
  }
});

test('successful reinstalls remove obsolete files and backups only for selected components', t => {
  const { install, checkContents } = fixture(t);
  for (const mode of ['--console-only', '--all']) {
    const result = install([mode, '--no-build']);
    assert.equal(result.status, 0, result.stderr);
    checkContents(mode === '--all' ? components : [consoleDir]);
  }
});

test('ALC_SOURCE_DIR selects the payload independently of the installer', t => {
  const { root, source, config, install, checkContents } = fixture(t);
  const archive = path.join(root, 'legacy source');
  fs.cpSync(path.join(source, consoleDir), path.join(archive, consoleDir), { recursive: true });
  fs.writeFileSync(path.join(archive, consoleDir, 'dist/app.html'), 'legacy');
  const result = install(['--console-only', '--no-build'], { env: { ALC_SOURCE_DIR: archive } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(config, consoleDir, 'dist/app.html'), 'utf8'), 'legacy');
  checkContents([consoleDir]);
});

const unix = { skip: process.platform === 'win32' };

function mockDownloads({ root, source }, { missingPlugin = false, oldInstaller = false } = {}) {
  const archive = path.join(root, 'legacy');
  fs.mkdirSync(archive);
  if (!missingPlugin) {
    fs.cpSync(path.join(source, consoleDir), path.join(archive, consoleDir), { recursive: true });
    fs.writeFileSync(path.join(archive, consoleDir, 'dist/app.html'), 'archived UI');
  }
  if (oldInstaller) {
    fs.mkdirSync(path.join(archive, 'scripts'));
    fs.writeFileSync(path.join(archive, 'scripts/install.mjs'), 'throw Error("unsafe old installer");');
  }
  execFileSync('tar', ['-czf', 'legacy.tar.gz', 'legacy'], { cwd: root });
  const bashEnv = path.join(root, 'mock-downloads.sh');
  fs.writeFileSync(bashEnv, `
    curl() {
      case "$2" in
        https://github.com/example/suite/archive/refs/tags/v1.tar.gz) cat "$FIXTURE/legacy.tar.gz" ;;
        https://raw.githubusercontent.com/example/suite/main/scripts/install.mjs)
          touch "$FIXTURE/downloaded-main"
          cat "$FIXTURE/source/scripts/install.mjs" ;;
        *) echo "Unexpected download $2" >&2; return 1 ;;
      esac
    }
  `);
  return { BASH_ENV: bashEnv, FIXTURE: root, ALC_REPO_OWNER: 'example', ALC_REPO_NAME: 'suite' };
}

for (const piped of [false, true]) {
  test(`--ref uses the ${piped ? 'main' : 'local'} installer for a legacy archive`, unix, t => {
    const f = fixture(t);
    const env = mockDownloads(f, { oldInstaller: !piped });
    const result = f.install(['--ref', 'v1', '--console-only', '--no-build'], { shell: true, piped, env });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(path.join(f.root, 'downloaded-main')), piped);
    assert.equal(fs.readFileSync(path.join(f.config, consoleDir, 'dist/app.html'), 'utf8'), 'archived UI');
    f.checkContents([consoleDir]);
  });
}

test('archives without the console are rejected before fetching or running the installer', unix, t => {
  const f = fixture(t);
  const env = mockDownloads(f, { missingPlugin: true });
  const result = f.install(['--ref', 'v1'], { piped: true, env });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /v1.*missing plugins\/codex-console/);
  assert.ok(!fs.existsSync(path.join(f.root, 'downloaded-main')));
  f.checkContents();
});

test('the config lock rejects competing installs and uninstalls without deleting a live owner', t => {
  const { config, install, checkContents } = fixture(t);
  const lock = path.join(config, '.alc-install.lock');
  fs.mkdirSync(lock);
  const marker = 'pid-' + process.pid;
  fs.writeFileSync(path.join(lock, marker), '');
  for (const args of [['--console-only', '--no-build'], ['--uninstall']]) {
    const result = install(args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Installation already in progress/);
    assert.deepEqual(fs.readdirSync(lock), [marker]);
  }
  if (process.platform !== 'win32') {
    const result = install(['--uninstall'], { shell: true });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Cannot acquire installation lock/);
    assert.deepEqual(fs.readdirSync(lock), [marker]);
  }
  fs.unlinkSync(path.join(lock, marker));
  fs.rmdirSync(lock);
  checkContents();
});

test('a build blocks a second installer only in the same config directory', t => {
  const { root, source, plugin, install, checkContents } = fixture(t);
  const other = path.join(root, 'second config');
  fs.writeFileSync(path.join(plugin, 'build.cjs'), `
    const assert = require('node:assert/strict');
    const { spawnSync } = require('node:child_process');
    function run(config) {
      return spawnSync(process.execPath, [${JSON.stringify(path.join(source, 'scripts/install.mjs'))},
        '--console-only', '--no-build'], {
          encoding: 'utf8', env: { ...process.env, GEMINI_CONFIG_DIR: config }
        });
    }
    const blocked = run(process.env.GEMINI_CONFIG_DIR);
    assert.equal(blocked.status, 1);
    assert.match(blocked.stderr, /Installation already in progress/);
    const independent = run(${JSON.stringify(other)});
    assert.equal(independent.status, 0, independent.stderr);
  `);
  const result = install(['--all']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(path.join(other, consoleDir, 'new')));
  assert.ok(!fs.existsSync(path.join(other, '.alc-install.lock')));
  checkContents(components);
});

test('a dead owner is replaced and the lock is released after a failed build', t => {
  const { config, install, checkContents } = fixture(t);
  const lock = path.join(config, '.alc-install.lock');
  const exited = spawnSync(process.execPath, ['-e', '']);
  assert.equal(exited.status, 0);
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'pid-' + exited.pid), '');
  const failed = install(['--all']);
  assert.match(failed.stderr, /injected build failure/);
  assert.equal(failed.status, 1);
  checkContents();
  const retry = install(['--all', '--no-build']);
  assert.equal(retry.status, 0, retry.stderr);
  checkContents(components);
});

test('Unix full install requires python3 even when python is available', unix, t => {
  const { root, install, checkContents } = fixture(t);
  const preload = path.join(root, 'python-only.cjs');
  fs.writeFileSync(preload, `
    const child = require('node:child_process');
    const spawn = child.spawnSync;
    child.spawnSync = (bin, ...args) => {
      if (bin === 'python3') return { error: new Error('missing python3') };
      if (bin === 'python') return { status: 0, stdout: '3.12.0' };
      return spawn(bin, ...args);
    };
    require('node:module').syncBuiltinESMExports();
  `);
  const result = install(['--all', '--no-build'], { preload });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /python3 >= 3\.10 is required/);
  checkContents();
  const consoleOnly = install(['--console-only', '--no-build'], { preload });
  assert.equal(consoleOnly.status, 0, consoleOnly.stderr);
  checkContents([consoleDir]);
});
