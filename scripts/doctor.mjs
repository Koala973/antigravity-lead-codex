#!/usr/bin/env node
/**
 * Cross-platform Doctor: environment check & live MCP stdio handshake test
 * (initialize + tools/list + resources/read) for Windows, macOS, and Linux.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { verifyMcpHandshake } from './verify-mcp-handshake.mjs';

const IS_WIN = process.platform === 'win32';
const geminiConfigDir = process.env.GEMINI_CONFIG_DIR || path.join(os.homedir(), '.gemini', 'config');
const consoleDir = path.join(geminiConfigDir, 'plugins', 'codex-console');
const routerDir = path.join(geminiConfigDir, 'plugins', 'codex-auto-router');
const dispatchScript = path.join(geminiConfigDir, 'skills', 'multi-agent-dispatch', 'scripts', 'dispatch.py');
const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');

let pass = 0;
let warnCount = 0;
let failCount = 0;

const ok = msg => { console.log(`[PASS] ${msg}`); pass++; };
const warn = msg => { console.log(`[WARN] ${msg}`); warnCount++; };
const fail = msg => { console.log(`[FAIL] ${msg}`); failCount++; };

async function main() {
  console.log('=== Antigravity-Lead-Codex Doctor ===');
  console.log(`OS: ${process.platform} ${process.arch}`);

  // 1. Node >= 22.5 + node:sqlite
  const verMatch = process.versions.node.match(/^(\d+)\.(\d+)\./);
  const major = verMatch ? Number(verMatch[1]) : 0;
  const minor = verMatch ? Number(verMatch[2]) : 0;
  const sqliteFlags = major === 22 && minor >= 5 && minor < 13 ? ['--no-warnings', '--experimental-sqlite'] : ['--no-warnings'];
  const sqliteProbe = major > 22 || (major === 22 && minor >= 5)
    ? spawnSync(process.execPath, [...sqliteFlags, '-e', "require('node:sqlite')"], { stdio: 'ignore', windowsHide: true })
    : { status: 1 };
  if (!sqliteProbe.error && sqliteProbe.status === 0) {
    ok(`Node.js with node:sqlite: ${process.version} (${process.execPath})`);
  } else {
    fail(`Node.js >= 22.5 with built-in node:sqlite not found (current: ${process.version})`);
  }

  // 2. Python 3.10+ & Git
  const pyCandidates = IS_WIN ? [['python', []], ['py', ['-3']], ['python3', []]] : [['python3', []], ['python', []]];
  let pyFound = null;
  for (const [bin, prefix] of pyCandidates) {
    const res = spawnSync(bin, [...prefix, '-c', 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}"); raise SystemExit(0 if sys.version_info >= (3, 10) else 1)'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (!res.error && res.status === 0) {
      pyFound = { bin, ver: (res.stdout || '').trim() };
      break;
    }
  }
  if (pyFound) ok(`Python: ${pyFound.ver} (${pyFound.bin})`);
  else warn('Python >= 3.10 not found (optional if using --console-only)');

  const gitRes = spawnSync('git', ['-c', 'core.fsmonitor=false', '--version'], { encoding: 'utf8', windowsHide: true });
  if (!gitRes.error && gitRes.status === 0) ok(`Git: ${(gitRes.stdout || '').trim()}`);
  else warn('git not found (required for Worktree isolation)');

  // 3. Codex CLI, login state & state DB
  const codexRes = IS_WIN
    ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'codex', '--version'], { encoding: 'utf8', windowsHide: true })
    : spawnSync('codex', ['--version'], { encoding: 'utf8' });
  let codexAvailable = false;
  if (!codexRes.error && codexRes.status === 0) {
    codexAvailable = true;
    ok(`Codex CLI: ${(codexRes.stdout || '').trim() || 'detected'}`);
  } else {
    warn('Codex CLI binary not found in standard paths');
    if (process.platform === 'darwin') {
      console.log('       Install Codex CLI (macOS): brew install --cask codex   # or: npm install -g @openai/codex');
    } else if (IS_WIN) {
      console.log('       Install Codex CLI (Windows): npm install -g @openai/codex');
    } else {
      console.log('       Install Codex CLI (Linux): npm install -g @openai/codex');
    }
    console.log('       Then sign in once: codex login');
  }

  const authFile = path.join(codexHome, 'auth.json');
  const stateDb = path.join(codexHome, 'state_5.sqlite');
  if (fs.existsSync(stateDb)) {
    ok(`Codex state DB readable: ${stateDb}`);
  } else {
    warn(`Codex state DB not found at ${stateDb} (run Codex at least once)`);
    if (codexAvailable && !fs.existsSync(authFile)) {
      console.log('       Sign in to Codex CLI first: codex login');
    }
  }
  if (codexAvailable && !fs.existsSync(authFile) && !process.env.OPENAI_API_KEY) {
    warn(`Codex login credentials not found at ${authFile}`);
    console.log('       Run: codex login');
  }

  // 4. Installed plugins & artifacts
  const bootEntry = path.join(consoleDir, 'bin', 'boot.mjs');
  const distHtml = path.join(consoleDir, 'dist', 'app.html');
  const pluginJson = path.join(consoleDir, 'plugin.json');
  if (fs.existsSync(pluginJson) && fs.existsSync(distHtml) && fs.existsSync(bootEntry)) {
    ok(`codex-console plugin files intact (${consoleDir})`);
  } else {
    fail(`codex-console plugin incomplete or not installed at ${consoleDir}`);
  }

  if (fs.existsSync(path.join(routerDir, 'plugin.json')) && fs.existsSync(path.join(routerDir, 'rules', 'AGENTS.md'))) {
    ok(`codex-auto-router plugin installed (${routerDir})`);
  } else {
    warn('codex-auto-router not installed (OK if installed with --console-only)');
  }

  if (fs.existsSync(dispatchScript)) {
    ok(`multi-agent-dispatch script present (${dispatchScript})`);
  } else {
    warn('multi-agent-dispatch not installed (OK if installed with --console-only)');
  }

  // 5. Live MCP stdio handshake via bin/boot.mjs
  if (fs.existsSync(bootEntry) && fs.existsSync(path.join(consoleDir, 'node_modules'))) {
    let expectedVersion = null;
    try {
      expectedVersion = JSON.parse(fs.readFileSync(path.join(consoleDir, 'package.json'), 'utf8')).version;
    } catch { /* ignore */ }
    try {
      const summary = await verifyMcpHandshake({ launcher: bootEntry, expectedVersion });
      ok(`MCP stdio handshake (initialize + tools/list + resources/read) passed (${summary.serverInfo.name}@${summary.serverInfo.version})`);
    } catch (e) {
      fail(`MCP stdio handshake failed: ${e.message}`);
    }
  }

  console.log('');
  console.log(`Summary: PASS=${pass}  WARN=${warnCount}  FAIL=${failCount}`);
  process.exit(failCount === 0 ? 0 : 1);
}

main().catch(e => {
  console.error(`[FAIL] ${e.message || e}`);
  process.exit(1);
});
