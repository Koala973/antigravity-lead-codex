import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

const plugin = new URL('../plugins/codex-console/', import.meta.url);
const require = createRequire(new URL('package.json', plugin));
const { JSDOM, VirtualConsole } = require('jsdom');
const html = readFileSync(new URL('dist/app.html', plugin), 'utf8');

const THREAD = 'managed-thread';
const AGENT = 'managed-agent';
const now = Date.now();
const managed = {
  id: THREAD, shortId: 'managed', title: 'Example task', status: { code: 'running' },
  updatedAtMs: now - 120_000, changeKeys: [], isAgyDispatched: true, isManagedDispatch: true,
  dispatchTask: { status: 'running', isolation: 'worktree' },
};
const agent = {
  id: AGENT, taskId: AGENT, threadId: THREAD, title: 'Example agent', status: 'running',
  worktreePath: '/example/task', isolation: 'worktree', worktreeExists: true,
};
const desktop = {
  id: 'desktop-thread', title: 'Desktop task', status: { code: 'idle' },
  updatedAtMs: now, changeKeys: [],
};
const message = (id, type, text) => ({ id, type, text, turnId: 'turn-1', createdAtMs: now });
const patch = [
  'diff --git a/app.js b/app.js', '--- a/app.js', '+++ b/app.js',
  '@@ -1,1 +1,1 @@', '-const first = 1;', '+const first = 2;',
  '@@ -8,1 +8,1 @@', '-const last = 1;', '+const last = "<img onerror=bad()>";', '',
].join('\n');

async function until(condition, description) {
  const timeout = Date.now() + 5000;
  while (Date.now() < timeout) {
    if (condition()) return;
    await delay(10);
  }
  assert.fail('Timed out waiting for ' + description);
}

