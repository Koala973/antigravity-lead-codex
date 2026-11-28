import fs from 'node:fs';
import path from 'node:path';

const IS_WIN = process.platform === 'win32';

// Normalize lexical paths without resolving symlinks. Windows paths are case-insensitive.
export function normalizePath(value) {
  const resolved = path.resolve(value);
  return IS_WIN ? resolved.toLowerCase() : resolved;
}

export function realPath(value) {
  return fs.realpathSync.native(value);
}

// Resolve existing aliases (including Windows 8.3 names) and existing parents of new paths.
export function canonicalPath(value) {
  const resolved = path.resolve(value);
  try {
    return realPath(resolved);
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(error?.code)) throw error;
    const parent = path.dirname(resolved);
    return parent === resolved ? resolved : path.join(canonicalPath(parent), path.basename(resolved));
  }
}

export function sameResolvedPath(a, b) {
  return typeof a === 'string' && typeof b === 'string' && normalizePath(a) === normalizePath(b);
}

export function samePath(a, b) {
  return typeof a === 'string' && typeof b === 'string' && Boolean(a) && Boolean(b) &&
    sameResolvedPath(canonicalPath(a), canonicalPath(b));
}

export function pathWithin(root, candidate) {
  const rel = path.relative(normalizePath(canonicalPath(root)), normalizePath(canonicalPath(candidate)));
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

// Keep the existing symlink boundary while allowing case-only and 8.3 aliases.
export function pathHasSymlink(value) {
  let current = path.resolve(value);
  while (true) {
    if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}
