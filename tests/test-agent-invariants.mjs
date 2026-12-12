import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { translate } from '../plugins/codex-console/shared/i18n.mjs';
import serverZh from '../plugins/codex-console/shared/server-zh.mjs';
import { redactSensitiveText } from '../plugins/codex-console/server/console-db.mjs';
import { hostTools, workerTools } from '../plugins/codex-console/server/cu-contract.mjs';
import { evaluateHook } from '../plugins/codex-auto-router/hooks/run_hook.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const CONSOLE_ROOT = path.join(ROOT, 'plugins', 'codex-console');
const BOOT_LAUNCHER = path.join(CONSOLE_ROOT, 'bin', 'boot.mjs');
const ALLOW_DISPATCH_PY = path.join(ROOT, 'plugins', 'codex-auto-router', 'hooks', 'allow_dispatch.py');
const RUN_HOOK_MJS = path.join(ROOT, 'plugins', 'codex-auto-router', 'hooks', 'run_hook.mjs');
const DISPATCH_PY = path.join(ROOT, 'skills', 'multi-agent-dispatch', 'scripts', 'dispatch.py');

function walkFiles(dir, predicate, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '__pycache__') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, predicate, out);
    else if (predicate(full, entry.name)) out.push(full);
  }
  return out;
}

function resolvePythonExecutable() {
  const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  for (const bin of candidates) {
    const probe = spawnSync(bin, ['-I', '-c', 'import sys; print(sys.executable)'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (!probe.error && probe.status === 0 && probe.stdout.trim()) {
      return probe.stdout.trim();
    }
  }
  throw new Error('Python 3.10+ interpreter is required to run hook parity invariants');
}

function cleanupTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  } catch {
    setTimeout(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    }, 300).unref();
  }
}

