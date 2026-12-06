import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

const plugin = new URL('../plugins/codex-console/', import.meta.url);
const require = createRequire(new URL('package.json', plugin));
const { JSDOM, VirtualConsole } = require('jsdom');

async function until(condition, description) {
  const timeout = Date.now() + 5000;
  while (Date.now() < timeout) {
    if (condition()) return;
    await delay(15);
  }
  assert.fail('Timed out waiting for ' + description);
}

function mountDemo(query = '?demo=1', { width = 1100 } = {}) {
  const html = readFileSync(new URL('dist/app.html', plugin), 'utf8');
  const virtualConsole = new VirtualConsole();
  const errors = [];
  virtualConsole.on('jsdomError', err => {
    if (err.type !== 'css parsing') errors.push(err);
  });
  const dom = new JSDOM(html, {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    url: `https://demo.local/app.html${query}`,
    virtualConsole,
  });
  const { window } = dom;
  const { document } = window;
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
  window.matchMedia = () => ({ matches: width <= 640, addEventListener() {} });
  window.ResizeObserver = class { observe() {} disconnect() {} };
  const script = document.querySelector('script[type="module"]').textContent
    .replaceAll('import.meta.url', JSON.stringify(document.URL));
  window.eval(script);
  return { dom, window, document, errors };
}

test('O1/O5/O6/O7/O8 ?demo=1 offline mode works end-to-end across light/dark, en/zh-CN, approvals, steer, inline comments, ports, and overview dashboard', async () => {
  const { window, document, errors } = mountDemo('?demo=1&theme=dark&lang=zh-CN', { width: 1180 });
  try {
    await until(() => document.querySelector('.approval-card'), 'demo approval card');
    assert.equal(document.documentElement.getAttribute('data-theme'), 'dark');
    assert.equal(document.documentElement.lang, 'zh-CN');
    assert.ok(document.querySelector('.demo-pill'), 'demo pill shown');
    assert.ok(document.querySelector('.telemetry-strip'), 'context & cache telemetry shown');
    assert.ok(document.querySelector('[aria-label="背景摘要"]'), 'structured handoff brief strip shown');
    assert.ok(document.querySelector('.steer-seg'), 'Queue / Steer live toggle shown');
    assert.ok(document.querySelector('.port-chip'), 'demo workspace port chip shown');
    const citationBtn = document.querySelector('.md-citation');
    assert.ok(citationBtn, ':codex-file-citation directive should render as clickable file citation button');
    assert.equal(citationBtn.dataset.openFile, '/workspace/acme-web/src/auth/pkce.ts');
    assert.equal(citationBtn.textContent, 'pkce.ts');
    assert.ok(!document.body.textContent.includes(':codex-file-citation{'), 'raw citation markup must not leak');

    // Toggle Steer mode via pill button
    document.querySelector('[data-quick-mode="steer"]').click();
    assert.ok(document.querySelector('.composer-card.mode-steer'));

    // Approve pending command approval -> card clears immediately
    document.querySelector('[data-approval-decision="accept"]').click();
    await until(() => !document.querySelector('.approval-card'), 'approval cleared');

    // Switch to Changes subtab: inline comments, revert/merge/PR confirmation modals
    document.querySelector('[data-subtab="git"]').click();
    await until(() => document.querySelector('.diff-patch'), 'demo inline diff');
    assert.ok(document.querySelector('#btnSendCommentsCodex'), 'pre-seeded inline comment bar shown');
    document.querySelector('.diff-patch summary').click();
    assert.ok(document.querySelector('.diff-inline-note'), 'inline comment rendered under diff line');

    // Add a new inline comment on a diff line
    const addBtn = document.querySelector('[data-open-comment]');
    assert.ok(addBtn);
    addBtn.click();
    const input = document.getElementById('diffCommentInput');
    assert.ok(input);
    input.value = 'Check timeout edge case';
    document.getElementById('diffCommentForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    assert.equal(document.querySelectorAll('.diff-inline-note').length, 2);

    // Clicking Revert opens explicit confirmation modal
    document.querySelector('[data-revert-file]').click();
    assert.ok(document.getElementById('revertConfirmForm'), 'revert confirmation modal opened');
    document.querySelector('[data-close-modal]').click();

    // Switch to Overview dashboard: KPI cards, 7-day trend bars, top models, agent topology
    document.getElementById('tab-overview').click();
    await until(() => document.querySelector('.overview-scroll'), 'overview dashboard');
    assert.equal(document.querySelectorAll('.kpi-card').length, 4);
    assert.equal(document.querySelectorAll('.trend-col').length, 7);
    assert.ok(document.querySelectorAll('.topo-node').length >= 3);

    // Alt+] jumps to a task needing attention (demo-thread-3 waiting_brain with askBrain card)
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: ']', altKey: true, bubbles: true }));
    await until(() => document.querySelector('[data-approval-submit="req-ask-3"]'), 'jumped to waiting_brain askBrain card');
    document.querySelector('[data-subtab="history"]').click();
    assert.ok(document.body.textContent.includes('待答问题'), 'askBrain heading rendered in zh-CN');
    assert.ok(document.body.textContent.includes('待答复'), 'Waiting for Brain badge rendered in zh-CN');
    document.querySelector('[data-approval-submit="req-ask-3"]').click();
    await until(() => !document.querySelector('[data-approval-submit="req-ask-3"]'), 'askBrain card answered and cleared');
    assert.equal(errors.length, 0, JSON.stringify(errors));
  } finally {
    window.close();
  }
});
