#!/usr/bin/env node
/**
 * Cross-platform installer for Antigravity-Lead-Codex (Windows / macOS / Linux).
 * Wrapped by scripts/install.sh and scripts/install.ps1 and runnable directly via `node scripts/install.mjs`.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SOURCE_DIR = path.resolve(process.env.ALC_SOURCE_DIR || path.join(__dirname, '..'));
const IS_WIN = process.platform === 'win32';

function parseArgs(argv) {
  let mode = 'all';
  let skipUiBuild = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--all') mode = 'all';
    else if (arg === '--console-only') mode = 'console-only';
    else if (arg === '--uninstall') mode = 'uninstall';
    else if (arg === '--no-build') skipUiBuild = true;
    else if (arg === '-y' || arg === '--yes') { /* non-interactive by default */ }
    else if (arg === '-h' || arg === '--help') {
      console.log(`Usage: install.mjs [OPTIONS]

Set ALC_SOURCE_DIR to install from a separate source tree.

Options:
  --all             Install full suite: codex-console + codex-auto-router + multi-agent-dispatch (default)
  --console-only    Install only the Antigravity Lead Codex side-pane MCP App plugin
  --uninstall       Remove installed Antigravity-Lead-Codex plugins and skill (keeps SQLite data)
  --no-build        Skip Vite UI rebuild by reusing prebuilt dist/app.html (still installs prod Node deps via npm ci --omit=dev; requires npm access)
  -y, --yes         Non-interactive mode
  -h, --help        Show this help message`);
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { mode, skipUiBuild };
}

function log(msg) { console.log(`[antigravity-lead-codex] ${msg}`); }
function ok(msg) { console.log(`[OK] ${msg}`); }
function warn(msg) { console.log(`[WARN] ${msg}`); }
function err(msg) { console.error(`[ERR] ${msg}`); }

function checkNodeSqlite() {
  const m = process.versions.node.match(/^(\d+)\.(\d+)\./);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  if (major < 22 || (major === 22 && minor < 5)) return false;
  const flags = major === 22 && minor < 13 ? ['--no-warnings', '--experimental-sqlite'] : ['--no-warnings'];
  const probe = spawnSync(process.execPath, [...flags, '-e', "require('node:sqlite')"], {
    stdio: 'ignore',
    windowsHide: true,
  });
  return !probe.error && probe.status === 0;
}

function findPython() {
  const candidates = IS_WIN ? [['python', []], ['py', ['-3']], ['python3', []]] : [['python3', []]];
  for (const [bin, prefix] of candidates) {
    const res = spawnSync(bin, [...prefix, '-c', 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}"); raise SystemExit(0 if sys.version_info >= (3, 10) else 1)'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (!res.error && res.status === 0) return { bin, version: (res.stdout || '').trim() };
  }
  return null;
}

function runNpm(args, cwd) {
  const npmBin = IS_WIN ? 'npm.cmd' : 'npm';
  const res = IS_WIN
    ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', npmBin, ...args], { cwd, stdio: 'inherit', windowsHide: true })
    : spawnSync(npmBin, args, { cwd, stdio: 'inherit' });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`npm ${args.join(' ')} exited with code ${res.status}`);
}

function resolveRealNodeBin(nodeBin) {
  try {
    return fs.realpathSync(nodeBin);
  } catch {
    return nodeBin;
  }
}

