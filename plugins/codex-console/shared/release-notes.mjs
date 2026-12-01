const FULL_CHANGELOG_RE = /^\s*\*{0,2}full\s+changelog\*{0,2}\s*:/i;
const GENERIC_HEADING_RE = /^what['’]s\s+changed$/i;
const AUTO_PR_SUFFIX_RE = /\s+by\s+@[A-Za-z0-9_-]+\s+in\s+https?:\/\/\S+\s*$/i;
const TRAILING_PR_NUM_RE = /\s*\(#\d+\)\s*$/;
const TRAILING_PR_LINK_RE = /\s*\(https?:\/\/github\.com\/[^\s)]+\)\s*$/i;
const HORIZONTAL_RULE_RE = /^\s*(?:[-*_]\s*){3,}$/;
const HAN_RE = /\p{Script=Han}/u;
const ENGLISH_SECTION_RE = /^(?:english|en|release\s+notes(?:\s*\(en\))?|highlights)\b/i;
const CHINESE_SECTION_RE = /^(?:zh(?:-cn)?|chinese)\b/i;

function classifyLangHeading(rawText) {
  const cleaned = stripFormatting(rawText)
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .trim();
  if (!cleaned) return null;
  if (HAN_RE.test(cleaned) || CHINESE_SECTION_RE.test(cleaned)) return 'zh-CN';
  if (ENGLISH_SECTION_RE.test(cleaned)) return 'en';
  return null;
}

function stripFormatting(text) {
  return String(text || '')
    .replace(/\[([^\]]+)\]\((?:https?:\/\/[^)\s]+|[^)\s]+)\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s*#{1,6}\s*/, '')
    .trim();
}

function cleanNoise(line) {
  return String(line || '')
    .replace(AUTO_PR_SUFFIX_RE, '')
    .replace(TRAILING_PR_LINK_RE, '')
    .replace(TRAILING_PR_NUM_RE, '')
    .trim();
}

export function selectLocaleReleaseNotes(rawMarkdown, locale = 'en') {
  const normalized = String(rawMarkdown || '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) return '';

  const lines = normalized.split('\n');
  for (const level of [2, 3]) {
    const prefix = '#'.repeat(level);
    const headingRe = new RegExp(`^${prefix}\\s+(.+)$`);
    const sections = [];
    let current = null;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const anyHeading = line.match(/^(#{1,6})\s+(.+)$/);
      if (anyHeading && anyHeading[1].length < level) {
        current = null;
        continue;
      }
      const m = line.match(headingRe);
      if (m) {
        const lang = classifyLangHeading(m[1]);
        current = { lang, lines: [] };
        sections.push(current);
      } else if (current) {
        current.lines.push(line);
      }
    }

    const hasEn = sections.some(s => s.lang === 'en');
    const hasZh = sections.some(s => s.lang === 'zh-CN');
    if (hasEn && hasZh) {
      const target = locale === 'zh-CN' ? 'zh-CN' : 'en';
      const picked = sections.find(s => s.lang === target);
      if (picked) return picked.lines.join('\n').trim();
    }
  }

  return normalized;
}

export function parseInlineTokens(rawText) {
  const input = String(rawText || '').replace(/\[([^\]]+)\]\((?:https?:\/\/[^)\s]+|[^)\s]+)\)/g, '$1');
  const tokens = [];
  const tokenRe = /\*\*([^*]+)\*\*|`([^`]+)`/g;
  let lastIndex = 0;
  let match;

  const pushText = chunk => {
    const cleaned = chunk.replace(/\*\*/g, '').replace(/(^|\s)#{1,6}\s+/g, '$1');
    if (cleaned) tokens.push({ type: 'text', text: cleaned });
  };

  while ((match = tokenRe.exec(input)) !== null) {
    if (match.index > lastIndex) {
      pushText(input.slice(lastIndex, match.index));
    }
    if (match[1] !== undefined) {
      tokens.push({ type: 'strong', text: match[1] });
    } else if (match[2] !== undefined) {
      tokens.push({ type: 'code', text: match[2] });
    }
    lastIndex = tokenRe.lastIndex;
  }

  if (lastIndex < input.length) {
    pushText(input.slice(lastIndex));
  }

  return tokens;
}

export function parseReleaseNotes(rawMarkdown, locale = 'en') {
  const selected = selectLocaleReleaseNotes(rawMarkdown, locale);
  if (!selected) return [];

  const blocks = [];
  let activeList = null;

  const flushList = () => {
    if (activeList && activeList.items.length) {
      blocks.push(activeList);
    }
    activeList = null;
  };

  for (const rawLine of selected.split('\n')) {
    const line = rawLine.replace(/^\s*>\s?/, '').trim();
    if (!line || HORIZONTAL_RULE_RE.test(line)) {
      flushList();
      continue;
    }
    if (FULL_CHANGELOG_RE.test(line)) {
      flushList();
      continue;
    }

    const headingMatch = line.match(/^#{1,6}\s+(.+)$/);
    if (headingMatch) {
      flushList();
      const text = stripFormatting(headingMatch[1]);
      if (!text || GENERIC_HEADING_RE.test(text)) continue;
      blocks.push({ type: 'heading', text });
      continue;
    }

    const listMatch = line.match(/^(?:[-*•]|\d+[.)])\s+(.+)$/);
    if (listMatch) {
      const cleaned = cleanNoise(listMatch[1]);
      if (!cleaned) continue;
      if (!activeList) activeList = { type: 'list', items: [] };
      activeList.items.push(parseInlineTokens(cleaned));
      continue;
    }

    flushList();
    const cleaned = cleanNoise(line);
    if (!cleaned) continue;
    blocks.push({ type: 'paragraph', tokens: parseInlineTokens(cleaned) });
  }

  flushList();
  return blocks;
}