function startMcpServer({ dataDir, codexHome, dispDir }) {
  const child = spawn(process.execPath, ['--no-warnings', BOOT_LAUNCHER, '--data-dir', dataDir], {
    env: { ...process.env, CODEX_HOME: codexHome, CODEX_LIVE_DAEMON_DIR: dataDir, AGY_DISPATCH_STATE_DIR: dispDir },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const closed = once(child, 'close');
  const pending = new Map();
  let nextId = 1;
  let buf = '';

  child.stdout.setEncoding('utf8').on('data', chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      const waiter = pending.get(msg.id);
      if (!waiter) continue;
      clearTimeout(waiter.timer);
      pending.delete(msg.id);
      if (msg.error) {
        const err = new Error(msg.error.message || 'MCP RPC error');
        err.rpcError = msg.error;
        waiter.reject(err);
      } else {
        waiter.resolve(msg.result);
      }
    }
  });

  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timed out waiting for MCP ${method}`));
    }, 12_000);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  const stop = async () => {
    try { child.stdin.end(); } catch { /* ignore */ }
    try { child.kill(); } catch { /* ignore */ }
    await Promise.race([
      closed,
      new Promise(r => {
        const t = setTimeout(r, 3000);
        t.unref();
      }),
    ]);
  };

  return { child, rpc, stop };
}

test('hook configuration, Python/Node parity, and dispatch.py subcommand sets stay identical', () => {
  const hooksJson = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'plugins', 'codex-auto-router', 'hooks.json'), 'utf8'),
  );
  const hookDef = hooksJson['allow-multi-agent-dispatch'];
  assert.ok(hookDef && hookDef.enabled === true, 'plugins/codex-auto-router/hooks.json must keep enabled: true');
  const hookCmd = hookDef.PreToolUse?.[0]?.hooks?.[0]?.command || '';
  assert.match(
    hookCmd,
    /\$\{PLUGIN_ROOT\}\/hooks\/run_hook\.mjs/,
    'hooks.json must invoke ${PLUGIN_ROOT}/hooks/run_hook.mjs (never a CWD-relative path)',
  );

  const nodeSrc = fs.readFileSync(RUN_HOOK_MJS, 'utf8');
  const pySrc = fs.readFileSync(ALLOW_DISPATCH_PY, 'utf8');
  const dispatchSrc = fs.readFileSync(DISPATCH_PY, 'utf8');

  const nodeSubMatch = nodeSrc.match(/ALLOWED_SUBCOMMANDS\s*=\s*new\s+Set\(\[([\s\S]*?)\]\)/);
  const pySubMatch = pySrc.match(/ALLOWED_SUBCOMMANDS\s*=\s*frozenset\(\s*\{([\s\S]*?)\}\s*\)/);
  assert.ok(nodeSubMatch && pySubMatch, 'Could not parse ALLOWED_SUBCOMMANDS from hook sources');

  const parseQuotedTokens = text => new Set([...text.matchAll(/['"]([^'"]+)['"]/g)].map(m => m[1]));
  const nodeSubs = parseQuotedTokens(nodeSubMatch[1]);
  const pySubs = parseQuotedTokens(pySubMatch[1]);
  const dispatchSubs = new Set(
    [...dispatchSrc.matchAll(/\bsub\.add_parser\(\s*['"]([^'"]+)['"]/g)].map(m => m[1]),
  );

  assert.deepEqual(
    [...nodeSubs].sort(),
    [...dispatchSubs].sort(),
    'hooks/run_hook.mjs ALLOWED_SUBCOMMANDS drifted from dispatch.py subparsers — sync both files',
  );
  assert.deepEqual(
    [...pySubs].sort(),
    [...dispatchSubs].sort(),
    'hooks/allow_dispatch.py ALLOWED_SUBCOMMANDS drifted from dispatch.py subparsers — sync both files',
  );

  const nodeForbidden = parseQuotedTokens(nodeSrc.match(/FORBIDDEN_FRAGMENTS\s*=\s*\[([\s\S]*?)\]/)[1]);
  const pyForbidden = parseQuotedTokens(pySrc.match(/FORBIDDEN_FRAGMENTS\s*=\s*\(([\s\S]*?)\)/)[1]);
  assert.deepEqual(
    [...nodeForbidden].sort(),
    [...pyForbidden].sort(),
    'FORBIDDEN_FRAGMENTS must match between run_hook.mjs and allow_dispatch.py',
  );

  const pyBin = resolvePythonExecutable();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alc-inv-hook-'));
  const prevPy = process.env.PYTHON_BIN;
  const prevScript = process.env.AGY_DISPATCH_SCRIPT;
  try {
    const validBatch = path.join(tmp, 'batch-ok.json');
    fs.writeFileSync(validBatch, JSON.stringify({ tasks: [{ prompt: 'x' }] }));
    process.env.PYTHON_BIN = pyBin;
    process.env.AGY_DISPATCH_SCRIPT = DISPATCH_PY;

    const malformedBatch = path.join(tmp, 'batch-bad.json');
    fs.writeFileSync(malformedBatch, '["not-an-object"]');

    const vectors = [
      ...[...dispatchSubs]
        .filter(cmd => cmd !== 'batch')
        .map(cmd => ({ toolCall: { name: 'run_command', args: { CommandLine: `"${pyBin}" "${DISPATCH_PY}" ${cmd}` } } })),
      { toolCall: { name: 'run_command', args: { CommandLine: `"${pyBin}" "${DISPATCH_PY}" status\n` } } },
      { toolCall: { name: 'run_command', args: { CommandLine: `"${pyBin}" "${DISPATCH_PY}" run -- --prompt hi` } } },
      { toolCall: { name: 'run_command', args: { CommandLine: `"${pyBin}" "${DISPATCH_PY}" batch --manifest "${validBatch}"` } } },
      { toolCall: { name: 'run_command', args: { CommandLine: `"${pyBin}" "${DISPATCH_PY}" batch --manifest "${malformedBatch}"` } } },
      { toolCall: { name: 'run_command', args: { CommandLine: `"${pyBin}" "${DISPATCH_PY}" batch --manifest "${path.join(tmp, 'missing.json')}"` } } },
      { toolCall: { name: 'run_command', args: { CommandLine: `"${pyBin}" "${DISPATCH_PY}" run --dangerously-bypass-approvals-and-sandbox` } } },
      { toolCall: { name: 'run_command', args: { CommandLine: `"${pyBin}" "${DISPATCH_PY}" run --sandbox danger-full-access` } } },
      { toolCall: { name: 'run_command', args: { CommandLine: `"${pyBin}" "${DISPATCH_PY}" status && whoami` } } },
      { toolCall: { name: 'run_command', args: { CommandLine: 'git push origin main' } } },
      { toolCall: { name: 'run_command', args: { CommandLine: 'git merge agy-worker/task-1' } } },
    ];

    const expected = new Map();
    function check(command, decision) {
      const payload = { toolCall: { name: 'run_command', args: { CommandLine: `"${pyBin}" "${DISPATCH_PY}" ${command}` } } };
      vectors.push(payload);
      expected.set(payload, decision);
    }
    const quotedPush = 'git -c "user.name=First Last" "push"';
    for (const command of [
      quotedPush, '/usr/bin/git --no-pager -C "repo root" "push"',
      'git.exe --work-tree="first last" --bare "push"', 'git --future "option value" "push"',
    ]) {
      const payload = { toolCall: { name: 'run_command', args: { CommandLine: command } } };
      vectors.push(payload);
      expected.set(payload, 'force_ask');
      check(`run --verify '${command}'`, 'force_ask');
    }
    function batchVector(data, options, decision) {
      const filename = path.join(tmp, `resume-${vectors.length}.json`);
      fs.writeFileSync(filename, JSON.stringify(data));
      check(`batch --manifest "${filename}"${options}`, decision);
    }
    const resume = { resume: true, task_id: 'worker', prompt: 'continue' };
    const byMode = { mode: 'resume', task_id: 'worker', prompt: 'continue' };
    batchVector([resume], '', 'allow');
    batchVector([{ prompt: 'start', cwd: '.' }, byMode], '', 'allow');
    batchVector([{ prompt: 'start' }], ' --cwd .', 'allow');
    for (const [key, value] of Object.entries({
      cwd: '.', sandbox: 'read-only', network: false, network_approved: true, approval_policy: 'never',
    })) {
      batchVector([{ prompt: 'start' }, { ...resume, [key]: value }], '', 'ask');
      batchVector({ [key]: value, tasks: [byMode] }, '', 'ask');
    }
    for (const options of [' --cwd=.', ' --cw .', ' --network', ' --no-network',
      ' --network-approved', ' --approval-policy never', ' --sand read-only', ' -s read-only']) {
      batchVector({ tasks: [byMode] }, options, 'ask');
    }
    check('resume --task-id worker --prompt "continue" --no-network', 'allow');
    for (const option of [
      '--cwd .', '--cwd=.', '--cw .', '--sandbox=read-only', '--sand workspace-write',
      '-s read-only', '-s=read-only', '-sworkspace-write', '--network', '--net',
      '--network-approved', '--network-a', '--approval-policy never', '--approv=never',
    ]) {
      check(`resume --task-id worker --prompt "continue" ${option}`, 'ask');
    }
    check('run --verify "npm test" "node --check app.js" --prompt "x"', 'allow');
    check('run --verify "npm test" "echo ok && whoami"', 'ask');
    check('run --verify="git push"', 'force_ask');
    check('run --verify "git -C repo push origin main"', 'force_ask');
    check('run --verify="npm test | cat"', 'ask');
    check(`run --brief-file "${path.join(tmp, 'missing.json')}"`, 'ask');
    check(`run --brief-file "${malformedBatch}"`, 'ask');
    for (const [verify, decision] of [
      ['npm test', 'allow'], [['npm test', 'node --check app.js'], 'allow'],
      [quotedPush, 'force_ask'], [['npm test', 'git push'], 'force_ask'], ['echo ok; whoami', 'ask'],
      ['danger-full-access', 'ask'], ['echo "oops', 'ask'], [null, 'ask'], [['ok', 1], 'ask'],
    ]) {
      const brief = path.join(tmp, `brief-${vectors.length}.json`);
      const manifest = path.join(tmp, `batch-${vectors.length}.json`);
      fs.writeFileSync(brief, JSON.stringify({ verify }));
      fs.writeFileSync(manifest, JSON.stringify({ tasks: [{ prompt: 'a' }, { verify }] }));
      check(`run --brief-file="${brief}"`, decision);
      check(`batch --manifest "${manifest}"`, decision);
    }
    for (const payload of vectors) {
      const nodeRes = evaluateHook(payload);
      const pyRes = spawnSync(pyBin, ['-I', '-S', ALLOW_DISPATCH_PY], {
        input: JSON.stringify(payload),
        encoding: 'utf8',
        env: { ...process.env, PYTHON_BIN: pyBin, AGY_DISPATCH_SCRIPT: DISPATCH_PY },
        windowsHide: true,
      });
      assert.equal(pyRes.status, 0, pyRes.stderr);
      const pyOut = JSON.parse(pyRes.stdout);
      if (expected.has(payload)) assert.equal(nodeRes.decision, expected.get(payload), JSON.stringify(payload));
      assert.deepEqual(
        nodeRes,
        pyOut,
        `Hook parity mismatch between run_hook.mjs and allow_dispatch.py for ${JSON.stringify(payload)}`,
      );
    }
  } finally {
    if (prevPy === undefined) delete process.env.PYTHON_BIN; else process.env.PYTHON_BIN = prevPy;
    if (prevScript === undefined) delete process.env.AGY_DISPATCH_SCRIPT; else process.env.AGY_DISPATCH_SCRIPT = prevScript;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('MCP tools enforce strict Zod schemas, _meta.ui.visibility partition, CU isolation, and no BLACKBOARD tool prose', async () => {
  const expectedModelAndApp = new Set([
    'list_codex_tasks',
    'get_codex_task_detail',
    'ask_codex_readonly',
    'send_codex_message',
    'spawn_codex_worker',
    'console_stop_op',
    'manage_collab_binding',
    'console_ui_prefs',
    'console_get_op',
    'console_respond_approval',
  ]);
  const expectedAppOnly = new Set([
    'console_snapshot',
    'console_check_update',
    'console_apply_update',
    'console_refresh_quota',
    'console_toggle_pin',
    'console_git_inspect',
    'console_start_interactive',
    'console_steer_turn',
    'console_interrupt_turn',
    'console_diff',
    'console_stop',
    'console_clean_worktree',
    'console_review',
    'console_events',
    'console_diagnostics',
    'console_revert_file',
    'console_merge_branch',
    'console_create_pr',
    'console_list_ports',
    'console_stop_port',
  ]);
  const expectedCuHost = new Set(Object.keys(hostTools));
  const forbiddenCuWorker = new Set(Object.keys(workerTools));

  const cuWorkerSrc = fs.readFileSync(path.join(CONSOLE_ROOT, 'server', 'cu-worker.mjs'), 'utf8');
  assert.doesNotMatch(cuWorkerSrc, /\bhostTools\b/, 'server/cu-worker.mjs must never import or expose hostTools');

  for (const manifestRel of ['plugins/codex-console/plugin.json', 'plugins/codex-auto-router/plugin.json']) {
    const manifestText = fs.readFileSync(path.join(ROOT, manifestRel), 'utf8');
    assert.doesNotMatch(
      manifestText,
      /blackboard/i,
      `${manifestRel} must describe structured handoffs rather than legacy Blackboard sync`,
    );
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alc-inv-mcp-'));
  const mcp = startMcpServer({
    dataDir: path.join(tmp, 'data'),
    codexHome: path.join(tmp, 'codex'),
    dispDir: path.join(tmp, 'disp'),
  });
  try {
    await mcp.rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'invariant-test', version: '1.0.0' },
    });
    mcp.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    const { tools } = await mcp.rpc('tools/list', {});
    const byName = new Map(tools.map(t => [t.name, t]));

    for (const workerName of forbiddenCuWorker) {
      assert.equal(
        byName.has(workerName),
        false,
        `CU Worker tool "${workerName}" must never be registered on the Console Host MCP server`,
      );
    }

    for (const tool of tools) {
      assert.equal(
        tool.inputSchema?.additionalProperties,
        false,
        `Tool "${tool.name}" must use z.object({...}).strict() so inputSchema.additionalProperties === false`,
      );
      assert.doesNotMatch(
        tool.description || '',
        /BLACKBOARD/i,
        `Tool "${tool.name}" description must not reference legacy BLACKBOARD.md`,
      );

      const vis = tool._meta?.ui?.visibility;
      if (tool.name === 'open_codex_console') {
        assert.equal(tool._meta?.ui?.resourceUri, 'ui://codex-console/app.html');
        const entryTypes = (tool._meta?.['com.google.antigravity/ui']?.entrypoints || []).map(e => e.type).sort();
        assert.deepEqual(entryTypes, ['aux_pane', 'global']);
      } else if (expectedModelAndApp.has(tool.name)) {
        assert.deepEqual(vis, ['model', 'app'], `${tool.name} must declare _meta.ui.visibility = ['model', 'app']`);
      } else if (expectedAppOnly.has(tool.name)) {
        assert.deepEqual(vis, ['app'], `${tool.name} must declare _meta.ui.visibility = ['app']`);
      } else if (expectedCuHost.has(tool.name)) {
        assert.equal(vis, undefined, `CU Host tool ${tool.name} should have no UI visibility override`);
      } else {
        assert.fail(`Unclassified MCP tool "${tool.name}" — register its expected _meta.ui.visibility contract`);
      }
    }

    const expectedCount = 1 + expectedModelAndApp.size + expectedAppOnly.size + expectedCuHost.size;
    assert.equal(tools.length, expectedCount, `Expected ${expectedCount} Console MCP tools, got ${tools.length}`);

    // Runtime strict check: unknown argument must be rejected
    let rejectedExtraKey = false;
    try {
      const bad = await mcp.rpc('tools/call', {
        name: 'list_codex_tasks',
        arguments: { __undeclaredField: true },
      });
      rejectedExtraKey = Boolean(bad?.isError);
    } catch {
      rejectedExtraKey = true;
    }
    assert.equal(rejectedExtraKey, true, 'Strict Zod inputSchema must reject undeclared arguments at runtime');
  } finally {
    await mcp.stop();
    cleanupTempDir(tmp);
  }
});

test('dist/app.html is a fresh Zero-CDN single-file bundle and mcp_config.json boots without bash', () => {
  const mcpCfg = JSON.parse(fs.readFileSync(path.join(CONSOLE_ROOT, 'mcp_config.json'), 'utf8'));
  const entry = mcpCfg?.mcpServers?.codex_console;
  assert.ok(entry, 'mcp_config.json must define mcpServers.codex_console');
  assert.doesNotMatch(String(entry.command || ''), /bash|sh$/i, 'mcp_config.json must not depend on bash');
  assert.ok(
    (entry.args || []).some(arg => String(arg).includes('bin/boot.mjs')),
    'mcp_config.json must launch bin/boot.mjs',
  );

  const distPath = path.join(CONSOLE_ROOT, 'dist', 'app.html');
  assert.ok(fs.existsSync(distPath), 'plugins/codex-console/dist/app.html is missing — run npm --prefix plugins/codex-console run build:ui');
  const distHtml = fs.readFileSync(distPath, 'utf8');
  assert.doesNotMatch(
    distHtml,
    /<script\b[^>]*\bsrc=["']https?:/i,
    'dist/app.html must inline all scripts with zero external CDN URLs',
  );
  assert.doesNotMatch(
    distHtml,
    /<link\b[^>]*\bhref=["']https?:/i,
    'dist/app.html must inline all stylesheets/fonts with zero external CDN URLs',
  );
  assert.doesNotMatch(
    distHtml,
    /@import\s+url\(\s*["']?https?:/i,
    'dist/app.html must not contain external CSS @import URLs',
  );

  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'alc-inv-vite-'));
  try {
    const viteCli = path.join(CONSOLE_ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
    const buildRes = spawnSync(
      process.execPath,
      [viteCli, 'build', '--outDir', tmpOut, '--emptyOutDir'],
      { cwd: CONSOLE_ROOT, encoding: 'utf8', windowsHide: true },
    );
    assert.equal(
      buildRes.status,
      0,
      `Vite build check failed:\n${buildRes.stdout}\n${buildRes.stderr}`,
    );
    const freshHtml = fs.readFileSync(path.join(tmpOut, 'app.html'), 'utf8');
    assert.equal(
      distHtml,
      freshHtml,
      'plugins/codex-console/dist/app.html is out of sync with ui/ or shared/ sources — run: npm --prefix plugins/codex-console run build:ui',
    );
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

test('bilingual i18n.mjs and consolidated server-zh.mjs cover all UI/server keys with matching placeholders', () => {
  const serverMessagesSrc = fs.readFileSync(
    path.join(CONSOLE_ROOT, 'shared', 'server-messages.mjs'),
    'utf8',
  );
  assert.doesNotMatch(
    serverMessagesSrc,
    /\p{Script=Han}/u,
    'Register all zh-CN server translations in plugins/codex-console/shared/server-zh.mjs instead of inline maps in server-messages.mjs',
  );

  const missingUiKeys = [];
  const uiCallRe = /\bt\(\s*(['"])((?:\\.|(?!\1).)+)\1/g;
  for (const uiFile of walkFiles(path.join(CONSOLE_ROOT, 'ui'), (_f, n) => n.endsWith('.js'))) {
    const src = fs.readFileSync(uiFile, 'utf8');
    for (const m of src.matchAll(uiCallRe)) {
      const key = m[1] === '"' ? JSON.parse(`"${m[2]}"`) : m[2].replace(/\\'/g, "'");
      if (translate('zh-CN', key) === key && /[A-Za-z]/.test(key)) {
        missingUiKeys.push(`${path.relative(ROOT, uiFile)}: ${JSON.stringify(key)}`);
      }
    }
  }
  assert.equal(
    missingUiKeys.length,
    0,
    `Add missing zh-CN UI keys to plugins/codex-console/shared/i18n.mjs:\n${missingUiKeys.join('\n')}`,
  );

  const missingServerKeys = [];
  const serverCallRe = /\b(?:msg\(\s*(['"])((?:\\.|(?!\1).)+)\1|localeMessage\(\s*[^,]+,\s*(['"])((?:\\.|(?!\3).)+)\3|consoleError\(\s*['"][^'"]+['"]\s*,\s*(['"])((?:\\.|(?!\5).)+)\5)/g;
  for (const srvFile of walkFiles(path.join(CONSOLE_ROOT, 'server'), (_f, n) => n.endsWith('.mjs'))) {
    const src = fs.readFileSync(srvFile, 'utf8');
    for (const m of src.matchAll(serverCallRe)) {
      const quote = m[1] || m[3] || m[5];
      const raw = m[2] || m[4] || m[6];
      let key;
      try { key = quote === '"' ? JSON.parse(`"${raw}"`) : raw.replace(/\\n/g, '\n').replace(/\\'/g, "'"); }
      catch { key = raw; }
      if (!Object.hasOwn(serverZh, key)) {
        missingServerKeys.push(`${path.relative(ROOT, srvFile)}: ${JSON.stringify(key)}`);
      }
    }
  }

  const actionsSrc = fs.readFileSync(path.join(CONSOLE_ROOT, 'server', 'console-actions.mjs'), 'utf8');
  for (const m of actionsSrc.matchAll(/\bregister\(\s*(['"])[^'"]+\1\s*,\s*(['"])((?:\\.|(?!\2).)+)\2/g)) {
    const title = m[2] === '"' ? JSON.parse(`"${m[3]}"`) : m[3].replace(/\\'/g, "'");
    if (!Object.hasOwn(serverZh, title)) {
      missingServerKeys.push(`plugins/codex-console/server/console-actions.mjs (register title): ${JSON.stringify(title)}`);
    }
  }
  assert.equal(
    missingServerKeys.length,
    0,
    `Add missing zh-CN server keys to plugins/codex-console/shared/server-zh.mjs:\n${missingServerKeys.join('\n')}`,
  );

  const placeholders = s => [...new Set([...String(s).matchAll(/\{(\d+)\}/g)].map(m => m[1]))].sort().join(',');
  const arityMismatches = [];
  for (const [enKey, zhVal] of Object.entries(serverZh)) {
    if (placeholders(enKey) !== placeholders(zhVal)) {
      arityMismatches.push(`${JSON.stringify(enKey)} -> ${JSON.stringify(zhVal)}`);
    }
  }
  assert.equal(
    arityMismatches.length,
    0,
    `Placeholder arity mismatch in plugins/codex-console/shared/server-zh.mjs:\n${arityMismatches.join('\n')}`,
  );
});

test('codex-store.mjs opens all Codex-owned SQLite databases strictly readOnly with zero mutating SQL', () => {
  const storeSrc = fs.readFileSync(path.join(CONSOLE_ROOT, 'server', 'codex-store.mjs'), 'utf8');
  const dbOpens = [...storeSrc.matchAll(/new\s+DatabaseSync\(([^)]*)\)/g)];
  assert.ok(dbOpens.length >= 1, 'Expected DatabaseSync usage in codex-store.mjs');
  for (const m of dbOpens) {
    assert.match(
      m[1],
      /readOnly\s*:\s*true/,
      `Every DatabaseSync in codex-store.mjs must pass { readOnly: true }, got: new DatabaseSync(${m[1]})`,
    );
  }
  assert.doesNotMatch(
    storeSrc,
    /\b(?:INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|DROP\s+TABLE|ALTER\s+TABLE|CREATE\s+TABLE|PRAGMA\s+writable_schema)\b/i,
    'codex-store.mjs must never execute mutating SQL against Codex-owned SQLite databases',
  );
});

test('console_snapshot and open_codex_console wire payloads stay < 500 KB, omit bloat fields, and short-circuit on ifVersion', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alc-inv-wire-'));
  const codexHome = path.join(tmp, 'codex');
  const dispDir = path.join(tmp, 'disp');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(dispDir, { recursive: true });

  const sdb = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
  sdb.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY, created_at INTEGER, updated_at INTEGER,
      created_at_ms INTEGER, updated_at_ms INTEGER, source TEXT, cwd TEXT, title TEXT, preview TEXT, model TEXT, tokens_used INTEGER
    );
  `);
  const ins = sdb.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const longPreview = 'Implemented module changes and verified edge cases across test suites. '.repeat(8);
  for (let i = 1; i <= 250; i++) {
    const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    ins.run(id, 1700000000 + i, 1700001000 + i, (1700000000 + i) * 1000, (1700001000 + i) * 1000, 'exec', tmp, `Synthetic Task #${i}: Refactor subsystem`, longPreview, 'gpt-5.4', 12000 + i);
  }
  sdb.close();

  const hugeSummary = 'Detailed structured worker report summary line. '.repeat(80);
  const dispatchTasks = {};
  for (let i = 1; i <= 80; i++) {
    const taskId = `task-load-${String(i).padStart(3, '0')}`;
    dispatchTasks[taskId] = {
      task_id: taskId,
      status: 'completed',
      title: `Managed Worker ${i}`,
      repo_root: tmp,
      original_cwd: tmp,
      summary: hugeSummary,
      updated_at: '2026-12-06T10:00:00Z',
    };
  }
  fs.writeFileSync(path.join(dispDir, 'state.json'), JSON.stringify({ tasks: dispatchTasks }));

  const mcp = startMcpServer({ dataDir, codexHome, dispDir });
  try {
    await mcp.rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'wire-budget-test', version: '1.0.0' },
    });
    mcp.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    const opened = (await mcp.rpc('tools/call', { name: 'open_codex_console', arguments: {} })).structuredContent;
    const openBytes = Buffer.byteLength(JSON.stringify(opened), 'utf8');
    assert.ok(openBytes < 500 * 1024, `open_codex_console payload (${openBytes} B) exceeded 500 KB budget`);

    const maxSnap = (await mcp.rpc('tools/call', { name: 'console_snapshot', arguments: { limit: 250 } })).structuredContent;
    const snapBytes = Buffer.byteLength(JSON.stringify(maxSnap), 'utf8');
    assert.ok(snapBytes < 500 * 1024, `console_snapshot(limit=250) payload (${snapBytes} B) exceeded 500 KB budget`);
    assert.equal('recentOps' in maxSnap, false, 'wire snapshot must omit recentOps');
    assert.ok(maxSnap.tasks.length >= 250, 'expected full 250 SQLite threads plus unlinked dispatch tasks');
    assert.equal('rawTitle' in maxSnap.tasks[0], false, 'wire snapshot tasks must omit rawTitle');
    assert.equal('summary' in maxSnap.tasks[0], false, 'wire snapshot tasks must omit per-task summary');
    assert.ok(maxSnap.managedAgents.length <= 60, 'wire snapshot must cap managedAgents at 60');
    assert.ok((maxSnap.managedAgents[0]?.summary || '').length <= 481, 'wire snapshot must truncate long agent summaries');

    const unchanged = (await mcp.rpc('tools/call', {
      name: 'console_snapshot',
      arguments: { limit: 250, ifVersion: maxSnap.version },
    })).structuredContent;
    assert.equal(unchanged.unchanged, true);
    assert.ok(Buffer.byteLength(JSON.stringify(unchanged), 'utf8') < 256, 'unchanged ifVersion response must stay < 256 B');
  } finally {
    await mcp.stop();
    cleanupTempDir(tmp);
  }
});

