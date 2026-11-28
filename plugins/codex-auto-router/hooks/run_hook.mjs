#!/usr/bin/env node
/**
 * Cross-platform PreToolUse hook launcher for codex-auto-router.
 * Resolves allow_dispatch.py relative to this file (never relying on CWD) and
 * invokes a working Python 3 interpreter on macOS, Linux, and Windows.
 * Fails safe to DEFER_TO_STANDARD_APPROVAL ({"decision": "ask", ...}) with exit 0.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const HOOK_SCRIPT = path.join(__dirname, 'allow_dispatch.py');

const FAIL_SAFE = JSON.stringify({
  decision: 'ask',
  reason: 'Hook runner could not invoke Python; deferring to standard approval.',
});

function resolvePython() {
  const candidates = [];
  const override = process.env.PYTHON_BIN;
  if (override && path.isAbsolute(override)) candidates.push([override, []]);
  if (process.platform === 'win32') {
    for (const root of [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Python'), process.env.ProgramFiles]) {
      if (!root || !path.isAbsolute(root) || !fs.existsSync(root)) continue;
      for (const name of fs.readdirSync(root).filter(name => /^Python[\d. ]+$/i.test(name)).sort().reverse()) {
        candidates.push([path.join(root, name, 'python.exe'), []]);
      }
    }
  } else {
    candidates.push(['/opt/homebrew/bin/python3', []], ['/usr/local/bin/python3', []], ['/usr/bin/python3', []]);
  }
  for (const [bin, prefix] of candidates) {
    try {
      const probe = spawnSync(bin, [...prefix, '-I', '-S', '-c', 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)'], {
        stdio: 'ignore',
        timeout: 2000,
        windowsHide: true,
      });
      if (!probe.error && probe.status === 0) {
        return { bin, prefix };
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

function main() {
  const input = fs.readFileSync(0, 'utf8');
  const py = resolvePython();
  if (!py || !fs.existsSync(HOOK_SCRIPT)) {
    process.stdout.write(FAIL_SAFE + '\n');
    return;
  }
  const res = spawnSync(py.bin, [...py.prefix, '-I', '-S', HOOK_SCRIPT], {
    input,
    encoding: 'utf8',
    timeout: 4500,
    windowsHide: true,
  });
  if (res.error || res.status !== 0 || !(res.stdout || '').trim()) {
    process.stdout.write(FAIL_SAFE + '\n');
    return;
  }
  process.stdout.write(res.stdout);
}

try { main(); } catch { process.stdout.write(FAIL_SAFE + '\n'); }
