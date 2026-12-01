#!/usr/bin/env node
/**
 * Extract and validate user-facing release notes for a version from CHANGELOG.md
 * so GitHub Releases and the in-app update card always display identical notes.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '..');

const DISALLOWED_PATTERNS = [
  { re: /^##\s+What's Changed\b/im, reason: 'looks like auto-generated GitHub PR notes ("What\'s Changed")' },
  { re: /\*\*Full Changelog\*\*:/i, reason: 'contains raw GitHub "Full Changelog" compare footer' },
  { re: /\bby\s+@[A-Za-z0-9_-]+\s+in\s+https:\/\/github\.com\/[^\s]+\/pull\/\d+/i, reason: 'contains raw auto-generated PR attribution lines' },
  { re: /\b(?:chore|ci|refactor)\([^)]*\):/i, reason: 'contains raw conventional-commit prefixes instead of user-facing statements' },
  { re: /\bCI\/Release\s+workflows?\b/i, reason: 'exposes internal CI/Release workflow details instead of user-facing changes' },
  { re: /^\s*###\s+Wave\s+\d+\b/im, reason: 'uses internal development wave headings instead of user-facing sections' },
];

function parseArgs(argv) {
  let root = DEFAULT_ROOT;
  let tag = null;
  let out = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--root' && argv[i + 1]) root = path.resolve(argv[++i]);
    else if (arg.startsWith('--root=')) root = path.resolve(arg.slice('--root='.length));
    else if (arg === '--tag' && argv[i + 1]) tag = argv[++i];
    else if (arg.startsWith('--tag=')) tag = arg.slice('--tag='.length);
    else if (arg === '--out' && argv[i + 1]) out = path.resolve(argv[++i]);
    else if (arg.startsWith('--out=')) out = path.resolve(arg.slice('--out='.length));
    else if (arg === '-h' || arg === '--help') {
      console.log('Usage: node scripts/extract-release-notes.mjs [--root <repoDir>] [--tag <vX.Y.Z>] [--out <file>]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { root, tag, out };
}

export function extractReleaseNotes({ root = DEFAULT_ROOT, tag = null } = {}) {
  const pkgPath = path.join(root, 'plugins', 'codex-console', 'package.json');
  const canonical = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version;
  const targetVersion = tag ? String(tag).replace(/^v/, '') : canonical;

  const changelogPath = path.join(root, 'CHANGELOG.md');
  const text = fs.readFileSync(changelogPath, 'utf8').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');

  const headingRe = /^##\s+\[([^\]]+)\](.*)$/;
  let startLine = -1;
  let endLine = lines.length;
  let headingRest = '';

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(headingRe);
    if (!m) continue;
    if (startLine === -1) {
      if (m[1].trim() === targetVersion) {
        startLine = i + 1;
        headingRest = m[2] || '';
      }
    } else {
      endLine = i;
      break;
    }
  }

  const errors = [];
  if (startLine === -1) {
    errors.push(`CHANGELOG.md does not contain a "## [${targetVersion}]" release section.`);
    return { ok: false, version: targetVersion, body: '', errors };
  }

  if (tag && /\bunreleased\b/i.test(headingRest)) {
    errors.push(`CHANGELOG.md heading for [${targetVersion}] is still marked "Unreleased". Replace it with the release date before publishing.`);
  }

  const body = lines.slice(startLine, endLine).join('\n').trim();
  if (!body || !/^-\s+\S/m.test(body)) {
    errors.push(`CHANGELOG.md section [${targetVersion}] must contain user-facing bullet items ("- ...").`);
  }

  for (const rule of DISALLOWED_PATTERNS) {
    if (rule.re.test(body)) {
      errors.push(`CHANGELOG.md section [${targetVersion}] ${rule.reason}. Rewrite it as plain user-facing statements.`);
    }
  }

  return { ok: errors.length === 0, version: targetVersion, body, errors };
}

const isDirectRun = import.meta.main ?? (process.argv[1] && fs.existsSync(process.argv[1])
  && fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename));

if (isDirectRun) {
  try {
    const { root, tag, out } = parseArgs(process.argv.slice(2));
    const result = extractReleaseNotes({ root, tag });
    if (!result.ok) {
      console.error('[FAIL] Release notes validation failed:');
      for (const e of result.errors) console.error(`  - ${e}`);
      process.exit(1);
    }
    if (out) {
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, `${result.body}\n`, 'utf8');
      console.log(`[PASS] Extracted user-facing release notes for v${result.version} -> ${out}`);
    } else {
      process.stdout.write(`${result.body}\n`);
    }
  } catch (err) {
    console.error(`[FAIL] ${err.message}`);
    process.exit(1);
  }
}
