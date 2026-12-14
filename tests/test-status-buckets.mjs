import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { classifyDispatchOutcome } from '../plugins/codex-console/server/codex-store.mjs';

const plugin = new URL('../plugins/codex-console/', import.meta.url);
const require = createRequire(new URL('package.json', plugin));
const { JSDOM, VirtualConsole } = require('jsdom');

const report = (risks, summary = 'Done.') => ({ report: { summary, risks_or_followups: risks } });

test('dispatch outcomes name the gate that rejected the run instead of a bare failure', () => {
  assert.equal(classifyDispatchOutcome({ status: 'completed' }, report([])), null);
  assert.equal(classifyDispatchOutcome({ status: 'running' }, null), null);

  const verify = classifyDispatchOutcome({ status: 'failed', exit_code: 1 }, report([
    'Mocked network only.',
    'Verification failed (exit 1): npm test -- a.spec.ts. Out-of-scope files: src/extra.ts',
  ]));
  assert.equal(verify.reason, 'verify_failed');
  assert.equal(verify.label, 'Verification failed');
  assert.equal(verify.detail, 'npm test -- a.spec.ts');

  const scope = classifyDispatchOutcome({ status: 'failed', exit_code: 1 }, report(['Out-of-scope files: src/a.ts, src/b.ts']));
  assert.deepEqual([scope.reason, scope.detail], ['out_of_scope', 'src/a.ts, src/b.ts']);

  assert.equal(classifyDispatchOutcome({ status: 'timed_out', exit_code: 124 }, null).reason, 'timed_out');
  assert.equal(classifyDispatchOutcome({ status: 'failed', exit_code: 124 }, report([])).reason, 'timed_out');
  assert.equal(
    classifyDispatchOutcome({ status: 'failed', exit_code: 1 }, report(['Worker emitted JSONL error event; inspect events.jsonl.'])).reason,
    'worker_error',
  );

  const review = classifyDispatchOutcome({ status: 'blocked', exit_code: 0 }, report([], 'BLOCKED. One P1 remains in the parser.\nDetails…'));
  assert.deepEqual([review.reason, review.label, review.detail], ['review_blocked', 'Review not passed', 'One P1 remains in the parser.']);
  const zhReview = classifyDispatchOutcome({ status: 'blocked' }, report([], '**BLOCKED**\u3002\u672a\u53d1\u73b0 P0\uff0c\u590d\u73b0 2 \u9879 P1\u3002'));
  assert.equal(zhReview.detail, '\u672a\u53d1\u73b0 P0\uff0c\u590d\u73b0 2 \u9879 P1\u3002', 'CJK text after the verdict is kept');
  assert.equal(classifyDispatchOutcome({ status: 'blocked' }, report([], 'Need credentials.')).reason, 'reported_blocked');
  assert.equal(classifyDispatchOutcome({ status: 'partial' }, report([], 'Half done.')).reason, 'partial');

  const generic = classifyDispatchOutcome({ status: 'failed', exit_code: 1 }, report([], '**Crashed** while linking.'));
  assert.deepEqual([generic.reason, generic.detail], ['error', 'Crashed while linking.']);
});

async function until(condition, description) {
  const timeout = Date.now() + 5000;
  while (Date.now() < timeout) {
    if (condition()) return;
    await delay(15);
  }
  assert.fail('Timed out waiting for ' + description);
}

function mountDemo(query) {
  const html = readFileSync(new URL('dist/app.html', plugin), 'utf8');
  const virtualConsole = new VirtualConsole();
  const errors = [];
  virtualConsole.on('jsdomError', err => {
    if (err.type !== 'css parsing') errors.push(err);
  });
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true, url: `https://demo.local/app.html${query}`, virtualConsole });
  const { window } = dom;
  Object.defineProperty(window, 'innerWidth', { value: 1180, configurable: true });
  window.matchMedia = () => ({ matches: false, addEventListener() {} });
  window.ResizeObserver = class { observe() {} disconnect() {} };
  const script = window.document.querySelector('script[type="module"]').textContent
    .replaceAll('import.meta.url', JSON.stringify(window.document.URL));
  window.eval(script);
  return { window, document: window.document, errors };
}

test('task rail groups by lifecycle, labels failure reasons and settles a whole group after confirmation', async () => {
  const { window, document, errors } = mountDemo('?demo=1&lang=zh-CN');
  try {
    await until(() => document.querySelector('[data-toggle-bucket]'), 'bucket groups');
    const heads = [...document.querySelectorAll('[data-toggle-bucket]')].map(el => el.dataset.toggleBucket);
    assert.deepEqual(heads, ['attention', 'problem', 'done', 'settled'], 'running demo task sits in Pinned');
    assert.match(document.querySelector('.bucket-attention').textContent, /等你处理\s*1/);
    assert.equal(document.querySelector('[data-toggle-bucket="settled"]').getAttribute('aria-expanded'), 'false');
    assert.ok(!document.querySelector('[data-select-thread="demo-thread-4"]'), 'settled rows start folded');
    assert.ok(!document.querySelector('#btnNextAttention'), 'flat attention jump button is gone');

    const failedRow = document.querySelector('[data-select-thread="demo-thread-5"]');
    assert.equal(failedRow.querySelector('.row-status').textContent, '验收未通过');
    assert.ok(failedRow.querySelector('.row-status.tone-danger'));
    assert.equal(failedRow.querySelector('.task-row-snippet').textContent, 'npm test -- tests/webhook.spec.ts');
    assert.equal(document.querySelector('[data-select-thread="demo-thread-3"] .row-status').textContent, '待审批');
    assert.ok(!document.querySelector('[data-select-thread="demo-thread-2"] .row-status'), 'completed rows stay quiet');
    assert.ok(!document.querySelector('[data-bulk-settle="running"]') && !document.querySelector('[data-bulk-settle="attention"]'));

    failedRow.click();
    await until(() => document.querySelector('.progress-detail'), 'failure detail in progress card');
    assert.equal(document.querySelector('.progress-badge').textContent, '验收未通过');
    assert.equal(document.querySelector('.progress-detail').textContent, 'npm test -- tests/webhook.spec.ts');

    const bulk = () => document.querySelector('[data-bulk-settle="problem"]');
    assert.equal(bulk().textContent, '全部收尾');
    bulk().click();
    await until(() => bulk().classList.contains('confirm'), 'confirm state');
    assert.equal(bulk().textContent, '确认收尾 1 项');
    assert.ok(document.querySelector('[data-select-thread="demo-thread-5"]'), 'first click only arms the action');
    bulk().click();
    await until(() => !document.querySelector('[data-toggle-bucket="problem"]'), 'problem group emptied');
    assert.match(document.querySelector('[data-toggle-bucket="settled"]').textContent, /已收尾\s*2/);

    document.querySelector('#tab-subagents').click();
    await until(() => document.querySelector('[data-toggle-agent-bucket]'), 'subagent buckets');
    assert.deepEqual([...document.querySelectorAll('[data-toggle-agent-bucket]')].map(el => el.dataset.toggleAgentBucket), ['running', 'done']);
    assert.equal(errors.length, 0, JSON.stringify(errors));
  } finally {
    window.close();
  }
});
