import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registerConsoleActions } from '../plugins/codex-console/server/console-actions.mjs';
import { renderPixelCat } from '../plugins/codex-console/ui/cat-pet.js';

test('O7 renderPixelCat renders all 6 live states plus sleeping without inline Chinese in English mode', () => {
  const states = ['strolling', 'thinking', 'coding', 'reviewing', 'celebrating', 'blocked', 'sleeping'];
  for (const mode of states) {
    const html = renderPixelCat({ mode, locale: 'en' });
    assert.match(html, new RegExp(`class="cat-runway mode-${mode}\\b`));
    assert.doesNotMatch(html, /\p{Script=Han}/u);
  }
  assert.match(renderPixelCat({ mode: 'thinking', locale: 'en' }), /cat-badge thinking/);
  assert.match(renderPixelCat({ mode: 'coding', locale: 'en' }), /cat-badge spark/);
  assert.match(renderPixelCat({ mode: 'reviewing', locale: 'en' }), /cat-badge reviewing/);
  assert.match(renderPixelCat({ mode: 'celebrating', locale: 'en' }), /cat-badge celebrating/);
  assert.match(renderPixelCat({ mode: 'blocked', locale: 'en' }), /cat-badge blocked/);
});

test('O6 console_list_ports detects workspace-scoped server and console_stop_port enforces confirmStop and ownership', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wave4-ports-')));
  const wsDir = path.join(tmp, 'workspace');
  const otherDir = path.join(tmp, 'outside');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(otherDir, { recursive: true });

  const tools = new Map();
  const fakeStore = {
    dispatchFile: path.join(tmp, 'state.json'),
    _loadDispatchTasks: () => [],
    resolveThread: (id) => id === 'th-ports' ? { task: { id: 'th-ports', cwd: wsDir } } : { task: null },
  };
  registerConsoleActions(
    { registerTool: (name, _cfg, handler) => tools.set(name, handler) },
    { store: fakeStore, runner: { activeOps: new Map() }, consoleDb: {}, guarded: fn => fn, ok: (_t, data) => data, meta: {} },
  );

  // Spawn two tiny local HTTP servers from scripts inside wsDir vs otherDir
  // (using script files inside each directory ensures both POSIX cwd and Windows CommandLine match cleanly)
  const serverScript = 'import http from "node:http"; const s = http.createServer((q,r)=>r.end("ok")); s.listen(0, "127.0.0.1", () => console.log(s.address().port));';
  const insideScript = path.join(wsDir, 'dev-server.mjs');
  const outsideScript = path.join(otherDir, 'other-server.mjs');
  fs.writeFileSync(insideScript, serverScript);
  fs.writeFileSync(outsideScript, serverScript);
  const insideProc = spawn(process.execPath, [insideScript], { cwd: wsDir, stdio: ['ignore', 'pipe', 'pipe'] });
  const outsideProc = spawn(process.execPath, [outsideScript], { cwd: otherDir, stdio: ['ignore', 'pipe', 'pipe'] });

  try {
    const readPort = (child) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('port server startup timeout')), 5000);
      child.stdout.once('data', chunk => {
        clearTimeout(timer);
        resolve(Number(String(chunk).trim()));
      });
    });
    const [insidePort, outsidePort] = await Promise.all([readPort(insideProc), readPort(outsideProc)]);
    assert.ok(insidePort > 0 && outsidePort > 0);

    const listed = await tools.get('console_list_ports')({ threadId: 'th-ports' });
    assert.ok(listed.ports.some(p => p.pid === insideProc.pid && p.port === insidePort), `expected inside server ${insidePort} in ${JSON.stringify(listed.ports)}`);
    assert.ok(!listed.ports.some(p => p.pid === outsideProc.pid), 'outside process must NOT appear in workspace ports');

    // Reject without confirmStop: true
    await assert.rejects(
      () => tools.get('console_stop_port')({ threadId: 'th-ports', pid: insideProc.pid, confirmStop: false }),
      err => err.code === 'stop_port_confirmation',
    );
    // Reject killing outside process even with confirmStop: true
    await assert.rejects(
      () => tools.get('console_stop_port')({ threadId: 'th-ports', pid: outsideProc.pid, confirmStop: true }),
      err => err.code === 'port_not_owned',
    );

    // Stop workspace-owned process with confirmStop: true
    const stopped = await tools.get('console_stop_port')({ threadId: 'th-ports', pid: insideProc.pid, confirmStop: true });
    assert.equal(stopped.stopped, true);
    assert.equal(stopped.pid, insideProc.pid);
    assert.equal(stopped.port, insidePort);
    if (insideProc.exitCode === null && insideProc.signalCode === null) await once(insideProc, 'exit');
  } finally {
    const stopAndWait = async (child) => {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        await Promise.race([once(child, 'exit').catch(() => {}), new Promise(r => setTimeout(r, 2000))]);
      }
    };
    await Promise.all([stopAndWait(insideProc), stopAndWait(outsideProc)]);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});