test('CI, Release workflows, and package-release.sh cover all test-*.mjs suites and optional markdown layout', () => {
  const testSuites = fs.readdirSync(__dirname).filter(f => /^test-.*\.mjs$/.test(f));
  assert.ok(testSuites.includes('test-agent-invariants.mjs'));
  assert.ok(testSuites.includes('test-perf-accuracy.mjs'));

  for (const wfRel of ['.github/workflows/ci.yml', '.github/workflows/release.yml']) {
    const wf = fs.readFileSync(path.join(ROOT, wfRel), 'utf8');
    const runsAllGlob = /tests\/test-\*\.mjs/.test(wf);
    if (!runsAllGlob) {
      for (const suite of testSuites) {
        assert.ok(
          wf.includes(`tests/${suite}`),
          `${wfRel} does not execute tests/${suite} — use tests/test-*.mjs so new suites are never skipped`,
        );
      }
    }
  }

  const pkgScript = fs.readFileSync(path.join(ROOT, 'scripts', 'package-release.sh'), 'utf8');
  assert.match(pkgScript, /\[\[\s*-d\s+"\$ROOT_DIR\/docs"\s*\]\]/, 'package-release.sh must copy docs/ conditionally');
  assert.match(pkgScript, /\bAGENTS\.md\b/, 'package-release.sh root file list must include AGENTS.md when present');
});

