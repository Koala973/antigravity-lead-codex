import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import serverZh from '../plugins/codex-console/shared/server-zh.mjs';
import { translate } from '../plugins/codex-console/shared/i18n.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const consoleRoot = path.join(root, 'plugins/codex-console');
function sources(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return sources(file);
    return /\.(m?js|html|css)$/.test(entry.name) ? [file] : [];
  });
}
const optionalDocs = [
  path.join(root, 'AGENTS.md'),
  path.join(consoleRoot, 'skills/codex-console/SKILL.md'),
  path.join(root, 'skills/multi-agent-dispatch/SKILL.md'),
  path.join(root, 'plugins/codex-auto-router/rules/AGENTS.md'),
].filter(existsSync);
const failures = [];
for (const file of [...sources(path.join(consoleRoot, 'server')), ...sources(path.join(consoleRoot, 'ui')), ...optionalDocs]) {
  readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
    if (/\p{Script=Han}/u.test(line)) failures.push(`${path.relative(root, file)}:${index + 1}`);
  });
}
assert.equal(failures.length, 0, `Use the shared translation catalog or locale-specific rules, not inline Chinese:\n${failures.join('\n')}`);
assert.match(readFileSync(path.join(consoleRoot, 'ui/app.html'), 'utf8'), /<html\s+lang="en"/);

// Guard: every literal server message key must have a zh-CN translation in shared/server-zh.mjs
const missingServerKeys = new Set();
const serverCallRe = /\b(?:msg\(\s*(['"])((?:\\.|(?!\1).)+)\1|localeMessage\(\s*[^,]+,\s*(['"])((?:\\.|(?!\3).)+)\3|consoleError\(\s*['"][^'"]+['"]\s*,\s*(['"])((?:\\.|(?!\5).)+)\5)/g;
for (const file of sources(path.join(consoleRoot, 'server'))) {
  const src = readFileSync(file, 'utf8');
  for (const m of src.matchAll(serverCallRe)) {
    const quote = m[1] || m[3] || m[5];
    const raw = m[2] || m[4] || m[6];
    let key;
    try { key = quote === '"' ? JSON.parse(`"${raw}"`) : raw.replace(/\\n/g, '\n').replace(/\\'/g, "'"); }
    catch { key = raw; }
    if (!Object.hasOwn(serverZh, key)) {
      missingServerKeys.add(`${path.relative(root, file)}: ${JSON.stringify(key)}`);
    }
  }
}
assert.equal(
  missingServerKeys.size,
  0,
  `Add missing zh-CN server translations to plugins/codex-console/shared/server-zh.mjs:\n${[...missingServerKeys].sort().join('\n')}`,
);

// Guard: every literal UI t('...') key must exist in plugins/codex-console/shared/i18n.mjs
const missingUiKeys = new Set();
const uiCallRe = /\bt\(\s*(['"])((?:\\.|(?!\1).)+)\1/g;
const uiMain = readFileSync(path.join(consoleRoot, 'ui/main.js'), 'utf8');
for (const [key, zh] of [['Ultra', '超高'], ['Persistent', '持久']]) {
  assert.equal(translate('zh-CN', key), zh);
  assert.ok(uiMain.includes(`t('${key}')`), `${key} must use the translation catalog`);
}
for (const m of uiMain.matchAll(uiCallRe)) {
  const key = m[1] === '"' ? JSON.parse(`"${m[2]}"`) : m[2].replace(/\\'/g, "'");
  if (translate('zh-CN', key) === key && /[A-Za-z]/.test(key)) {
    missingUiKeys.add(JSON.stringify(key));
  }
}
assert.equal(
  missingUiKeys.size,
  0,
  `Add missing zh-CN UI translations to plugins/codex-console/shared/i18n.mjs:\n${[...missingUiKeys].sort().join('\n')}`,
);

// Guard: never instruct users that merely closing/reopening the side-pane panel reloads the MCP backend
const misleadingRe = /Close this panel and open Antigravity Lead Codex again|请关闭当前插件面板，并在插件入口重新打开|Close and reopen the plugin\./;
const misleadingHits = [];
for (const file of [
  ...sources(path.join(consoleRoot, 'server')),
  ...sources(path.join(consoleRoot, 'ui')),
  ...sources(path.join(consoleRoot, 'shared')),
]) {
  const text = readFileSync(file, 'utf8');
  if (misleadingRe.test(text)) {
    misleadingHits.push(path.relative(root, file));
  }
}
assert.equal(
  misleadingHits.length,
  0,
  `Closing/reopening the side pane does not restart the MCP server. Instruct users to restart the MCP server, toggle the plugin off/on, or restart Antigravity instead:\n${misleadingHits.join('\n')}`,
);

console.log('English source, locale boundaries, and zh-CN catalog completeness verified.');
