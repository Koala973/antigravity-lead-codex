#!/usr/bin/env node
/**
 * Cross-platform launcher for codex-console MCP server (Windows / macOS / Linux).
 * - Requires Node.js >= 22.5 (for built-in node:sqlite).
 * - Automatically adds --experimental-sqlite on Node 22.5–22.12 where node:sqlite
 *   is still flagged, and skips it on Node >= 22.13 / 24+.
 * - When invoked under an older Node (e.g. Node 20 LTS), probes standard install
 *   paths (CODEX_CONSOLE_NODE_BIN, nvm, fnm, Volta, Homebrew, Program Files) for
 *   a compatible Node >= 22.5 binary and delegates cleanly.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ENTRY = path.resolve(__dirname, '..', 'server', 'index.mjs');
const IS_WIN = process.platform === 'win32';

export function parseNodeVersion(verStr) {
  const m = String(verStr || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

export function sqliteFlagsForVersion(parsed) {
  if (!parsed) return null;
  if (parsed.major > 22 || (parsed.major === 22 && parsed.minor >= 13)) {
    return ['--no-warnings'];
  }
  if (parsed.major === 22 && parsed.minor >= 5) {
    return ['--no-warnings', '--experimental-sqlite'];
  }
  return null;
}

function collectCandidateNodes() {
  const candidates = [];
  const add = p => { if (p && typeof p === 'string') candidates.push(p); };
  add(process.env.CODEX_CONSOLE_NODE_BIN);
  add(process.execPath);

  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    add(path.join(dir, IS_WIN ? 'node.exe' : 'node'));
  }

  if (IS_WIN) {
    if (process.env.ProgramFiles) add(path.join(process.env.ProgramFiles, 'nodejs', 'node.exe'));
    if (process.env.LOCALAPPDATA) {
      add(path.join(process.env.LOCALAPPDATA, 'Programs', 'nodejs', 'node.exe'));
      add(path.join(process.env.LOCALAPPDATA, 'Volta', 'bin', 'node.exe'));
    }
    if (process.env.NVM_HOME && fs.existsSync(process.env.NVM_HOME)) {
      try {
        for (const entry of fs.readdirSync(process.env.NVM_HOME).sort().reverse()) {
          add(path.join(process.env.NVM_HOME, entry, 'node.exe'));
        }
      } catch { /* ignore */ }
    }
  } else {
    const home = os.homedir();
    add('/opt/homebrew/bin/node');
    add('/usr/local/bin/node');
    add(path.join(home, '.local', 'bin', 'node'));
    add(path.join(home, '.volta', 'bin', 'node'));
    add(path.join(home, '.asdf', 'shims', 'node'));

    const nvmDir = path.join(home, '.nvm', 'versions', 'node');
    if (fs.existsSync(nvmDir)) {
      try {
        for (const v of fs.readdirSync(nvmDir).sort().reverse()) {
          add(path.join(nvmDir, v, 'bin', 'node'));
        }
      } catch { /* ignore */ }
    }
    const fnmDir = path.join(home, '.fnm', 'node-versions');
    if (fs.existsSync(fnmDir)) {
      try {
        for (const v of fs.readdirSync(fnmDir).sort().reverse()) {
          add(path.join(fnmDir, v, 'installation', 'bin', 'node'));
        }
      } catch { /* ignore */ }
    }
  }

  const seen = new Set();
  const unique = [];
  for (const raw of candidates) {
    try {
      if (!fs.statSync(raw).isFile()) continue;
      const real = fs.realpathSync(raw);
      const key = IS_WIN ? real.toLowerCase() : real;
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(real);
    } catch {
      // ignore missing path
    }
  }
  return unique;
}

function probeNodeBinary(bin) {
  const ver = spawnSync(bin, ['-v'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
  if (ver.error || ver.status !== 0) return null;
  const parsed = parseNodeVersion(ver.stdout);
  const flags = sqliteFlagsForVersion(parsed);
  if (!flags) return null;
  const check = spawnSync(bin, [...flags, '-e', "require('node:sqlite')"], {
    stdio: 'ignore',
    timeout: 4000,
    windowsHide: true,
  });
  if (check.error || check.status !== 0) return null;
  return { bin, flags, version: ver.stdout.trim() };
}

function delegateToNode(bin, flags, passArgs) {
  const child = spawn(bin, [...flags, SERVER_ENTRY, ...passArgs], {
    stdio: 'inherit',
    windowsHide: true,
  });
  const forward = sig => {
    try { child.kill(sig); } catch { /* ignore */ }
  };
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGTERM', () => forward('SIGTERM'));
  child.on('exit', (code, signal) => {
    if (signal) process.exit(1);
    process.exit(code ?? 0);
  });
  child.on('error', err => {
    process.stderr.write(`[codex-console] Failed to launch ${bin}: ${err.message}\n`);
    process.exit(1);
  });
}

async function main() {
  const passArgs = process.argv.slice(2);
  const current = parseNodeVersion(process.versions.node);
  const currentFlags = sqliteFlagsForVersion(current);

  if (currentFlags) {
    // Try importing node:sqlite in-process first; on Node 22.5-22.12 without flag, re-exec with --experimental-sqlite.
    try {
      await import('node:sqlite');
      await import(pathToFileURL(SERVER_ENTRY).href);
      return;
    } catch {
      if (currentFlags.includes('--experimental-sqlite')) {
        delegateToNode(process.execPath, currentFlags, passArgs);
        return;
      }
    }
  }

  for (const cand of collectCandidateNodes()) {
    const found = probeNodeBinary(cand);
    if (found) {
      delegateToNode(found.bin, found.flags, passArgs);
      return;
    }
  }

  process.stderr.write(
    `[codex-console] Error: Node.js >= 22.5 (with built-in node:sqlite) is required; current Node is ${process.version}.\n` +
      'Install Node 22+ (e.g. brew install node@22, nvm install 22, or winget install OpenJS.NodeJS.LTS) ' +
      'or set CODEX_CONSOLE_NODE_BIN=/path/to/node.\n'
  );
  process.exit(1);
}

const isDirectRun = import.meta.main ?? (process.argv[1] && fs.existsSync(process.argv[1])
  && fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename));
if (isDirectRun) {
  main().catch(err => {
    process.stderr.write(`[codex-console] Boot error: ${err.message || err}\n`);
    process.exit(1);
  });
}