async function mount(context, { caps = { message: {}, downloadFile: {} }, overrides = {}, hostContext = {} } = {}) {
  const virtualConsole = new VirtualConsole();
  const errors = [];
  virtualConsole.on('jsdomError', error => {
    if (error.type !== 'css parsing') errors.push(error);
  });
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://example.test', virtualConsole });
  const { window } = dom;
  const { document } = window;
  const model = {
    task: structuredClone(managed),
    agent: structuredClone(agent),
    messages: [message('prompt', 'userMessage', 'Do the work'), message('trace', 'reasoning', 'Private trace'), message('reply', 'agentMessage', 'Work done')],
    ops: [],
    prefs: {},
  };
  const calls = [];
  const rpc = [];
  const pendingExchanges = new Set();
  const get = selector => document.querySelector(selector);
  const click = selector => {
    const node = get(selector);
    assert.ok(node, selector);
    node.click();
  };
  const select = (selector, value) => {
    const input = get(selector);
    input.value = value;
    input.dispatchEvent(new window.Event('change', { bubbles: true }));
  };
  const snapshot = () => ({
    connected: true,
    stats: { visibleThreads: 2, runningCount: Number(model.task.status.code === 'running'), runningOpsCount: 0, goalBlockedCount: 0, managedCount: 1, collabCount: 0 },
    tasks: [model.task, desktop], managedAgents: [model.agent], uiPrefs: model.prefs,
    quota: { available: true, windows: [{ windowMinutes: 300, remainingPercent: 80, usedPercent: 20, resetsAtMs: now + 3600000 }], bottleneck: { remainingPercent: 80 }, updatedAtMs: now },
  });
  const defaultTools = {
    console_snapshot: snapshot,
    get_codex_task_detail: ({ threadId }) => ({
      task: threadId === THREAD ? model.task : desktop, messages: model.messages, ops: model.ops,
      git: { isGit: true, files: [{ file: 'app.js', xy: ' M', absPath: '/example/task/app.js' }] },
    }),
    console_ui_prefs: ({ action, prefs }) => {
      model.prefs = action === 'reset' ? {} : { ...model.prefs, ...prefs };
      return { uiPrefs: model.prefs };
    },
    console_refresh_quota: () => ({}),
    console_diff: () => ({ files: [{ path: 'app.js', patch }] }),
    console_events: ({ cursor }) => cursor === undefined
      ? { cursor: 5, events: [{ type: 'turn.started', text: 'Initial live log' }] }
      : { cursor, events: [] },
    console_stop: () => {
      model.task.status.code = model.task.dispatchTask.status = model.agent.status = 'stopped';
      return { stopped: true };
    },
    console_clean_worktree: ({ confirmUnmerged }) => {
      if (!confirmUnmerged) return { requiresConfirmation: true };
      model.task.dispatchTask.status = model.agent.status = 'cleaned';
      model.agent.worktreeExists = false;
      return { cleaned: true };
    },
    console_review: () => {
      const op = { id: 'review-op', opType: 'code_review', status: 'succeeded', startedAt: now, outputText: 'Review result' };
      model.ops = [op];
      return { op };
    },
    console_diagnostics: () => ({ bundle: { platform: 'fixture', token: '[redacted]' } }),
    console_toggle_pin: ({ threadId, pinned, hidden, settled, customTitle }) => {
      const target = threadId === THREAD ? model.task : desktop;
      if (hidden !== undefined) target.hidden = hidden;
      if (settled !== undefined) {
        target.settled = settled;
        target.status = settled ? { code: 'settled', label: 'Settled', tone: 'muted' } : { code: 'idle', label: 'Ready', tone: 'muted' };
      }
      if (hidden === true || settled === true) target.pinned = false;
      else if (pinned !== undefined) target.pinned = pinned;
      if (customTitle !== undefined) target.title = target.customTitle = customTitle || target.title;
      return { pref: { threadId, pinned: Boolean(target.pinned), hidden: Boolean(target.hidden), settled: Boolean(target.settled), customTitle: target.customTitle || null }, stoppedActive: Boolean(settled) };
    },
    console_check_update: () => ({
      updateInfo: {
        status: 'up_to_date', currentVersion: '2.0.0', installedVersion: '2.0.0',
        latestVersion: '2.0.0', hasUpdate: false, restartRequired: false, autoCheckDue: false,
        checkedAtMs: now, releaseNotes: '', releaseUrl: 'https://github.com/Koala973/antigravity-lead-codex/releases/tag/v2.0.0',
      },
    }),
    console_apply_update: () => ({
      updated: false, alreadyUpToDate: true, previousVersion: '2.0.0', installedVersion: '2.0.0',
      restartRequired: false,
      updateInfo: { status: 'up_to_date', currentVersion: '2.0.0', installedVersion: '2.0.0', latestVersion: '2.0.0', hasUpdate: false, restartRequired: false, autoCheckDue: false },
    }),
  };
  window.matchMedia = () => ({ matches: false, addEventListener() {} });
  window.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  const postMessage = async request => {
    rpc.push(request);
    if (request.id === undefined) return;
    let result;
    if (request.method === 'ui/initialize') {
      result = {
        protocolVersion: request.params.protocolVersion,
        hostInfo: { name: 'DOM fixture', version: '1' },
        hostCapabilities: caps,
        hostContext,
      };
    } else if (request.method === 'tools/call') {
      const { name, arguments: args } = request.params;
      const implementation = overrides[name] || defaultTools[name];
      calls.push({ name, args });
      if (!implementation) {
        errors.push(new Error('Unexpected tool ' + name));
        result = { isError: true, content: [{ type: 'text', text: 'Unexpected tool ' + name }] };
      } else {
        const reply = await implementation(args, model);
        result = reply.isError ? reply : { content: [], structuredContent: reply };
      }
    } else {
      result = {};
    }
    window.dispatchEvent(new window.MessageEvent('message', {
      source: window, data: { jsonrpc: '2.0', id: request.id, result },
    }));
  };
  window.postMessage = request => {
    const exchange = postMessage(request);
    pendingExchanges.add(exchange);
    exchange.then(
      () => pendingExchanges.delete(exchange),
      error => {
        pendingExchanges.delete(exchange);
        errors.push(error);
      },
    );
    return exchange;
  };
  context.after(async () => {
    const teardownId = 'dom-fixture-teardown';
    window.dispatchEvent(new window.MessageEvent('message', {
      source: window,
      data: { jsonrpc: '2.0', id: teardownId, method: 'ui/resource-teardown', params: {} },
    }));
    await until(() => rpc.some(request => request.id === teardownId && !request.method), 'app teardown');
    // A response can release follow-up RPCs. Drain until the view is completely quiet.
    while (pendingExchanges.size) await Promise.allSettled([...pendingExchanges]);
    window.close();
    assert.deepEqual(errors, []);
  });
  assert.equal(document.documentElement.lang, 'en');
  assert.equal(get('.boot-loading').textContent, 'Connecting…');
  // JSDOM does not execute module scripts. The bundle has no runtime imports.
  const script = get('script[type="module"]').textContent.replaceAll('import.meta.url', JSON.stringify(document.URL));
  window.eval(script);
  try {
    await until(() => get('.msg-card.latest') || get('.boot-loading')?.textContent.startsWith('Could not'), 'initial task history');
  } catch {
    assert.fail('App did not render history. RPC methods: ' + rpc.map(request => request.method).join(', '));
  }
  assert.ok(get('.msg-card.latest'), get('.boot-loading')?.textContent);
  return { document, get, click, select, window, model, calls, rpc };
}

test('built app initializes in English and saves and applies locale without reloading', async context => {
  const { document, get, click, select, window, model, calls } = await mount(context);
  assert.match(get('.doc-title').textContent, /Example task/);
  assert.match(get('.quota-popover').textContent, /5-hour quota/);
  assert.match(get('.task-row-time').textContent, /2 min/);
  click('#tab-settings');
  assert.match(get('.settings-scroll').textContent, /Setup status/);
  click('#btnCatPet');
  assert.equal(get('.cat-meow').textContent, 'Meow~');
  select('#uiLocale', 'zh-CN');
  await until(() => !get('#uiLocale').disabled, 'preference save');
  assert.equal(document.documentElement.lang, 'zh-CN');
  assert.match(get('.settings-scroll').textContent, /开箱状态/);
  assert.match(get('.quota-popover').textContent, /5 小时额度/);
  assert.equal(get('.cat-meow').textContent, '喵~');
  assert.equal(model.prefs.locale, 'zh-CN');
  assert.equal(calls.find(call => call.name === 'console_ui_prefs').args.prefs.locale, 'zh-CN');
  click('#tab-tasks');
  assert.match(get('.task-row-time').textContent, /分钟前/);
  click('#tab-settings');
  select('#uiLocale', 'en');
  await until(() => document.documentElement.lang === 'en' && !get('#uiLocale').disabled, 'English locale');
  assert.equal(window.document, document);
});

