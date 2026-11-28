import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { buildThreadProgress, summarizeProgress } from '../plugins/codex-console/server/progress-summary.mjs';
import { localizeQuota } from '../plugins/codex-console/server/quota.mjs';
import { validateBinaryOverride } from '../plugins/codex-console/server/engine-config.mjs';
import { currentLocale, DIAGNOSE_BLOCKER_PROMPT, msg, withLocale } from '../plugins/codex-console/shared/server-messages.mjs';
import zh from '../plugins/codex-console/shared/server-zh.mjs';

test('English summaries retain filenames, test counts and build outcomes', () => {
  const items = [
    { type: 'agentMessage', text: 'Reviewed parser.mjs and parser.test.mjs.' },
    { type: 'agentMessage', text: 'Updated parser.mjs. 18 tests passed. Build failed.' },
  ];
  const progress = buildThreadProgress({ task: { status: { code: 'running' } }, items });
  assert.equal(progress.summary, items[1].text);
  assert.deepEqual(progress.steps, [
    { title: 'Reviewed parser.mjs and parser.test.mjs', status: 'done' },
    { title: 'Updated parser.mjs. 18 tests passed. Build failed', status: 'in_progress' },
  ]);
  assert.equal(summarizeProgress('Checking whether 18 tests passed.'), 'Checking whether 18 tests passed.');
  assert.equal(summarizeProgress('修改了 parser.mjs，18 项测试通过。构建失败。'), '18 tests passed. Build failed. Files: parser.mjs');
  assert.doesNotMatch(summarizeProgress('检查是否 18 项测试通过？'), /18 tests passed/);
  assert.doesNotMatch(summarizeProgress('尚未确认构建通过。'), /Build passed/);
  const chinese = buildThreadProgress({ locale: 'zh-CN', task: {}, items });
  assert.match(chinese.summary, /parser\.mjs.*18 项测试已通过.*构建失败/);
  assert.equal(chinese.totalSteps, progress.totalSteps);
  const opaque = ['A milestone named Orchard.', 'A milestone named Pond.'].map(text => ({ type: 'agentMessage', text }));
  for (const locale of ['en', 'zh-CN']) {
    assert.equal(buildThreadProgress({ locale, task: {}, items: opaque }).totalSteps, 2);
  }
  assert.equal(buildThreadProgress({ task: {} }).totalSteps, 0);
});

test('locale stays isolated across concurrent calls and preserves literal payloads', async () => {
  const value = '中文 {0} {1} $&';
  const results = await Promise.all(['zh-CN', 'en'].map(locale => withLocale(locale, async () => {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(currentLocale(), locale);
    return msg('Recorded handoff ({0})', value);
  })));
  assert.deepEqual(results, ['已记录跨会话协作日志 (' + value + ')', 'Recorded handoff (' + value + ')']);
  assert.equal(currentLocale(), 'en');
  assert.match(msg(DIAGNOSE_BLOCKER_PROMPT), /read-only/);
  assert.match(withLocale('zh-CN', () => msg(DIAGNOSE_BLOCKER_PROMPT)), /只读/);
  withLocale('zh-CN', () => assert.throws(() => validateBinaryOverride('bad\nbin', 'CODEX_BIN'),
    error => error.code === 'invalid_binary_override' && error.message.includes('control characters') &&
      error.displayMessage.includes('控制字符')));
});

test('localizing cached quota does not mutate raw data', () => {
  const window = { windowMinutes: 10080, key: 'weekly', label: 'Weekly quota (7 days)', shortLabel: '7d', remainingPercent: 82 };
  const quota = { windows: [window], bottleneck: window };
  assert.equal(localizeQuota(quota, 'zh-CN').bottleneck.label, '周额度 (7天)');
  assert.equal(localizeQuota(quota, 'en').bottleneck.label, 'Weekly quota (7 days)');
  assert.equal(quota.windows[0].remainingPercent, 82);
});

test('server translations preserve every template placeholder', () => {
  const keys = text => [...text.matchAll(/\{(\d+)\}/g)].map(match => match[1]).sort();
  for (const [source, translated] of Object.entries(zh)) assert.deepEqual(keys(translated), keys(source), source);
});

test('UI and server source keep Chinese literals in shared dictionaries and semantic rules', () => {
  const root = fileURLToPath(new URL('../plugins/codex-console/', import.meta.url));
  const violations = [];
  function scan(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) scan(file);
      else if (/\.(?:html|css|[cm]?js)$/.test(file)) {
        fs.readFileSync(file, 'utf8').split(/\r?\n/).forEach((line, i) => {
          if (/\p{Script=Han}/u.test(line)) violations.push(path.relative(root, file) + ':' + (i + 1));
        });
      }
    }
  }
  for (const directory of ['ui', 'server']) scan(path.join(root, directory));
  assert.deepEqual(violations, [], 'Move Chinese display strings or semantic rules into shared/.\n' + violations.join('\n'));
});
