export function unwrapStructuredReply(rawText) {
  const text = typeof rawText === 'string' ? rawText.trim() : '';
  if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const { summary } = JSON.parse(text);
      if (typeof summary === 'string' && summary.trim()) return summary.trim();
    } catch { /* Plain text can also contain braces. */ }
  }
  return text;
}

export function withoutCodeBlocks(text) {
  return text.replace(/^\s*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^\s*\1\s*$|(?![\s\S]))/gm, '');
}

export function plainText(text) {
  return withoutCodeBlocks(unwrapStructuredReply(text))
    .replace(/\[([^\]\n]+)\]\([^\n)]*\)/g, '$1')
    .replace(/\*\*|`+/g, '')
    .replace(/(?<![\w.])__([^_\n]+)__(?![\w.])/g, '$1')
    .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*•]\s+)/gm, '')
    .trim();
}

export function short(text, limit) {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= limit ? line : line.slice(0, limit - 1).trimEnd() + '…';
}

