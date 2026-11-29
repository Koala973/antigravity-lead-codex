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

async function mount(context, { caps = { message: {}, downloadFile: {} }, overrides = {} } = {}) {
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
        hostContext: {},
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

test('unchanged refresh keeps DOM identity and a changed history preserves focus, scroll and disclosure state', async context => {
  const { document, get, click, window, model, calls } = await mount(context);
  const group = get('.trace-group');
  const row = get('.trace-row');
  group.open = row.open = true;
  click('#btnToggleDesktop');
  assert.equal(get('#btnToggleDesktop').getAttribute('aria-expanded'), 'true');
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
  assert.equal(get('#btnToggleDesktop').getAttribute('aria-expanded'), 'true');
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
