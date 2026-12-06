import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { registerConsoleActions } from '../plugins/codex-console/server/console-actions.mjs';
import { safeGitArgs } from '../plugins/codex-console/server/git-args.mjs';
import { pathHasSymlink, realPath, samePath } from '../plugins/codex-console/server/path-utils.mjs';

const plugin = fileURLToPath(new URL('../plugins/codex-console/', import.meta.url));
const require = createRequire(path.join(plugin, 'package.json'));
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { toJsonSchemaCompat } = require('@modelcontextprotocol/sdk/server/zod-json-schema-compat.js');
const dispatch = fileURLToPath(new URL('../skills/multi-agent-dispatch/scripts/dispatch.py', import.meta.url));

test('managed action schemas serialize with the MCP SDK', () => {
  const tools = new Map();
  registerConsoleActions({ registerTool: (name, config) => tools.set(name, config) }, {
    store: {}, runner: {}, consoleDb: {}, guarded: handler => handler, ok: () => {}, meta: {},
  });
  assert.deepEqual([...tools.keys()].sort(), [
    'console_clean_worktree', 'console_create_pr', 'console_diagnostics', 'console_diff',
    'console_events', 'console_list_ports', 'console_merge_branch', 'console_revert_file',
    'console_review', 'console_stop', 'console_stop_port',
  ]);
  for (const [name, tool] of tools) {
    const schema = toJsonSchemaCompat(tool.inputSchema, { strictUnions: true, pipeStrategy: 'input' });
    assert.equal(schema.type, 'object', name);
    assert.doesNotThrow(() => JSON.stringify(schema), name);
  }
});

test('host Git arguments disable external helpers before inspecting a workspace', () => {
  assert.deepEqual(safeGitArgs(['status', '--short'], ['-C', 'workspace']),
    ['-C', 'workspace', '-c', 'core.fsmonitor=false', 'status', '--short']);
  for (const command of ['diff', 'show']) {
    assert.deepEqual(safeGitArgs([command, '--stat']),
      ['-c', 'core.fsmonitor=false', command, '--no-ext-diff', '--no-textconv', '--stat']);
  }
});

