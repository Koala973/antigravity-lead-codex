export function diffKey(path, hunk = null) {
  return JSON.stringify([path, hunk]);
}

export function splitPatch(patch) {
  const lines = String(patch || '').replace(/\r\n/g, '\n').split('\n');
  const header = [];
  const hunks = [];
  let current = header;
  for (const line of lines) {
    if (/^@@ /.test(line)) {
      current = [];
      hunks.push(current);
    }
    current.push(line);
  }
  return { header, hunks };
}

export function parseHunkHeader(headerLine) {
  const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(String(headerLine || ''));
  if (!match) return { oldStart: 1, newStart: 1 };
  return { oldStart: Number(match[1]) || 1, newStart: Number(match[2]) || 1 };
}

export function annotateHunkLines(hunkLines) {
  if (!Array.isArray(hunkLines) || !hunkLines.length) return [];
  const { oldStart, newStart } = parseHunkHeader(hunkLines[0]);
  let oldCur = oldStart;
  let newCur = newStart;
  const result = [];
  for (let i = 1; i < hunkLines.length; i++) {
    const raw = hunkLines[i];
    if (raw.startsWith('+')) {
      result.push({ raw, tone: 'add', oldLine: null, newLine: newCur, lineNo: newCur, side: 'new' });
      newCur++;
    } else if (raw.startsWith('-')) {
      result.push({ raw, tone: 'delete', oldLine: oldCur, newLine: null, lineNo: oldCur, side: 'old' });
      oldCur++;
    } else if (raw.startsWith('\\')) {
      result.push({ raw, tone: 'meta', oldLine: null, newLine: null, lineNo: null, side: 'meta' });
    } else {
      result.push({ raw, tone: 'context', oldLine: oldCur, newLine: newCur, lineNo: newCur, side: 'new' });
      oldCur++;
      newCur++;
    }
  }
  return result;
}

export function formatInlineReviewBundle({ taskTitle, comments = [] }) {
  if (!comments.length) return '';
  const byFile = new Map();
  for (const item of comments) {
    const list = byFile.get(item.filePath) || [];
    list.push(item);
    byFile.set(item.filePath, list);
  }
  const sections = [];
  for (const [filePath, items] of byFile) {
    const sorted = [...items].sort((a, b) => (a.lineNo || 0) - (b.lineNo || 0));
    const lines = sorted.map(c => {
      const loc = c.lineNo ? `${filePath}:${c.lineNo}` : filePath;
      const snippet = c.lineText ? `\n  > \`${String(c.lineText).trim().slice(0, 180)}\`` : '';
      return `- **${loc}** (${c.side === 'old' ? 'removed' : 'line'}): ${c.text.trim()}${snippet}`;
    });
    sections.push(`### ${filePath}\n${lines.join('\n')}`);
  }
  const head = taskTitle
    ? `Please address the following inline diff review comments for "${taskTitle}":`
    : 'Please address the following inline diff review comments:';
  return `${head}\n\n${sections.join('\n\n')}`;
}

export function selectedPatch(files, selected) {
  return files.flatMap(file => {
    if (selected.has(diffKey(file.path))) return file.patch || file.path;
    const { header, hunks } = splitPatch(file.patch);
    const picked = hunks.filter((_, index) => selected.has(diffKey(file.path, index)));
    return picked.length ? [...header, ...picked.flat()].join('\n') : [];
  }).join('\n\n');
}
