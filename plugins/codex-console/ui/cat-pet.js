import { DEFAULT_LOCALE, translate } from '../shared/i18n.mjs';

// Starry-Night Purple Cat Badge palette (16 × 13 crisp pixel sprite).
const BODY = '#9B7BF7';
const HIGHLIGHT = '#C4B5FD';
const PAW = '#7C5CE0';
const EAR_INNER = '#F472B6';
const INK = '#151226';
const BLUSH = '#F472B6';
const SPARK = '#38BDF8';
const GOLD = '#FBBF24';

function rect(x, y, width = 1, height = 1, color = BODY) {
  return `<rect x="${x}" y="${y}" width="${width}" height="${height}" fill="${color}"/>`;
}

function face(mode) {
  if (mode === 'happy' || mode === 'celebrating') {
    const smile = x => rect(x, 5, 1, 1, INK) + rect(x + 1, 4, 1, 1, INK) + rect(x + 2, 5, 1, 1, INK);
    return smile(2) + smile(8) + rect(1, 6, 1, 1, BLUSH) + rect(11, 6, 1, 1, BLUSH);
  }
  if (mode === 'angry') {
    return rect(2, 4, 1, 1, INK) + rect(3, 5, 2, 1, INK) + rect(8, 5, 2, 1, INK) + rect(10, 4, 1, 1, INK);
  }
  if (mode === 'shake') {
    return rect(2, 5, 2, 1, INK) + rect(9, 4, 2, 1, INK);
  }
  if (mode === 'sleeping') {
    return rect(2, 5, 2, 1, INK) + rect(8, 5, 2, 1, INK);
  }
  if (mode === 'thinking') {
    // Glancing upward while reasoning
    return rect(2, 3, 2, 2, INK) + rect(9, 3, 2, 2, INK) + rect(2, 3, 1, 1, HIGHLIGHT) + rect(9, 3, 1, 1, HIGHLIGHT);
  }
  if (mode === 'coding' || mode === 'working') {
    // Focused cyan-glint eyes
    return rect(2, 4, 2, 2, INK) + rect(9, 4, 2, 2, INK) + rect(2, 4, 1, 1, SPARK) + rect(9, 4, 1, 1, SPARK);
  }
  if (mode === 'reviewing') {
    // Analytical monocle / inspection glint
    return rect(2, 4, 1, 2, INK) + rect(8, 3, 3, 3, HIGHLIGHT) + rect(9, 4, 1, 1, INK);
  }
  if (mode === 'blocked') {
    // Wide alert eyes
    return rect(2, 4, 2, 2, INK) + rect(9, 4, 2, 2, INK) + rect(6, 6, 1, 1, GOLD);
  }
  return rect(2, 4, 1, 2, INK) + rect(9, 4, 1, 2, INK);
}

function legs(xs) {
  return xs.map(x => rect(x, 9) + rect(x, 10, 1, 1, PAW)).join('');
}

const bubbles = { hop: 'Meow~', happy: '♥', shake: 'Hmph!', angry: '💢 Stop poking!' };

function overlay(mode, locale) {
  if (Object.hasOwn(bubbles, mode)) {
    return `<span class="cat-meow" aria-hidden="true">${translate(locale, bubbles[mode])}</span>`;
  }
  if (mode === 'sleeping') {
    return '<span class="cat-zzz" aria-hidden="true"><span>z</span><span>Z</span><span>z</span></span>';
  }
  if (mode === 'thinking') return '<span class="cat-badge thinking" aria-hidden="true">…</span>';
  if (mode === 'coding' || mode === 'working') return '<span class="cat-badge spark" aria-hidden="true">✦</span>';
  if (mode === 'reviewing') return '<span class="cat-badge reviewing" aria-hidden="true">◎</span>';
  if (mode === 'celebrating') return '<span class="cat-badge celebrating" aria-hidden="true">★</span>';
  if (mode === 'blocked') return '<span class="cat-badge blocked" aria-hidden="true">!</span>';
  return '';
}

const VALID_MODES = new Set([
  'strolling', 'thinking', 'coding', 'reviewing', 'celebrating', 'blocked', 'sleeping', 'working',
]);

export function renderPixelCat({ mode = 'strolling', reaction, locale = DEFAULT_LOCALE,
  label = translate(locale, 'Play with the pixel cat'), freezeLeft, freezeFlip }) {
  const reacting = Object.hasOwn(bubbles, reaction);
  const pose = reacting ? reaction : (VALID_MODES.has(mode) ? mode : 'strolling');
  const walkerStyle = reacting && Number.isFinite(freezeLeft) ? `style="left:${freezeLeft}px"` : '';
  const facingStyle = reacting ? `style="transform:scaleX(${freezeFlip === -1 ? -1 : 1})"` : '';
  const name = String(label).replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return `
    <button type="button" id="btnCatPet" class="cat-runway mode-${pose} tip-trigger tip-bottom-right"
            data-tip="${name}" aria-label="${name}">
      <span class="cat-walker" ${walkerStyle}>
        ${overlay(pose, locale)}
        <span class="cat-facing" ${facingStyle}>
          <svg class="cat-svg" viewBox="0 0 16 13" width="26" height="21" shape-rendering="crispEdges" aria-hidden="true">
            <rect x="1" y="11" width="12" height="1" fill="var(--cat-shadow)"/>
            ${rect(1, 0)}${rect(1, 1, 2)}${rect(2, 1, 1, 1, EAR_INNER)}${rect(12, 0)}${rect(11, 1, 2)}${rect(11, 1, 1, 1, EAR_INNER)}
            ${rect(1, 2, 12, 7)}
            ${rect(4, 2, 6, 1, HIGHLIGHT)}
            <g class="cat-tail">${rect(13, 6, 1, 1, PAW)}${rect(13, 7)}${rect(14, 4, 1, 3)}</g>
            ${face(pose)}
            <g class="cat-legs-a">${legs([2, 4, 9, 11])}</g>
            <g class="cat-legs-b">${legs([1, 5, 8, 12])}</g>
          </svg>
        </span>
      </span>
    </button>`;
}