test('markdown links, SKILL frontmatter, references/ isolation, and INSTALL_SKILL.md commands are valid', () => {
  const pkgVersion = JSON.parse(fs.readFileSync(path.join(CONSOLE_ROOT, 'package.json'), 'utf8')).version;
  const mdFiles = walkFiles(ROOT, (_f, name) => name.endsWith('.md'));
  const brokenLinks = [];

  for (const mdFile of mdFiles) {
    const relFile = path.relative(ROOT, mdFile).replace(/\\/g, '/');
    const raw = fs.readFileSync(mdFile, 'utf8');

    // 1. Forbid skill name: YAML frontmatter inside any references/*.md file
    if (/(?:^|\/)references\/[^/]+\.md$/.test(relFile)) {
      const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      assert.ok(
        !fm || !/^\s*name\s*:/m.test(fm[1]),
        `${relFile} must not declare skill YAML frontmatter ("name:") inside references/`,
      );
    }

    // 2. Validate SKILL.md frontmatter & English-only policy
    if (path.basename(mdFile) === 'SKILL.md') {
      const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      assert.ok(fm, `${relFile} must start with YAML frontmatter (--- ... ---)`);
      assert.match(fm[1], /^\s*name\s*:\s*\S+/m, `${relFile} frontmatter must declare name`);
      assert.match(fm[1], /^\s*description\s*:/m, `${relFile} frontmatter must declare description`);
      assert.doesNotMatch(raw, /\p{Script=Han}/u, `${relFile} must stay English-only`);
    }

    // 3. Validate relative links (both in repo and within installable plugin/skill boundaries)
    const stripped = raw.replace(/`{3,}[\s\S]*?`{3,}/g, '').replace(/`[^`\n]+`/g, '');
    const pluginOrSkillRootMatch = relFile.match(/^(plugins\/[^/]+|skills\/[^/]+)\//);
    const boundaryRoot = pluginOrSkillRootMatch ? path.join(ROOT, pluginOrSkillRootMatch[1]) : null;

    for (const m of stripped.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      const target = m[1].trim();
      if (/^(?:https?:|mailto:|ui:|conversation:|file:|#)/i.test(target)) continue;
      const cleanTarget = target.split('#')[0].split('?')[0];
      if (!cleanTarget) continue;
      const resolved = path.resolve(path.dirname(mdFile), cleanTarget);
      if (!fs.existsSync(resolved)) {
        brokenLinks.push(`${relFile} -> ${target} (missing ${path.relative(ROOT, resolved)})`);
        continue;
      }
      if (boundaryRoot) {
        const relToBoundary = path.relative(boundaryRoot, resolved);
        if (relToBoundary.startsWith('..') || path.isAbsolute(relToBoundary)) {
          brokenLinks.push(
            `${relFile} -> ${target} escapes ${pluginOrSkillRootMatch[1]}/ and will break after installation`,
          );
        }
      }
    }
  }

  assert.equal(
    brokenLinks.length,
    0,
    `Broken or boundary-escaping relative markdown links:\n${brokenLinks.join('\n')}`,
  );

  // 4. Validate docs/DOCTOR.md --expected-version examples if present
  const doctorDoc = path.join(ROOT, 'docs', 'DOCTOR.md');
  if (fs.existsSync(doctorDoc)) {
    const doctorText = fs.readFileSync(doctorDoc, 'utf8');
    for (const m of doctorText.matchAll(/--expected-version\s+([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)/g)) {
      assert.equal(
        m[1],
        pkgVersion,
        `docs/DOCTOR.md --expected-version ${m[1]} drifted from package.json version ${pkgVersion}`,
      );
    }
  }

  // 5. Validate INSTALL_SKILL.md command & flag contract if present
  const installSkillPath = path.join(ROOT, 'INSTALL_SKILL.md');
  if (fs.existsSync(installSkillPath)) {
    const installSkill = fs.readFileSync(installSkillPath, 'utf8');
    for (const line of installSkill.split(/\r?\n/)) {
      if (line.includes('config.toml')) {
        assert.match(
          line,
          /\b(?:never|do\s+not|don't|without)\b/i,
          `INSTALL_SKILL.md must never instruct modifying ~/.codex/config.toml: ${line}`,
        );
      }
    }
    const installHelp = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'install.mjs'), '--help'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(installHelp.status, 0);
    for (const flag of ['--console-only', '--all']) {
      assert.ok(installSkill.includes(flag), `INSTALL_SKILL.md must document ${flag}`);
      assert.ok(installHelp.stdout.includes(flag), `scripts/install.mjs --help must accept ${flag}`);
    }
    for (const scriptRel of ['scripts/install.sh', 'scripts/install.ps1', 'scripts/doctor.mjs']) {
      const normalized = installSkill.replace(/\\/g, '/');
      assert.ok(normalized.includes(scriptRel), `INSTALL_SKILL.md must reference ${scriptRel}`);
      assert.ok(fs.existsSync(path.join(ROOT, scriptRel)), `Missing script referenced by INSTALL_SKILL.md: ${scriptRel}`);
    }
  }
});

test('post-ablation markdown deletions and strict byte budgets stay enforced', () => {
  for (const removedRel of [
    'docs/ARCHITECTURE.md',
    'docs/BLACKBOARD.md',
    'docs/CAPABILITIES.md',
    'docs/CU_BRIDGE.md',
    'docs/DOCTOR.md',
    'docs/V2_UPGRADE_SPEC.md',
    'plugins/codex-auto-router/references/routing.zh-CN.md',
    'plugins/codex-console/skills/codex-console/references/console.zh-CN.md',
  ]) {
    assert.equal(
      fs.existsSync(path.join(ROOT, removedRel)),
      false,
      `Pruned markdown file must stay deleted: ${removedRel}`,
    );
  }

  const budgets = [
    ['AGENTS.md', 600],
    ['INSTALL_SKILL.md', 700],
    ['plugins/codex-auto-router/rules/AGENTS.md', 1200],
    ['skills/multi-agent-dispatch/SKILL.md', 1300],
    ['plugins/codex-console/skills/codex-console/SKILL.md', 900],
  ];
  for (const [rel, maxBytes] of budgets) {
    const full = path.join(ROOT, rel);
    assert.ok(fs.existsSync(full), `Required runtime/root markdown file missing: ${rel}`);
    const bytes = fs.statSync(full).size;
    assert.ok(bytes <= maxBytes, `${rel} exceeded byte budget (${bytes} > ${maxBytes})`);
  }

  const installSkillLines = fs.readFileSync(path.join(ROOT, 'INSTALL_SKILL.md'), 'utf8').trimEnd().split(/\r?\n/);
  assert.ok(installSkillLines.length <= 12, `INSTALL_SKILL.md must stay <= 12 lines (got ${installSkillLines.length})`);
});

test('redactSensitiveText redacts API/GitHub secrets without corrupting task-* or disk-* IDs', () => {
  const openaiLike = ['sk', 'proj', 'abc12345678901234567890'].join('-') + '-';
  const antLike = ['sk', 'ant', 'xyz12345678901234567890'].join('-');
  const ghLike = ['ghp', '1234567890abcdefghij123456'].join('_');
  const sample = [
    `token=${openaiLike}`,
    `raw ${antLike}`,
    ghLike,
    'task-20261206-164640-e8cd34abcdef01234567',
    'disk-1234567890123456789012',
  ].join(' | ');
  const redacted = redactSensitiveText(sample);
  assert.equal(redacted.includes(openaiLike), false);
  assert.equal(redacted.includes(antLike), false);
  assert.equal(redacted.includes(ghLike), false);
  assert.ok(redacted.includes('token=[REDACTED_KEY]'));
  assert.ok(redacted.includes('[REDACTED_GH_TOKEN]'));
  assert.ok(redacted.includes('task-20261206-164640-e8cd34abcdef01234567'));
  assert.ok(redacted.includes('disk-1234567890123456789012'));
});
