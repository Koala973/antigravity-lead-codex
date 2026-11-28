import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const consoleRoot = path.join(root, 'plugins/codex-console');
function sources(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return sources(file);
    return /\.(m?js|html|css)$/.test(entry.name) ? [file] : [];
  });
}
const failures = [];
for (const file of [...sources(path.join(consoleRoot, 'server')), ...sources(path.join(consoleRoot, 'ui')),
  path.join(consoleRoot, 'skills/codex-console/SKILL.md'), path.join(root, 'skills/multi-agent-dispatch/SKILL.md'),
  path.join(root, 'plugins/codex-auto-router/rules/AGENTS.md')]) {
  readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
    if (/\p{Script=Han}/u.test(line)) failures.push(`${path.relative(root, file)}:${index + 1}`);
  });
}
assert.equal(failures.length, 0, `Use the shared translation catalog or locale-specific rules, not inline Chinese:\n${failures.join('\n')}`);
assert.match(readFileSync(path.join(consoleRoot, 'ui/app.html'), 'utf8'), /<html\s+lang="en"/);
console.log('English source and locale boundaries verified.');