function buildAugmentedPath(nodeBin) {
  const sep = path.delimiter;
  const home = os.homedir();
  const realNodeBin = resolveRealNodeBin(nodeBin);
  const preferred = IS_WIN
    ? [path.dirname(realNodeBin), path.dirname(nodeBin)]
    : [
        path.dirname(realNodeBin),
        path.dirname(nodeBin),
        path.join(home, '.local', 'bin'),
        path.join(home, '.npm-global', 'bin'),
        path.join(home, '.volta', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin',
        '/usr/bin',
        '/bin',
      ];
  const existing = (process.env.PATH || '').split(sep).filter(Boolean);
  const seen = new Set();
  const merged = [];
  for (const dir of [...preferred, ...existing]) {
    const key = IS_WIN ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(dir);
  }
  return merged.join(sep);
}

function pinInstalledPluginRuntime({ consoleDest, routerDest, nodeBin }) {
  const realNode = resolveRealNodeBin(nodeBin);
  const mcpPath = path.join(consoleDest, 'mcp_config.json');
  if (fs.existsSync(mcpPath)) {
    const mcpCfg = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
    const entry = mcpCfg?.mcpServers?.codex_console;
    if (entry && typeof entry === 'object') {
      entry.command = realNode;
      entry.env = { ...(entry.env || {}), PATH: buildAugmentedPath(nodeBin) };
      fs.writeFileSync(mcpPath, JSON.stringify(mcpCfg, null, 2) + '\n');
    }
  }
  if (routerDest) {
    const hooksPath = path.join(routerDest, 'hooks.json');
    if (fs.existsSync(hooksPath)) {
      const hooksCfg = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
      const hookList = hooksCfg?.['allow-multi-agent-dispatch']?.PreToolUse?.[0]?.hooks;
      if (Array.isArray(hookList) && hookList[0]) {
        hookList[0].command = `"${realNode}" "\${PLUGIN_ROOT}/hooks/run_hook.mjs"`;
        fs.writeFileSync(hooksPath, JSON.stringify(hooksCfg, null, 2) + '\n');
      }
    }
  }
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

function withInstallLock(configDir, action) {
  fs.mkdirSync(configDir, { recursive: true });
  const lock = path.join(configDir, '.alc-install.lock');
  const marker = path.join(lock, `pid-${process.pid}`);
  let staleMarker;
  try {
    fs.mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST' || !fs.lstatSync(lock).isDirectory()) throw error;
    const entries = fs.readdirSync(lock);
    const owner = entries.length === 1 && /^pid-([1-9]\d*)$/.exec(entries[0]);
    if (!owner) throw new Error(`Cannot verify installation lock owner at ${lock}.`);
    const pid = Number(owner[1]);
    if (isProcessAlive(pid)) {
      throw new Error(`Installation already in progress for ${configDir} (PID ${pid}).`);
    }
    staleMarker = path.join(lock, entries[0]);
  }
  if (staleMarker) {
    // Only one contender can rename this specific dead owner's marker.
    fs.renameSync(staleMarker, marker);
  } else {
    try {
      fs.writeFileSync(marker, '', { flag: 'wx' });
    } catch (error) {
      fs.rmdirSync(lock);
      throw error;
    }
  }
  try {
    return action();
  } finally {
    fs.unlinkSync(marker);
    fs.rmdirSync(lock);
  }
}

function installComponents(configDir, mode, skipUiBuild) {
  const components = [];

  function stage(group, name, executables) {
    const parent = path.join(configDir, group);
    const source = path.join(SOURCE_DIR, group, name);
    const dest = path.join(parent, name);
    fs.mkdirSync(parent, { recursive: true });
    // Keep both renames on the target filesystem, even when skills is a mount.
    const temp = fs.mkdtempSync(path.join(parent, '.alc-'));
    const staged = path.join(temp, 'new');
    components.push({ temp, staged, dest, backup: path.join(temp, 'old') });
    log(`Preparing ${name} for ${dest}`);
    const modules = path.join(source, 'node_modules');
    fs.cpSync(source, staged, { recursive: true, verbatimSymlinks: true, filter: src => src !== modules });
    if (!IS_WIN) {
      for (const rel of executables) {
        const file = path.join(staged, rel);
        if (fs.existsSync(file)) fs.chmodSync(file, 0o755);
      }
    }
    return staged;
  }

  try {
    const consoleDest = stage('plugins', 'codex-console', ['bin/run-server.sh', 'bin/boot.mjs']);
    let routerDest;
    if (mode === 'all') {
      routerDest = stage('plugins', 'codex-auto-router', ['hooks/allow_dispatch.py', 'hooks/run_hook.mjs']);
      stage('skills', 'multi-agent-dispatch', ['scripts/dispatch.py']);
    }

    if (skipUiBuild && fs.existsSync(path.join(consoleDest, 'dist', 'app.html'))) {
      log('Installing production Node.js dependencies for codex-console (npm ci --omit=dev; reusing prebuilt dist/app.html)...');
      runNpm(['ci', '--omit=dev', '--no-audit', '--no-fund'], consoleDest);
    } else {
      log('Installing Node.js dependencies and building codex-console UI...');
      runNpm(['ci', '--no-audit', '--no-fund'], consoleDest);
      runNpm(['run', 'build:ui'], consoleDest);
    }
    pinInstalledPluginRuntime({ consoleDest, routerDest, nodeBin: process.execPath });

    for (const item of components) {
      if (fs.lstatSync(item.dest, { throwIfNoEntry: false })) {
        fs.renameSync(item.dest, item.backup);
        item.backedUp = true;
      }
      fs.renameSync(item.staged, item.dest);
      item.installed = true;
    }
  } catch (error) {
    for (const item of components.reverse()) {
      try {
        if (item.installed) fs.renameSync(item.dest, item.staged);
        if (item.backedUp) fs.renameSync(item.backup, item.dest);
      } catch (rollbackError) {
        item.keepBackup = item.backedUp;
        err(`Rollback failed for ${item.dest}: ${rollbackError.message}`);
        if (item.keepBackup) err(`Original installation preserved at ${item.backup}`);
      }
    }
    throw error;
  } finally {
    for (const item of components) {
      const cleanup = item.keepBackup ? item.staged : item.temp;
      try {
        fs.rmSync(cleanup, { recursive: true, force: true, maxRetries: 3 });
      } catch (error) {
        warn(`Could not clean up ${cleanup}: ${error.message}`);
      }
    }
  }
  for (const item of components) ok(`${path.basename(item.dest)} installed.`);
}

async function main() {
  const { mode, skipUiBuild } = parseArgs(process.argv.slice(2));
  const geminiConfigDir = process.env.GEMINI_CONFIG_DIR || path.join(os.homedir(), '.gemini', 'config');
  const pluginsDir = path.join(geminiConfigDir, 'plugins');
  const skillsDir = path.join(geminiConfigDir, 'skills');

  if (mode === 'uninstall') {
    return withInstallLock(geminiConfigDir, () => {
      log(`Removing installed plugins and skill from ${geminiConfigDir} ...`);
      fs.rmSync(path.join(pluginsDir, 'codex-console'), { recursive: true, force: true });
      fs.rmSync(path.join(pluginsDir, 'codex-auto-router'), { recursive: true, force: true });
      fs.rmSync(path.join(skillsDir, 'multi-agent-dispatch'), { recursive: true, force: true });
      ok('Uninstalled plugins & skill. Persistent SQLite data under plugin_data/codex-console was preserved.');
    });
  }

  if (!fs.statSync(path.join(SOURCE_DIR, 'plugins', 'codex-console'), { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Cannot install from ${SOURCE_DIR}: missing plugins/codex-console. Select a newer ref.`);
  }

  if (!checkNodeSqlite()) {
    err(`Node.js >= 22.5 (with built-in node:sqlite) is required; found ${process.version}.`);
    err('Install Node 22+ (e.g. winget install OpenJS.NodeJS.LTS / brew install node@22 / nvm install 22) and re-run.');
    process.exit(1);
  }
  ok(`Node.js verified: ${process.version} (${process.execPath})`);
  process.env.PATH = [path.dirname(process.execPath), process.env.PATH].filter(Boolean).join(path.delimiter);

  if (mode === 'all') {
    const py = findPython();
    if (!py) {
      err(`${IS_WIN ? 'Python' : 'python3'} >= 3.10 is required for --all mode. Re-run with --console-only or install Python 3.10+.`);
      process.exit(1);
    }
    ok(`Python verified: ${py.version} (${py.bin})`);
    const gitCheck = spawnSync('git', ['-c', 'core.fsmonitor=false', '--version'], { encoding: 'utf8', windowsHide: true });
    if (gitCheck.error || gitCheck.status !== 0) {
      err('git is required for isolated Worktree dispatch.');
      process.exit(1);
    }
    ok(`Git verified: ${(gitCheck.stdout || '').trim()}`);
  }

  const codexProbe = IS_WIN
    ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'codex', '--version'], { stdio: 'ignore', windowsHide: true })
    : spawnSync('codex', ['--version'], { stdio: 'ignore' });
  if (!codexProbe.error && codexProbe.status === 0) {
    ok('Codex CLI detected.');
  } else {
    warn('Codex CLI binary not detected in PATH yet. Install @openai/codex or ChatGPT Desktop before dispatching tasks.');
  }

  withInstallLock(geminiConfigDir, () => installComponents(geminiConfigDir, mode, skipUiBuild));

  // Hot-reload Antigravity MCP server using in-process fetch (CSRF token never exposed in process argv)
  if (process.env.ANTIGRAVITY_CSRF_TOKEN) {
    const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS || 'localhost:5387';
    try {
      const resp = await fetch(`http://${lsAddr}/exa.language_server_pb.LanguageServerService/RefreshMcpServers`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-codeium-csrf-token': process.env.ANTIGRAVITY_CSRF_TOKEN,
        },
        body: JSON.stringify({ serverName: 'codex-console_codex_console' }),
        signal: AbortSignal.timeout(3000),
      });
      if (resp.ok) ok('Triggered live Antigravity MCP hot-reload.');
    } catch {
      // ignore if language server is not listening
    }
  }

  console.log('');
  ok("Installation complete! Open Antigravity -> click '+' in the right side pane -> select 'Antigravity Lead Codex'.");
  console.log(`Run diagnostics anytime with: node "${path.join(SOURCE_DIR, 'scripts', 'doctor.mjs')}"`);
}

main().catch(e => {
  err(e.message || String(e));
  process.exit(1);
});