test('settings save Ultra and Persistent and preserve the selection across locales', async context => {
  const { get, click, select, model } = await mount(context);
  click('#tab-settings');
  const effort = '#prefDefaultEffort';
  assert.equal(get(effort).value, 'auto');
  assert.deepEqual(Array.from(get(effort).options, option => option.textContent).slice(-3), ['Max', 'Ultra', 'Persistent']);
  for (const value of ['ultra', 'persistent']) {
    select(effort, value);
    await until(() => model.prefs.defaultEffort === value && !get(effort).disabled, 'save ' + value);
    assert.equal(get(effort).value, value);
  }
  select('#uiLocale', 'zh-CN');
  await until(() => model.prefs.locale === 'zh-CN' && !get('#uiLocale').disabled, 'switch locale');
  assert.equal(get(effort).value, 'persistent');
  assert.deepEqual(Array.from(get(effort).options, option => option.textContent).slice(-2), ['超高', '持久']);
});

test('unchanged refresh keeps DOM identity and a changed history preserves focus, scroll and disclosure state', async context => {
  const { document, get, click, window, model, calls } = await mount(context);
  const group = get('.trace-group');
  const row = get('.trace-row');
  group.open = row.open = true;
  click('[data-toggle-bucket="done"]');
  assert.equal(get('[data-toggle-bucket="done"]').getAttribute('aria-expanded'), 'false');
  const composer = get('#composerInput');
  composer.focus();
  composer.value = 'keep this draft';
  composer.setSelectionRange(3, 8);
  composer.dispatchEvent(new window.Event('input', { bubbles: true }));

  // Supply deterministic layout measurements. JSDOM owns the real DOM and scroll state.
  const rect = (top, height) => ({ top, bottom: top + height, height });
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.matches('.detail-scroll')) return rect(40, 260);
    const entry = this.closest('[data-history-order] > *');
    if (entry) {
      const index = Array.from(entry.parentElement.children).indexOf(entry);
      const scroll = this.closest('.detail-scroll');
      return rect(40 + index * 100 - scroll.scrollTop, 100);
    }
    return rect(0, 0);
  };
  window.HTMLElement.prototype.getClientRects = function () {
    return [this.getBoundingClientRect()];
  };
  const scroll = get('.detail-scroll');
  scroll.scrollTop = 125;
  click('#btnRefresh');
  await until(() => get('#btnRefresh').textContent === '↻' && calls.filter(call => call.name === 'console_snapshot').length >= 2, 'unchanged refresh');
  assert.equal(get('#composerInput'), composer);
  assert.equal(get('.detail-scroll'), scroll);
  assert.equal(get('.trace-group'), group);
  assert.equal(get('.trace-row'), row);
  assert.equal(scroll.scrollTop, 125);

  model.messages.push(message('new', 'agentMessage', 'New reply'));
  click('#btnRefresh');
  await until(() => get('.msg-card.latest .msg-body').textContent === 'New reply', 'changed history');
  assert.equal(document.activeElement, composer);
  assert.equal(composer.value, 'keep this draft');
  assert.equal(composer.selectionStart, 3);
  assert.equal(composer.selectionEnd, 8);
  assert.equal(get('.detail-scroll').scrollTop, 225);
  assert.ok(get('.trace-group').open);
  assert.ok(get('.trace-row').open);
  assert.equal(get('[data-toggle-bucket="done"]').getAttribute('aria-expanded'), 'false');
});

test('Changes opens escaped inline diff, retains disclosure and sends only the checked hunk', async context => {
  const { get, click, calls, rpc } = await mount(context);
  click('[data-subtab="git"]');
  await until(() => get('.diff-patch'), 'inline diff');
  assert.equal(calls.find(call => call.name === 'console_diff').args.threadId, THREAD);
  assert.equal(get('#btnSendReview').disabled, true);
  click('.diff-patch summary');
  assert.equal(get('.diff-patch').open, true);
  assert.equal(get('.diff-code img'), null);
  assert.match(get('.diff-hunk:last-child .diff-add').textContent, /<img onerror=bad\(\)>/);
  assert.match(get('.diff-delete').textContent, /^-const first/);
  click('.diff-hunk:last-child [data-review-selection]');
  assert.equal(get('#btnSendReview').disabled, false);
  assert.equal(get('.diff-patch').open, true);
  click('#btnRefreshDiff');
  await until(() => !get('#btnRefreshDiff').disabled, 'refreshed diff');
  assert.equal(get('.diff-patch').open, true);
  assert.equal(get('.diff-hunk:last-child input').checked, true);
  click('#btnSendReview');
  await until(() => rpc.some(request => request.method === 'ui/message') && get('.toast'), 'sent review');
  const sent = rpc.find(request => request.method === 'ui/message').params.content[0].text;
  assert.match(sent, /Review selections for Example task/);
  assert.match(sent, /--- a\/app\.js/);
  assert.match(sent, /const last/);
  assert.doesNotMatch(sent, /const first/);
});

