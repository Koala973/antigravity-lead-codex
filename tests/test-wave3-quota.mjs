import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { fetchQuotaFromAppServer } from '../plugins/codex-console/server/quota.mjs';

const fixture = fileURLToPath(new URL('./fixtures/quota-replay.mjs', import.meta.url));
for (const mode of ['legacy', 'map', 'exit', 'error', 'timeout']) {
  const result = await fetchQuotaFromAppServer(fixture, { ...process.env, QUOTA_REPLAY: mode }, mode === 'timeout' ? 200 : 5000, 'test-client');
  if (['exit', 'error', 'timeout'].includes(mode)) {
    assert.equal(result, null, mode);
  } else {
    assert.equal(result?.source, 'live', mode);
    assert.deepEqual(result.windows.map(window => window.remainingPercent), [84.8, 20]);
    assert.equal(result.bottleneck.resetsAtMs, 1234000);
  }
}
console.log('Quota protocol replay passed.');
