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

export function selectedPatch(files, selected) {
  return files.flatMap(file => {
    if (selected.has(diffKey(file.path))) return file.patch || file.path;
    const { header, hunks } = splitPatch(file.patch);
    const picked = hunks.filter((_, index) => selected.has(diffKey(file.path, index)));
    return picked.length ? [...header, ...picked.flat()].join('\n') : [];
  }).join('\n\n');
}