test('task and subagent actions stop managed runs, open reviews and require explicit unmerged confirmation', async context => {
  const { get, click, model, calls } = await mount(context);
  click('#task-action-stop');
  await until(() => get('#task-action-review') && get('#btnRefresh').textContent === '↻', 'stopped task');
  assert.equal(calls.find(call => call.name === 'console_stop').args.threadId, THREAD);

  click('#tab-subagents');
  click('#task-action-review');
  await until(() => get('.detail-scroll').textContent.includes('Review result'), 'review result');
  assert.equal(calls.find(call => call.name === 'console_review').args.threadId, THREAD);
  assert.equal(get('[data-subtab="ops"]').classList.contains('active'), true);

  click('#tab-subagents');
  click('#task-action-clean');
  await until(() => get('#btnConfirmCleanup'), 'cleanup confirmation');
  const cleanCalls = () => calls.filter(call => call.name === 'console_clean_worktree');
  assert.deepEqual(cleanCalls().map(call => call.args.confirmUnmerged), [false]);
  click('#btnCancelCleanup');
  assert.equal(get('#btnConfirmCleanup'), null);
  assert.equal(model.agent.worktreeExists, true);
  click('#task-action-clean');
  await until(() => get('#btnConfirmCleanup'), 'cleanup confirmation after cancellation');
  click('#btnConfirmCleanup');
  await until(() => !get('#task-action-clean') && get('#btnRefresh').textContent === '↻', 'cleaned worktree');
  assert.deepEqual(cleanCalls().map(call => call.args.confirmUnmerged), [false, false, true]);
  assert.ok(cleanCalls().every(call => call.args.threadId === THREAD));
});

test('live log sends the previous cursor, appends events and applies resets', async context => {
  const batches = [
    { cursor: 12, events: [{ type: 'turn.started', text: 'First event' }] },
    { cursor: 24, events: [{ type: 'item.completed', text: 'Second event' }] },
    { cursor: 3, reset: true, events: [{ type: 'turn.started', text: 'Rotated log' }] },
  ];
  const { get, calls } = await mount(context, {
    overrides: { console_events: ({ cursor }) => batches.shift() || { cursor, events: [] } },
  });
  await until(() => get('.live-logs').textContent.includes('Second event'), 'second incremental event');
  assert.match(get('.live-logs').textContent, /First event/);
  assert.deepEqual(calls.filter(call => call.name === 'console_events').slice(0, 2).map(call => call.args.cursor), [undefined, 12]);
  await until(() => get('.live-logs').textContent.includes('Rotated log'), 'rotated event log');
  assert.equal(get('.live-logs li').textContent, 'Run startedRotated log');
  assert.doesNotMatch(get('.live-logs').textContent, /First event|Second event/);
});

test('diagnostics use the host download capability and expose the structured error display message', async context => {
  const { get, click, select, rpc } = await mount(context, {
    overrides: {
      console_diff: () => ({
        isError: true,
        structuredContent: { code: 'missing_worktree', error: 'English fallback', message: '本地化错误' },
        content: [{ type: 'text', text: 'Unstructured fallback' }],
      }),
    },
  });
  click('#tab-settings');
  click('#btnExportDiagnostics');
  await until(() => rpc.some(request => request.method === 'ui/download-file') && !get('#btnExportDiagnostics').disabled, 'diagnostics download');
  const download = rpc.find(request => request.method === 'ui/download-file').params.contents[0].resource;
  assert.equal(download.uri, 'file:///codex-console-diagnostics.json');
  assert.deepEqual(JSON.parse(download.text), { platform: 'fixture', token: '[redacted]' });
  select('#uiLocale', 'zh-CN');
  await until(() => !get('#uiLocale').disabled, 'locale saved');
  click('#tab-tasks');
  click('[data-subtab="git"]');
  await until(() => get('[data-diff-thread] [role="alert"]'), 'localized Diff error');
  assert.equal(get('[data-diff-thread] [role="alert"]').textContent, '本地化错误');
});

