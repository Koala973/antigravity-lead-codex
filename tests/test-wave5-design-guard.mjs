import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CSS_PATH = path.join(ROOT, 'plugins', 'codex-console', 'ui', 'styles.css');
const DESIGN_MD_PATH = path.join(ROOT, 'DESIGN.md');

function stripPixelCatBlock(css) {
  const start = css.indexOf('/* Pixel cat mascot:');
  const end = css.indexOf('/* End pixel cat mascot */');
  assert.ok(start !== -1 && end > start, 'styles.css must keep the fenced Pixel cat mascot block');
  return css.slice(0, start) + '\n' + css.slice(end);
}

test('DESIGN.md exists and documents Calm Editorial Studio & pixel cat mascot contract', () => {
  assert.ok(fs.existsSync(DESIGN_MD_PATH), 'DESIGN.md must exist at repository root');
  const doc = fs.readFileSync(DESIGN_MD_PATH, 'utf8');
  assert.match(doc, /Calm Editorial Studio/);
  assert.match(doc, /Pixel Purple Cat Mascot Contract/);
  assert.match(doc, /#f6f7f8/i);
});

test('UI chrome stays free of violet slop, decorative gradients, transition:all, and unstyled checkboxes', () => {
  const css = fs.readFileSync(CSS_PATH, 'utf8');
  const chromeCss = stripPixelCatBlock(css);

  assert.doesNotMatch(
    chromeCss,
    /--violet|7c3aed|8b5cf6|9333ea|a78bfa|c084fc|139,\s*92,\s*246|124,\s*58,\s*237|167,\s*139,\s*250/i,
    'UI chrome must not reintroduce violet washes or legacy --violet tokens outside the pixel cat mascot block'
  );
  assert.doesNotMatch(
    chromeCss,
    /linear-gradient\(|radial-gradient\(/i,
    'UI chrome must stay free of decorative gradients'
  );
  assert.doesNotMatch(
    chromeCss,
    /transition\s*:\s*all\b/i,
    'Avoid transition: all; animate explicit properties'
  );
  assert.match(css, /color-scheme:\s*light;/);
  assert.match(css, /color-scheme:\s*dark;/);
  assert.match(
    css,
    /\.dup-toggle input\[type="checkbox"\][\s\S]*?appearance:\s*none;/,
    'Checkboxes must be custom styled so native white checkboxes never leak in dark mode'
  );
});

test('Pixel purple cat animations and contrast tokens remain intact with zero missing keyframes', () => {
  const css = fs.readFileSync(CSS_PATH, 'utf8');
  for (const frame of [
    'cat-pace', 'cat-flip', 'cat-bob', 'leg-a', 'leg-b',
    'cat-breathe', 'cat-alert', 'cat-hop', 'cat-tremble',
    'tail-wag', 'cat-tail-flick', 'meow-pop', 'zzz-float', 'spark-pop',
  ]) {
    assert.match(css, new RegExp(`@keyframes\\s+${frame}\\b`), `Missing pixel cat keyframe: ${frame}`);
  }
  assert.match(css, /\.cat-runway\s*\{[\s\S]*?overflow:\s*visible;/);
  assert.match(css, /\.topbar\s*\{[\s\S]*?overflow:\s*visible;/);
});
