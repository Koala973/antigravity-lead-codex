#!/usr/bin/env node
/**
 * Cross-platform installer for Antigravity-Lead-Codex (Windows / macOS / Linux).
 * Wrapped by scripts/install.ps1 on Windows and runnable directly via `node scripts/install.mjs`.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SOURCE_DIR = path.resolve(__dirname, '..');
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
  const candidates = IS_WIN ? [['python', []], ['py', ['-3']], ['python3', []]] : [['python3', []], ['python', []]];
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

function copyDirClean(src, dest, { excludeNames = new Set() } = {}) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (excludeNames.has(entry.name)) continue;
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      fs.rmSync(to, { recursive: true, force: true });
      fs.cpSync(from, to, { recursive: true });
    } else {
      fs.copyFileSync(from, to);
    }
  }
}

async function main() {
  const { mode, skipUiBuild } = parseArgs(process.argv.slice(2));
  const geminiConfigDir = process.env.GEMINI_CONFIG_DIR || path.join(os.homedir(), '.gemini', 'config');
  const pluginsDir = path.join(geminiConfigDir, 'plugins');
  const skillsDir = path.join(geminiConfigDir, 'skills');

  if (mode === 'uninstall') {
    log(`Removing installed plugins and skill from ${geminiConfigDir} ...`);
    fs.rmSync(path.join(pluginsDir, 'codex-console'), { recursive: true, force: true });
    fs.rmSync(path.join(pluginsDir, 'codex-auto-router'), { recursive: true, force: true });
    fs.rmSync(path.join(skillsDir, 'multi-agent-dispatch'), { recursive: true, force: true });
    ok('Uninstalled plugins & skill. Persistent SQLite data under plugin_data/codex-console was preserved.');
    return;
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
      err('Python >= 3.10 is required for --all mode. Re-run with --console-only or install Python 3.10+.');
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

  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });

  // 1. Install codex-console plugin
  const consoleDest = path.join(pluginsDir, 'codex-console');
  log(`Installing plugin: codex-console -> ${consoleDest}`);
  copyDirClean(path.join(SOURCE_DIR, 'plugins', 'codex-console'), consoleDest, {
    excludeNames: new Set(['node_modules']),
  });
  if (!IS_WIN) {
    for (const rel of ['bin/run-server.sh', 'bin/boot.mjs']) {
      const p = path.join(consoleDest, rel);
      if (fs.existsSync(p)) { try { fs.chmodSync(p, 0o755); } catch { /* ignore */ } }
    }
  }

  const prebuiltDist = path.join(consoleDest, 'dist', 'app.html');
  if (skipUiBuild && fs.existsSync(prebuiltDist)) {
    log('Installing production Node.js dependencies for codex-console (npm ci --omit=dev; reusing prebuilt dist/app.html)...');
    runNpm(['ci', '--omit=dev', '--no-audit', '--no-fund'], consoleDest);
  } else {
    log('Installing Node.js dependencies and building codex-console UI...');
    runNpm(['ci', '--no-audit', '--no-fund'], consoleDest);
    runNpm(['run', 'build:ui'], consoleDest);
  }
  pinInstalledPluginRuntime({ consoleDest, routerDest: null, nodeBin: process.execPath });
  ok('codex-console installed.');

  // 2. Install codex-auto-router & multi-agent-dispatch
  if (mode === 'all') {
    const routerDest = path.join(pluginsDir, 'codex-auto-router');
    log(`Installing plugin: codex-auto-router -> ${routerDest}`);
    fs.rmSync(routerDest, { recursive: true, force: true });
    fs.cpSync(path.join(SOURCE_DIR, 'plugins', 'codex-auto-router'), routerDest, { recursive: true });
    if (!IS_WIN) {
      for (const rel of ['hooks/allow_dispatch.py', 'hooks/run_hook.mjs']) {
        const p = path.join(routerDest, rel);
        if (fs.existsSync(p)) { try { fs.chmodSync(p, 0o755); } catch { /* ignore */ } }
      }
    }
    pinInstalledPluginRuntime({ consoleDest, routerDest, nodeBin: process.execPath });
    ok('codex-auto-router installed.');

    const skillDest = path.join(skillsDir, 'multi-agent-dispatch');
    log(`Installing skill: multi-agent-dispatch -> ${skillDest}`);
    fs.rmSync(skillDest, { recursive: true, force: true });
    fs.cpSync(path.join(SOURCE_DIR, 'skills', 'multi-agent-dispatch'), skillDest, { recursive: true });
    if (!IS_WIN) {
      const dp = path.join(skillDest, 'scripts', 'dispatch.py');
      if (fs.existsSync(dp)) { try { fs.chmodSync(dp, 0o755); } catch { /* ignore */ } }
    }
    ok('multi-agent-dispatch installed.');
  }

  // 3. Hot-reload Antigravity MCP server using in-process fetch (CSRF token never exposed in process argv)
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