test('per-tab search isolation, dispatch_review/interrupted labels, Windows URIs, Escape modals, and hiding last task', async context => {
  const winFile = 'E:\\0.PD\\2-Google\\T3code\\app file.js';
  const { window, get, click, rpc, calls, model } = await mount(context, {
    overrides: {
      console_snapshot: (_args, m) => ({
        connected: true,
        stats: { visibleThreads: m.task.hidden ? 0 : 1, runningCount: 0, runningOpsCount: 0, goalBlockedCount: 0, managedCount: 1, collabCount: 0 },
        tasks: [m.task],
        managedAgents: [m.agent],
        uiPrefs: m.prefs,
      }),
      get_codex_task_detail: (_args, m) => ({
        task: m.task,
        messages: m.messages,
        ops: m.ops,
        git: {
          isGit: true,
          cwd: 'E:\\0.PD\\2-Google\\T3code',
          branch: 'main',
          files: [{ xy: 'M', file: 'app file.js', absPath: winFile }],
        },
      }),
      console_diff: () => ({
        files: [{ xy: 'M', file: 'app file.js', absPath: winFile, patch }],
      }),
      console_toggle_pin: ({ pinned, hidden, customTitle }, m) => {
        if (pinned !== undefined) m.task.pinned = Boolean(pinned);
        if (hidden !== undefined) m.task.hidden = Boolean(hidden);
        if (customTitle !== undefined) m.task.customTitle = customTitle || null;
        return { ok: true };
      },
    },
  });
  model.ops = [{
    id: 'op-rev', opType: 'dispatch_review', status: 'interrupted',
    prompt: 'Review changes', startedAt: now, outputText: '', errorText: 'Shutdown',
  }];
  click('#btnRefresh');
  await until(() => calls.filter(c => c.name === 'console_snapshot').length >= 2, 'refresh ops');

  // 1. Per-tab search isolation
  const search = get('#searchInput');
  search.value = 'Example';
  search.dispatchEvent(new window.Event('input', { bubbles: true }));
  click('#tab-subagents');
  assert.equal(get('#searchInput').value, '');
  assert.ok(get('[data-select-agent="' + AGENT + '"]'));
  click('#tab-tasks');
  assert.equal(get('#searchInput').value, 'Example');

  // 2. dispatch_review & interrupted op labels in Diagnostics
  click('[data-subtab="ops"]');
  await until(() => get('.op-card .msg-role'), 'op card');
  assert.match(get('.op-card .msg-role').textContent, /Code review · Interrupted/);

  // 3. Windows path normalization in openFile URI
  click('[data-subtab="git"]');
  await until(() => get('[data-open-file]'), 'open file button');
  click('[data-open-file]');
  await until(() => rpc.some(r => r.method === 'com.google.antigravity/toggle-aux-pane'), 'toggle-aux-pane rpc');
  const aux = rpc.find(r => r.method === 'com.google.antigravity/toggle-aux-pane');
  assert.equal(aux.params.uri, 'file:///E:/0.PD/2-Google/T3code/app%20file.js');

  // 4. Rename modal closes on Escape
  click('#btnRenameTask');
  assert.ok(get('#renameForm'));
  window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await until(() => !get('#renameForm'), 'escape closed modal');

  // 5. Hiding the last visible task clears detail pane selection
  click('#btnDetailHide');
  await until(() => calls.some(c => c.name === 'console_toggle_pin' && c.args.hidden === true), 'hidden toggle');
  await until(() => get('.detail-pane .detail-empty'), 'cleared detail pane');
  assert.match(get('.detail-pane .detail-empty').textContent, /Select a task/);
});

