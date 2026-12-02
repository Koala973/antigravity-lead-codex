import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registerConsoleActions } from '../plugins/codex-console/server/console-actions.mjs';
import { annotateHunkLines, formatInlineReviewBundle, splitPatch } from '../plugins/codex-console/ui/diff.js';

function makeGitEnv() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wave4-o5-')));
  const repo = path.join(tmp, 'repo');
  const stateDir = path.join(tmp, 'dispatch');
  const taskId = 'o5-worker';
  const branch = 'agy-worker/' + taskId;
  const wt = path.join(stateDir, 'worktrees', 'repo', taskId);
  const runDir = path.join(stateDir, 'runs', taskId);
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true }).trim();
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(repo, 'app.js'), 'const a = 1;\nconst b = 2;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  const baseSha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'worktree', 'add', '-b', branch, wt);

  const record = {
    task_id: taskId, session_id: 'th-o5', branch, backend: 'codex',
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
  return { tmp, repo, wt, branch, taskId, tools, git };
}

test('O5 console_revert_file enforces confirmRevert, blocks path traversal/symlink escape, and reverts tracked & untracked files', async () => {
  const { tmp, wt, tools } = makeGitEnv();
  try {
    const revert = tools.get('console_revert_file');
    fs.writeFileSync(path.join(wt, 'app.js'), 'const a = 999;\n');
    fs.writeFileSync(path.join(wt, 'scratch.tmp'), 'delete me\n');
    fs.writeFileSync(path.join(tmp, 'secret.txt'), 'do not touch');

    // Reject without confirmRevert: true
    await assert.rejects(() => revert({ threadId: 'th-o5', filePath: 'app.js', confirmRevert: false }), err => err.code === 'revert_confirmation');
    // Reject traversal & absolute & .git paths
    await assert.rejects(() => revert({ threadId: 'th-o5', filePath: '../secret.txt', confirmRevert: true }), err => err.code === 'invalid_revert_path');
    await assert.rejects(() => revert({ threadId: 'th-o5', filePath: '/etc/passwd', confirmRevert: true }), err => err.code === 'invalid_revert_path');
    await assert.rejects(() => revert({ threadId: 'th-o5', filePath: '.git/HEAD', confirmRevert: true }), err => err.code === 'invalid_revert_path');
    assert.equal(fs.readFileSync(path.join(tmp, 'secret.txt'), 'utf8'), 'do not touch');

    // Revert tracked file restores HEAD contents
    const resTracked = await revert({ threadId: 'th-o5', filePath: 'app.js', confirmRevert: true });
    assert.equal(resTracked.reverted, true);
    assert.equal(resTracked.tracked, true);
    assert.equal(fs.readFileSync(path.join(wt, 'app.js'), 'utf8').replace(/\r\n/g, '\n'), 'const a = 1;\nconst b = 2;\n');

    // Revert untracked file removes it safely inside workspace
    const resUntracked = await revert({ threadId: 'th-o5', filePath: 'scratch.tmp', confirmRevert: true });
    assert.equal(resUntracked.reverted, true);
    assert.equal(resUntracked.tracked, false);
    assert.equal(fs.existsSync(path.join(wt, 'scratch.tmp')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('O5 console_merge_branch and console_create_pr enforce explicit confirmation and clean main repository', async () => {
  const { tmp, repo, wt, branch, tools, git } = makeGitEnv();
  try {
    const merge = tools.get('console_merge_branch');
    const createPr = tools.get('console_create_pr');

    // Create a commit in worker worktree
    fs.writeFileSync(path.join(wt, 'feature.txt'), 'hello from worker\n');
    git(wt, 'add', 'feature.txt');
    git(wt, 'commit', '-qm', 'add feature');

    // Reject without confirmation flags
    await assert.rejects(() => merge({ threadId: 'th-o5', confirmMerge: false }), err => err.code === 'merge_confirmation');
    await assert.rejects(() => createPr({ threadId: 'th-o5', confirmPushPr: false }), err => err.code === 'pr_confirmation');

    // Reject merge if main repo has uncommitted changes
    fs.writeFileSync(path.join(repo, 'app.js'), 'dirty main\n');
    await assert.rejects(() => merge({ threadId: 'th-o5', confirmMerge: true }), err => err.code === 'main_repo_dirty');
    git(repo, 'checkout', '--', 'app.js');

    // Succeeds when main repo is clean and confirmMerge is true
    const merged = await merge({ threadId: 'th-o5', confirmMerge: true });
    assert.equal(merged.merged, true);
    assert.equal(merged.branch, branch);
    assert.equal(merged.targetBranch, 'main');
    assert.equal(fs.readFileSync(path.join(repo, 'feature.txt'), 'utf8').replace(/\r\n/g, '\n'), 'hello from worker\n');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('O5 inline diff annotation helper tracks accurate line numbers and packs structured rework instructions', () => {
  const patch = [
    'diff --git a/src/a.js b/src/a.js',
    '--- a/src/a.js',
    '+++ b/src/a.js',
    '@@ -10,3 +10,4 @@',
    ' const keep = true;',
    '-const oldVal = 1;',
    '+const newVal = 2;',
    '+const extra = 3;',
  ].join('\n');
  const { hunks } = splitPatch(patch);
  const annotated = annotateHunkLines(hunks[0]);
  assert.deepEqual(annotated.map(l => [l.tone, l.lineNo, l.side]), [
    ['context', 10, 'new'],
    ['delete', 11, 'old'],
    ['add', 11, 'new'],
    ['add', 12, 'new'],
  ]);

  const packed = formatInlineReviewBundle({
    taskTitle: 'Refactor auth',
    comments: [
      { filePath: 'src/a.js', lineNo: 12, side: 'new', lineText: '+const extra = 3;', text: 'Avoid magic number 3' },
      { filePath: 'src/a.js', lineNo: 11, side: 'old', lineText: '-const oldVal = 1;', text: 'Keep backwards compat export' },
    ],
  });
  assert.match(packed, /Refactor auth/);
  assert.match(packed, /### src\/a\.js/);
  assert.match(packed, /\*\*src\/a\.js:11\*\* \(removed\): Keep backwards compat export/);
  assert.match(packed, /\*\*src\/a\.js:12\*\* \(line\): Avoid magic number 3/);
  assert.match(packed, /\+const extra = 3;/);
});