test('path comparisons resolve aliases, 8.3 names and Windows case without merging siblings', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wave3-paths-'));
  try {
    const target = path.join(tmp, 'target');
    const sibling = path.join(tmp, 'target-other');
    fs.mkdirSync(target);
    fs.mkdirSync(sibling);
    const alias = path.join(tmp, 'alias');
    fs.symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
    assert.ok(samePath(alias, target));
    assert.ok(samePath(alias, realPath(target)));
    assert.ok(!samePath(alias, sibling));
    if (process.platform === 'win32') {
      const short = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:WAVE3_TARGET).ShortPath'], {
        encoding: 'utf8', windowsHide: true, env: { ...process.env, WAVE3_TARGET: target },
      }).trim();
      assert.ok(samePath(short, target));
      assert.ok(samePath(target, target.toUpperCase()));
      assert.ok(samePath(target, target.toLowerCase()));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('managed actions over MCP stdio', async t => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wave3-actions-')));
  const repo = path.join(tmp, 'repository');
  const state = path.join(tmp, 'dispatch');
  const codex = path.join(tmp, 'codex');
  const dbDir = path.join(tmp, 'data');
  const gitTrace = path.join(tmp, 'git-trace.jsonl');
  const taskId = 'action-test';
  const threadId = 'action-thread';
  const wt = path.join(state, 'worktrees', 'repository', taskId);
  const run = path.join(state, 'runs', taskId);
  const branch = 'agy-worker/' + taskId;
  const secret = 'private-fixture-content-7531';
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (dir, name, contents) => fs.writeFileSync(path.join(dir, name), contents);
  for (const dir of [repo, run, codex]) fs.mkdirSync(dir, { recursive: true });
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  write(repo, 'tracked.txt', 'before\n');
  write(repo, '.gitattributes', '*.txt diff=fixture\n');
  write(repo, '.gitignore', 'ignored.cache\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'worktree', 'add', '-b', branch, wt);
  const record = { task_id: taskId, session_id: threadId, branch, backend: 'codex', worktree_path: wt,
    repo_root: repo, workdir: wt, original_cwd: repo, run_dir: run, isolation: 'worktree',
    status: 'completed', base_sha: git(repo, 'rev-parse', 'HEAD') };
  const save = (overrides = {}) => write(state, 'state.json', JSON.stringify({ tasks: { [taskId]: { ...record, ...overrides } } }));
  save();
  // The dry-run dispatcher requires a native executable on Windows; the MCP version probe still uses version.mjs.
  const script = path.join(tmp, 'dispatch-fixture.py');
  fs.writeFileSync(script, [
    'import os, pathlib, runpy, sys, time',
    'if sys.argv[1] == "review":',
    '    sys.argv.append("--dry-run")',
    '    os.environ["CODEX_BIN"] = sys.executable',
    '    runpy.run_path(' + JSON.stringify(dispatch) + ', run_name="__main__")',
    'elif sys.argv[1] == "run":',
    '    pathlib.Path("started").write_text("ready")',
    '    time.sleep(30)',
  ].join('\n'));
  const version = path.join(tmp, process.platform === 'win32' ? 'version.mjs' : 'version');
  fs.writeFileSync(version, '#!' + process.execPath + '\nconsole.log("codex-cli 1.2.3");', { mode: 0o700 });
  const client = new Client({ name: 'actions-test', version: '1' });
  let outsider;
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(plugin, 'bin/boot.mjs'), '--data-dir', dbDir],
      env: { ...process.env, CODEX_HOME: codex, AGY_DISPATCH_STATE_DIR: state, CODEX_BIN: version, AGY_DISPATCH_SCRIPT: script,
        API_TOKEN: secret, AGY_ALLOWED_ENV_VARS: 'GIT_TRACE2_EVENT', GIT_TRACE2_EVENT: gitTrace },
      stderr: 'inherit' }));
    const call = (name, args = {}) => client.callTool({ name, arguments: args });
    async function data(name, args) {
      const result = await call(name, args);
      assert.ok(!result.isError, JSON.stringify(result.content));
      return result.structuredContent;
    }
    async function error(name, args, code) {
      const result = await call(name, args);
      assert.equal(result.isError, true, name);
      if (code) assert.equal(result.structuredContent.code, code);
    }
    await t.test('diff and Git inspection work with repository-supplied helper settings', async () => {
      const keys = ['core.fsmonitor', 'diff.external', 'diff.fixture.textconv'];
      write(wt, 'tracked.txt', 'after\n');
      try {
        for (const key of keys) git(repo, 'config', '--local', key, path.join(tmp, 'missing-helper').replaceAll('\\', '/'));
        assert.equal(pathHasSymlink(path.parse(wt).root), false);
        if (process.platform === 'win32') {
          assert.equal(pathHasSymlink('\\\\?\\' + wt), false);
        }
        const { git: inspect } = await data('console_git_inspect', { threadId });
        assert.equal(inspect.isGit, true);
        assert.match(inspect.statusShort, /M tracked\.txt/);
        assert.match(inspect.diffStat, /tracked\.txt/);
        const diff = await data('console_diff', { threadId });
        assert.match(diff.files.find(file => file.path === 'tracked.txt').patch, /-before\n\+after/);
        const events = fs.readFileSync(gitTrace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        const commands = events.filter(event => event.event === 'start').map(event => event.argv);
        assert.ok(commands.some(args => args.includes('status')));
        assert.ok(commands.some(args => args.includes('--stat')));
        assert.ok(commands.some(args => args.includes('--name-only')));
        assert.ok(commands.some(args => args.includes('ls-tree')));
        assert.ok(commands.some(args => args.includes('cat-file')));
        assert.ok(!commands.some(args => args.includes('--no-index')));
        for (const args of commands) {
          assert.ok(args.includes('core.fsmonitor=false'), JSON.stringify(args));
          if (args.includes('diff')) {
            assert.ok(args.includes('--no-ext-diff') && args.includes('--no-textconv'), JSON.stringify(args));
          }
        }
        assert.ok(!events.some(event => event.event === 'child_start' && event.argv.some(arg => arg.includes('missing-helper'))));
      } finally {
        for (const key of keys) git(repo, 'config', '--local', '--unset', key);
        write(wt, 'tracked.txt', 'before\n');
      }
    });
    await t.test('diff and git inspection share scoped, byte-limited, redacted patches', async () => {
      write(wt, 'tracked.txt', 'after\n');
      git(wt, 'add', 'tracked.txt');
      write(wt, 'new file.txt', 'added\napi_key = "' + secret + '"\n');
      write(wt, '.env.local', secret);
      write(wt, 'wide.txt', '界'.repeat(60000));
      write(tmp, 'outside.txt', secret);
      fs.linkSync(path.join(tmp, 'outside.txt'), path.join(wt, 'linked.txt'));
      const diff = await data('console_diff', { threadId });
      assert.doesNotMatch(JSON.stringify(diff), new RegExp(secret));
      assert.ok(diff.files.find(f => f.path === 'tracked.txt').patch.includes('-before\n+after'));
      assert.ok(diff.files.find(f => f.path === 'new file.txt').patch.includes('+added\n+[REDACTED]'), JSON.stringify(diff.files.find(f => f.path === 'new file.txt')));
      const wide = diff.files.find(f => f.path === 'wide.txt');
      assert.ok(wide.truncated && diff.truncated && Buffer.byteLength(wide.patch) <= 64000);
      const { git: inspect } = await data('console_git_inspect', { cwd: wt });
      assert.deepEqual(inspect.files.map(f => f.patch), diff.files.map(f => f.patch));
      const limited = await data('console_git_inspect', { threadId, maxFiles: 2, maxPatchBytes: 15 });
      assert.equal(limited.git.files.length, 2);
      assert.ok(limited.git.truncated && limited.git.files.every(f => Buffer.byteLength(f.patch) <= 15));
      await error('console_diff', { threadId, cwd: tmp });
      await error('console_git_inspect', { cwd: tmp }, 'unsafe_path');
      await error('console_diff', { threadId: '../outside' }, 'session_not_found');
      save({ worktree_path: tmp });
      try { await error('console_diff', { threadId }, 'unsafe_path'); } finally { save(); }
    });
    await t.test('review returns a pollable read-only dispatch review', async () => {
      let { op } = await data('console_review', { threadId });
      assert.equal(op.mode, 'read-only');
      for (let i = 0; op.status === 'running' && i < 150; i++) {
        await delay(80);
        ({ op } = await data('console_get_op', { opId: op.id }));
      }
      assert.equal(op.status, 'succeeded', op.errorText);
      const report = JSON.parse(op.outputText);
      assert.equal(report.sandbox, 'read-only');
      assert.equal(report.approval_policy, 'never');
      assert.ok(samePath(report.workdir, wt), `${report.workdir} should resolve to ${wt}`);
      assert.ok(report.command.includes('sandbox_mode="read-only"'));
    });
    await t.test('stop targets only the registered process for the exact ID', async () => {
      outsider = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { windowsHide: true, stdio: 'ignore' });
      await once(outsider, 'spawn');
      save({ pid: outsider.pid, status: 'running' });
      await error('console_stop', { threadId }, 'operation_not_owned');
      const db = new DatabaseSync(path.join(dbDir, 'console.sqlite'));
      try {
        db.prepare("INSERT INTO console_ops(id,thread_id,op_type,prompt,status,started_at) VALUES (?,?,?,'','running',?)").run('foreign', threadId, 'spawn_worker', Date.now());
        const { op } = await data('spawn_codex_worker', { cwd: repo, prompt: 'Wait', taskId });
        for (let i = 0; !fs.existsSync(path.join(repo, 'started')) && i < 50; i++) await delay(60);
        assert.ok(fs.existsSync(path.join(repo, 'started')));
        await error('console_stop', { threadId: 'action-th' }, 'session_not_found');
        assert.equal((await data('console_stop', { threadId })).stopped, true);
        assert.equal((await data('console_get_op', { opId: op.id })).op.status, 'stopped');
        const syncedState = JSON.parse(fs.readFileSync(path.join(state, 'state.json'), 'utf8'));
        assert.equal(syncedState.tasks[taskId].status, 'stopped');
        assert.equal(db.prepare("SELECT status FROM console_ops WHERE id='foreign'").get().status, 'running');
        process.kill(outsider.pid, 0);
      } finally { db.close(); save(); }
    });
    await t.test('bounded event pages handle partial lines, replacement, truncation and unsafe paths', async () => {
      const file = path.join(run, 'events.jsonl');
      const line = i => JSON.stringify({ type: 'item.completed', text: String(i) }) + '\n';
      fs.writeFileSync(file, Array.from({ length: 103 }, (_, i) => line(i)).join(''));
      const get = cursor => data('console_events', { threadId: taskId, ...(cursor && { cursor }) });
      const first = await get();
      assert.equal(first.events.length, 100);
      assert.ok(first.hasMore);
      const end = await get(first.cursor);
      assert.deepEqual(end.events.map(e => e.text), ['100', '101', '102']);
      assert.equal(end.hasMore, false);
      save({ status: 'running' });
      fs.appendFileSync(file, '{"type":"turn.');
      const partial = await get(end.cursor);
      assert.deepEqual(partial.events, []);
      fs.appendFileSync(file, 'completed"}\n');
      assert.equal((await get(partial.cursor)).events[0].type, 'turn.completed');
      fs.renameSync(file, file + '.old');
      fs.writeFileSync(file, line('rotated'));
      const rotated = await get(end.cursor);
      assert.ok(rotated.reset);
      assert.equal(rotated.events[0].text, 'rotated');
      fs.writeFileSync(file, line('short'));
      assert.ok((await get(rotated.cursor)).reset);
      fs.writeFileSync(file, 'x'.repeat(75000) + '\n' + line('after oversized line'));
      const huge = await get();
      assert.ok(huge.hasMore);
      assert.equal((await get(huge.cursor)).events[0].text, 'after oversized line');
      fs.unlinkSync(file);
      fs.linkSync(path.join(tmp, 'outside.txt'), file);
      await error('console_events', { threadId }, 'unsafe_path');
      save({ run_dir: tmp });
      try { await error('console_events', { threadId }, 'unsafe_path'); } finally { save(); }
    });
    await t.test('diagnostics export only allowlisted config and failure metadata', async () => {
      const db = new DatabaseSync(path.join(dbDir, 'console.sqlite'));
      try {
        db.prepare("INSERT INTO console_ops(id,thread_id,op_type,prompt,status,error_text,output_text,meta_json,started_at) VALUES ('failed',?,?,?,'failed',?,?,?,?)")
          .run(secret, secret, secret, secret, secret, JSON.stringify({ token: secret }), Date.now());
      } finally { db.close(); }
      const { bundle } = await data('console_diagnostics');
      assert.equal(bundle.nodeVersion, process.version);
      assert.equal(bundle.codexVersion, '1.2.3');
      assert.equal(bundle.os.platform, process.platform);
      assert.equal(bundle.schema.stateDbExists, false);
      assert.equal(bundle.config.ui.locale, 'en');
      assert.equal(bundle.recentFailures[0].opType, 'other');
      assert.doesNotMatch(JSON.stringify(bundle), new RegExp(secret + '|token|password|api_key|private_key', 'i'));
    });
    await t.test('cleanup protects dirty, ignored and unmerged work before removing an exact worktree', async () => {
      const clean = args => data('console_clean_worktree', { threadId, ...args });
      await error('console_clean_worktree', { threadId, confirmUnmerged: true }, 'WORKTREE_DIRTY');
      assert.ok(fs.existsSync(path.join(wt, 'new file.txt')));
      for (const name of ['new file.txt', '.env.local', 'wide.txt', 'linked.txt']) fs.unlinkSync(path.join(wt, name));
      git(wt, 'commit', '-qm', 'worker changes');
      write(wt, 'ignored.cache', 'preserve');
      await error('console_clean_worktree', { threadId, confirmUnmerged: true }, 'WORKTREE_DIRTY');
      assert.equal(fs.readFileSync(path.join(wt, 'ignored.cache'), 'utf8'), 'preserve');
      fs.unlinkSync(path.join(wt, 'ignored.cache'));
      assert.deepEqual(await clean({}), { requiresConfirmation: true, branch });
      assert.ok(fs.existsSync(wt));
      save({ worktree_path: repo });
      try { await error('console_clean_worktree', { threadId, confirmUnmerged: true }, 'unsafe_path'); } finally { save(); }
      assert.equal((await clean({ confirmUnmerged: true })).cleaned, true);
      const afterCleanState = JSON.parse(fs.readFileSync(path.join(state, 'state.json'), 'utf8'));
      assert.equal(afterCleanState.tasks[taskId].status, 'cleaned');
      assert.ok(fs.existsSync(repo) && !fs.existsSync(wt));
      assert.ok(!git(repo, 'branch', '--list', branch));
      git(repo, 'worktree', 'add', '-b', branch, wt);
      assert.equal((await clean({})).cleaned, true);
    });
    await t.test('lazy diff, single-file diff, multi-turn events, verified external stop, and confirmDirty cleanup', async () => {
      git(repo, 'worktree', 'add', '-b', branch, wt);
      save({ status: 'completed', worktree_path: wt, branch, active_run_dir: null });
      // Binary extension skips git diff --no-index and returns Binary file.
      write(wt, 'shot.png', 'not-really-png-but-binary-ext');
      write(wt, 'note.md', 'hello\n');
      const singleBin = await data('console_diff', { threadId, filePath: 'shot.png' });
      assert.equal(singleBin.files[0].binary, true);
      assert.equal(singleBin.files[0].patch, 'Binary file.');
      assert.equal(singleBin.files[0].xy, '??');
      assert.ok(singleBin.files[0].absPath.endsWith('shot.png'));
      // summaryOnly returns lazy entries with xy and absPath and zero patches
      const lazy = await data('console_diff', { threadId, summaryOnly: true });
      assert.equal(lazy.lazy, true);
      assert.ok(lazy.files.every(f => f.lazy === true && f.patch === '' && Boolean(f.xy) && Boolean(f.absPath)));
      const singleNote = await data('console_diff', { threadId, filePath: 'note.md' });
      assert.match(singleNote.files[0].patch, /\+hello/);
      // Multi-turn events reads latest turn-* directory instead of stale root events.jsonl
      const turnDir = path.join(run, 'turn-20261201-010101-abcdef');
      fs.mkdirSync(turnDir, { recursive: true });
      fs.writeFileSync(path.join(run, 'events.jsonl'), JSON.stringify({ type: 'error', message: 'stale turn 1' }) + '\n');
      fs.writeFileSync(path.join(turnDir, 'events.jsonl'), JSON.stringify({ type: 'turn.completed', text: 'fresh turn 2' }) + '\n');
      save({ active_run_dir: turnDir, status: 'completed' });
      const turnEv = await data('console_events', { threadId });
      assert.equal(turnEv.events.length, 1);
      assert.equal(turnEv.events[0].text, 'fresh turn 2');
      // Verified external CLI worker stop (POSIX) terminates verified dispatch.py/codex command and updates state
      if (process.platform !== 'win32') {
        const fakeWorker = spawn(
          process.execPath,
          ['-e', 'setInterval(()=>{},1000)', 'dispatch.py', '--task-id', taskId, '--run-dir', run],
          { detached: true, stdio: 'ignore' },
        );
        await once(fakeWorker, 'spawn');
        save({ pid: fakeWorker.pid, status: 'running' });
        const stopRes = await data('console_stop', { threadId });
        assert.equal(stopRes.stopped, true);
        const stAfterStop = JSON.parse(fs.readFileSync(path.join(state, 'state.json'), 'utf8'));
        assert.equal(stAfterStop.tasks[taskId].status, 'stopped');
        assert.equal(stAfterStop.tasks[taskId].pid, null);
      }
      // Dirty worktree force cleanup requires confirmDirty: true and updates state.json to cleaned
      save({ status: 'completed' });
      await error('console_clean_worktree', { threadId, confirmUnmerged: true }, 'WORKTREE_DIRTY');
      const forceCleaned = await data('console_clean_worktree', { threadId, confirmUnmerged: true, confirmDirty: true });
      assert.equal(forceCleaned.cleaned, true);
      assert.ok(!fs.existsSync(wt));
      const stAfterClean = JSON.parse(fs.readFileSync(path.join(state, 'state.json'), 'utf8'));
      assert.equal(stAfterClean.tasks[taskId].status, 'cleaned');
    });
  } finally {
    if (outsider && outsider.exitCode === null) outsider.kill();
    await client.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});