test('settings update card checks silently when due, shows tab badge, applies update and prompts reopen', async context => {
  const availableInfo = {
    status: 'update_available',
    currentVersion: '2.0.0',
    installedVersion: '2.0.0',
    latestVersion: '2.1.0',
    publishedAt: '2026-12-01T00:00:00Z',
    releaseUrl: 'https://github.com/Koala973/antigravity-lead-codex/releases/tag/v2.1.0',
    releaseNotes: [
      '### English',
      '',
      '#### What\'s New',
      '- Added **faster updates** with safe <img onerror=bad()> escaping.',
      '* Improved diagnostics by @dev in https://github.com/Koala973/antigravity-lead-codex/pull/9',
      '',
      '**Full Changelog**: https://github.com/Koala973/antigravity-lead-codex/compare/v2.0.0...v2.1.0',
      '',
      '### 简体中文',
      '',
      '#### 新增',
      '- 新增**更快的更新体验**并自动校验安装包。',
    ].join('\n'),
    hasUpdate: true,
    restartRequired: false,
    autoCheckDue: false,
    checkedAtMs: now,
    installedComponents: ['codex-console', 'codex-auto-router', 'multi-agent-dispatch'],
  };
  const appliedInfo = {
    ...availableInfo,
    status: 'restart_required',
    installedVersion: '2.1.0',
    hasUpdate: false,
    restartRequired: true,
    updatedComponents: ['codex-console', 'codex-auto-router', 'multi-agent-dispatch'],
    checksumVerified: true,
  };
  let currentUpdateInfo = {
    status: 'idle',
    currentVersion: '2.0.0',
    installedVersion: '2.0.0',
    latestVersion: null,
    hasUpdate: false,
    restartRequired: false,
    autoCheckDue: true,
    checkedAtMs: null,
    installedComponents: ['codex-console', 'codex-auto-router', 'multi-agent-dispatch'],
  };

  const { get, click, select, calls, rpc } = await mount(context, {
    caps: { message: {}, downloadFile: {}, openLinks: {} },
    overrides: {
      console_snapshot: (_args, model) => ({
        connected: true,
        stats: { visibleThreads: 2, runningCount: 1, runningOpsCount: 0, goalBlockedCount: 0, managedCount: 1, collabCount: 0 },
        tasks: [model.task, desktop],
        managedAgents: [model.agent],
        uiPrefs: model.prefs,
        updateInfo: currentUpdateInfo,
      }),
      console_check_update: () => {
        currentUpdateInfo = availableInfo;
        return { updateInfo: availableInfo };
      },
      console_apply_update: () => {
        currentUpdateInfo = appliedInfo;
        return {
          updated: true,
          alreadyUpToDate: false,
          previousVersion: '2.0.0',
          installedVersion: '2.1.0',
          updatedComponents: appliedInfo.updatedComponents,
          checksumVerified: true,
          restartRequired: true,
          updateInfo: appliedInfo,
        };
      },
    },
  });

  // Auto-check triggers once silently on mount and illuminates the Settings tab dot
  await until(() => get('#tab-settings .nav-dot.available'), 'auto-check update badge');
  assert.equal(calls.filter(c => c.name === 'console_check_update').length, 1);
  assert.equal(calls.find(c => c.name === 'console_check_update').args.force, false);

  click('#tab-settings');
  assert.equal(get('.settings-content > section:first-child').classList.contains('update-card'), true);
  assert.equal(get('#updateStatusPill').textContent, 'Update ready');
  assert.ok(get('#btnApplyUpdate'));

  // Release notes render cleanly without raw Markdown syntax, escape HTML, and open GitHub link via ui/open-link
  click('#updateNotesDetails summary');
  assert.equal(get('#updateNotesDetails').open, true);
  const notesText = get('.rn-content').textContent;
  assert.equal(get('.rn-heading').textContent, "What's New");
  assert.match(notesText, /Added faster updates/);
  assert.equal(get('.rn-content img'), null);
  assert.doesNotMatch(notesText, /##|\*\*|Full Changelog|by @dev|简体中文/);
  click('#btnOpenRelease');
  await until(() => rpc.some(r => r.method === 'ui/open-link'), 'open release link');
  assert.equal(rpc.find(r => r.method === 'ui/open-link').params.url, availableInfo.releaseUrl);

  // Auto-check toggle persists preference
  click('#autoCheckUpdates');
  await until(() => !get('#autoCheckUpdates').disabled, 'auto-check pref saved');
  assert.equal(calls.find(c => c.name === 'console_ui_prefs' && c.args.prefs?.autoCheckUpdates === false)?.args.prefs.autoCheckUpdates, false);

  // Apply update transitions to restart-required banner and updates tab dot tone
  click('#btnApplyUpdate');
  await until(() => get('#updateRestartBanner'), 'restart prompt banner');
  assert.equal(get('#updateStatusPill').textContent, 'Restart needed');
  assert.ok(get('#tab-settings .nav-dot.restart'));
  assert.match(get('#updateRestartBanner').textContent, /restart codex-console in MCP Servers settings/);
  assert.doesNotMatch(get('#updateRestartBanner').textContent, /Close this panel and open Antigravity Lead Codex again/);
  assert.equal(get('#btnCheckUpdate'), null);

  // Localized Chinese restart instructions, short badge, and Chinese-only release notes
  select('#uiLocale', 'zh-CN');
  await until(() => !get('#uiLocale').disabled && get('#updateStatusPill').textContent === '待重启', 'Chinese restart UI');
  assert.match(get('#updateRestartBanner').textContent, /仅关闭并重开侧栏不会重启后台服务/);
  assert.match(get('#updateRestartBanner').textContent, /MCP 服务设置中重启 codex-console/);
  assert.equal(get('.rn-heading').textContent, '新增');
  assert.match(get('.rn-content').textContent, /更快的更新体验/);
  assert.doesNotMatch(get('.rn-content').textContent, /What's New|##|\*\*/);
});

test('task row exposes pin, hide and more menu with settle, reopen, rename and copy ID actions', async context => {
  const { get, click, select, calls } = await mount(context);
  const rowMenuBtn = get(`[data-thread-menu="${THREAD}"][data-menu-source="row"]`);
  assert.ok(rowMenuBtn, 'row more menu trigger exists');
  assert.ok(get(`[data-pin-thread="${THREAD}"]`), 'row pin button exists');
  assert.ok(get(`[data-hide-thread="${THREAD}"]`), 'row hide button exists');

  rowMenuBtn.click();
  await until(() => get('#threadActionMenu'), 'open row menu');
  assert.equal(get('#menuActionSettle').textContent.trim(), 'Stop & settle');
  assert.equal(get('#menuActionRename').textContent.trim(), 'Rename');
  assert.equal(get('#menuActionCopyId').textContent.trim(), 'Copy session ID');

  // Settle task via more menu
  click('#menuActionSettle');
  await until(() => get('.meta-pill.settled'), 'settled detail badge');
  assert.equal(calls.find(c => c.name === 'console_toggle_pin' && c.args.settled === true)?.args.threadId, THREAD);
  assert.ok(!get(`[data-select-thread="${THREAD}"]`), 'settled row folds into the collapsed Settled group');
  click('[data-toggle-bucket="settled"]');
  assert.ok(get(`[data-select-thread="${THREAD}"].settled`), 'row renders calm settled class');

  // Reopen label appears in detail header more menu and localizes in zh-CN
  click('#tab-settings');
  select('#uiLocale', 'zh-CN');
  await until(() => !get('#uiLocale').disabled, 'zh-CN saved');
  click('#tab-tasks');
  assert.equal(get('.meta-pill.settled').textContent, '已收尾');
  click('#btnDetailMore');
  await until(() => get('#threadActionMenu'), 'detail more menu');
  assert.equal(get('#menuActionSettle').textContent.trim(), '取消收尾');
  assert.equal(get('#menuActionRename').textContent.trim(), '重命名');
  assert.equal(get('#menuActionCopyId').textContent.trim(), '复制会话 ID');

  // Reopen via menu clears settled state
  click('#menuActionSettle');
  await until(() => !get('.meta-pill.settled'), 'reopened task');
  assert.equal(calls.find(c => c.name === 'console_toggle_pin' && c.args.settled === false)?.args.threadId, THREAD);

  // Rename from row more menu opens rename modal targeting that thread
  get(`[data-thread-menu="${THREAD}"][data-menu-source="row"]`).click();
  await until(() => get('#menuActionRename'), 'row menu for rename');
  click('#menuActionRename');
  await until(() => get('#mRenameInput'), 'rename modal');
  get('#mRenameInput').value = 'Wrapped up task';
  click('#btnSubmitRename');
  await until(() => get('.doc-title').textContent === 'Wrapped up task', 'renamed task');
});

test('detail pane renders child subagent chips, turn error banner, safe markdown links, lazy diffs, post-exit logs and dirty cleanup', async context => {
  const CHILD_ID = '01900000-0000-7000-8000-000000000099';
  let activeThread = THREAD;
  const { document, get, click, calls, rpc } = await mount(context, {
    caps: { message: {}, downloadFile: {}, openLinks: {} },
    overrides: {
      get_codex_task_detail: ({ threadId }, m) => {
        activeThread = threadId;
        if (threadId === CHILD_ID) {
          return {
            task: { ...m.task, id: CHILD_ID, shortId: CHILD_ID.slice(0, 8), title: 'Archimedes (references)', isSubagent: true, parentThreadId: THREAD, dispatchTask: null },
            messages: [message('child-msg', 'agentMessage', 'Found [notes.md](/tmp/notes.md#L12), [Docs](https://example.org), [bad](javascript:alert(1)) and <img onerror=bad()>.')],
            latestError: null,
            childThreads: [],
            ops: [],
            git: { isGit: true, files: [] },
          };
        }
        return {
          task: { ...m.task, status: { code: 'limited', label: 'Quota limited', tone: 'danger' }, dispatchTask: { ...m.task.dispatchTask, status: 'failed' } },
          messages: m.messages,
          latestError: { message: "You've hit your usage limit. Try again at 12:00 PM.", code: 'usageLimitExceeded' },
          childThreads: [{ id: CHILD_ID, shortId: CHILD_ID.slice(0, 8), title: 'Archimedes (references)', tokensUsed: 5400, status: { code: 'exec_done', label: 'CLI completed', tone: 'success' } }],
          ops: m.ops,
          git: { isGit: true, totalFiles: 25, files: [{ file: 'big.md', xy: '??', absPath: '/tmp/big.md' }] },
        };
      },
      console_events: () => ({ cursor: 10, events: [{ type: 'turn.failed', text: 'usage limit hit' }], hasMore: false }),
      console_diff: ({ filePath }) => filePath
        ? { files: [{ path: filePath, xy: '??', absPath: '/tmp/' + filePath, patch: 'diff --git a/big.md b/big.md\n--- /dev/null\n+++ b/big.md\n@@ -0,0 +1 @@\n+lazy loaded line\n', truncated: false }], totalFiles: 1, truncated: false }
        : { files: [{ path: 'big.md', xy: '??', absPath: '/tmp/big.md', lazy: true, patch: '', binary: false, truncated: false }], totalFiles: 25, lazy: true, truncated: false },
      console_clean_worktree: ({ confirmDirty }) => {
        if (!confirmDirty) {
          return { isError: true, structuredContent: { code: 'WORKTREE_DIRTY', error: 'Dirty worktree', message: 'The worktree contains local files or changes.' } };
        }
        return { cleaned: true, branch: 'agy-worker/example' };
      },
    },
  });

  // 1. Quota-limited error banner + collapsed finished run log + child subagent strip
  await until(() => get('.turn-error-banner') && get('.child-chip') && get('details.live-logs.collapsed-log'), 'audit UI features');
  assert.match(get('.turn-error-banner').textContent, /Quota limit reached/);
  assert.match(get('.turn-error-banner').textContent, /usage limit/);
  assert.match(get('.child-chip').textContent, /Archimedes \(references\)/);
  assert.match(get('details.live-logs.collapsed-log summary').textContent, /Run log \(1\)/);

  // 2. Dirty worktree triggers force-clean confirmation and sends confirmDirty: true
  click('#task-action-clean');
  await until(() => get('#btnConfirmCleanup')?.dataset.confirmDirty === '1', 'dirty cleanup confirmation');
  assert.match(get('#cleanupHeading').textContent, /Clean dirty worktree\?/);
  click('#btnConfirmCleanup');
  await until(() => calls.some(c => c.name === 'console_clean_worktree' && c.args.confirmDirty === true), 'force clean call');

  // 3. Lazy diff expands on toggle and fetches single-file patch on demand
  click('[data-subtab="git"]');
  await until(() => get('.diff-patch[data-diff-lazy="1"]'), 'lazy diff row');
  const lazyDetails = get('.diff-patch[data-diff-lazy="1"]');
  lazyDetails.open = true;
  lazyDetails.dispatchEvent(new lazyDetails.ownerDocument.defaultView.Event('toggle'));
  await until(() => get('.diff-add')?.textContent.includes('lazy loaded line'), 'on-demand file patch');
  assert.ok(calls.some(c => c.name === 'console_diff' && c.args.filePath === 'big.md'));

  // 4. Clicking child subagent chip opens child detail with safe markdown links and Back to parent button
  click('[data-subtab="history"]');
  click('.child-chip');
  await until(() => activeThread === CHILD_ID && get('.parent-back-btn'), 'child subagent detail');
  assert.equal(get('.msg-body img'), null, 'HTML inside markdown must stay escaped');
  const links = Array.from(document.querySelectorAll('.md-link'));
  assert.equal(links.length, 2, 'only local file and https links render as buttons; javascript: is ignored');
  assert.equal(links[0].dataset.openFile, '/tmp/notes.md');
  assert.equal(links[1].dataset.openUrl, 'https://example.org');
  click('.md-link[data-open-url]');
  await until(() => rpc.some(r => r.method === 'ui/open-link' && r.params.url === 'https://example.org'), 'open https link');
  click('.parent-back-btn');
  await until(() => activeThread === THREAD && get('.child-chip'), 'back to parent thread');
});

test('app connects cleanly when host sends extended CSS variables and non-standard displayMode/platform', async context => {
  const { document, window } = await mount(context, {
    hostContext: {
      theme: 'dark',
      displayMode: 'aux_pane',
      platform: 'electron',
      styles: {
        variables: {
          '--color-background-primary': '#111318',
          '--color-ring-disabled': '#334155',
          '--ag-custom-accent': '#7c3aed',
        },
      },
    },
  });
  assert.equal(document.documentElement.getAttribute('data-theme'), 'dark');
  assert.equal(document.documentElement.style.getPropertyValue('--color-ring-disabled'), '#334155');
  assert.equal(document.documentElement.style.getPropertyValue('--ag-custom-accent'), '#7c3aed');

  window.dispatchEvent(new window.MessageEvent('message', {
    source: null,
    data: {
      jsonrpc: '2.0',
      method: 'ui/notifications/host-context-changed',
      params: {
        theme: 'light',
        displayMode: 'global',
        styles: {
          variables: {
            '--color-background-primary': '#ffffff',
            '--color-ring-disabled': '#cbd5e1',
          },
        },
      },
    },
  }));
  await until(() => document.documentElement.getAttribute('data-theme') === 'light', 'light theme switch');
  assert.equal(document.documentElement.style.getPropertyValue('--color-ring-disabled'), '#cbd5e1');
});

test('app renders shell immediately before host handshake and accepts proxy-frame initialize replies without autoResize collapse', async context => {
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://example.test' });
  const { window } = dom;
  const { document } = window;
  const proxyParent = {
    postMessage(msg) {
      sent.push(msg);
      if (msg.method === 'tools/call' && msg.params?.name === 'get_codex_task_detail') {
        window.dispatchEvent(new window.MessageEvent('message', {
          source: proxySender,
          data: {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [],
              structuredContent: {
                task: { id: 'desktop-thread', shortId: 'desk', title: 'Hydrated instantly', status: { code: 'idle' }, updatedAtMs: now, changeKeys: [] },
                messages: [],
                ops: [],
                git: { isGit: false, files: [] },
              },
            },
          },
        }));
      }
    },
  };
  const proxySender = {};
  const sent = [];
  Object.defineProperty(window, 'parent', { value: proxyParent, configurable: true });
  window.matchMedia = (q) => ({ matches: q.includes('dark'), addEventListener() {} });
  window.ResizeObserver = class { observe() {} disconnect() {} };
  context.after(() => window.close());

  for (const script of document.querySelectorAll('script')) {
    window.eval(script.textContent.replaceAll('import.meta.url', JSON.stringify(document.URL)));
  }

  // Shell renders at 0ms in dark theme even BEFORE ui/initialize is answered (no white screen)
  assert.equal(document.documentElement.getAttribute('data-theme'), 'dark');
  assert.ok(document.querySelector('.app-shell'), 'app-shell must render immediately before host handshake');
  await until(() => sent.some(m => m.method === 'ui/initialize'), 'ui/initialize sent');
  const initReq = sent.find(m => m.method === 'ui/initialize');

  // Reply arrives from an isolated proxy frame (source !== window.parent) + ontoolresult hydrates in 0 snapshot calls
  window.dispatchEvent(new window.MessageEvent('message', {
    source: proxySender,
    data: {
      jsonrpc: '2.0',
      id: initReq.id,
      result: {
        protocolVersion: initReq.params.protocolVersion,
        hostInfo: { name: 'ProxyHost', version: '2.38.0' },
        hostCapabilities: { message: {} },
        hostContext: { theme: 'dark' },
      },
    },
  }));
  window.dispatchEvent(new window.MessageEvent('message', {
    source: proxySender,
    data: {
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: {
        content: [],
        structuredContent: {
          initialTab: 'tasks',
          connected: true,
          initialSnapshot: {
            version: 'v-init-1',
            connected: true,
            stats: { visibleThreads: 1, runningCount: 0, runningOpsCount: 0, goalBlockedCount: 0, managedCount: 0, collabCount: 0 },
            tasks: [{ id: 'desktop-thread', shortId: 'desk', title: 'Hydrated instantly', status: { code: 'idle' }, updatedAtMs: now, changeKeys: [] }],
            managedAgents: [],
            bindings: [],
            uiPrefs: {},
          },
        },
      },
    },
  }));

  await until(() => document.body.textContent.includes('Hydrated instantly'), 'instant hydration from initialSnapshot');
  assert.equal(sent.some(m => m.method === 'ui/notifications/size-changed'), false, 'autoResize must stay disabled to prevent height collapse');
});
