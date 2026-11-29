import fs from 'node:fs';
import path from 'node:path';

const IS_WIN = process.platform === 'win32';

// Strip Windows extended-length prefixes so drive/UNC roots resolve consistently without lstat EISDIR errors.
export function stripExtendedPathPrefix(value) {
  if (!IS_WIN || typeof value !== 'string') return value;
  if (value.startsWith('\\\\?\\UNC\\')) return '\\\\' + value.slice(8);
  if (/^\\\\\?\\[A-Za-z]:(?:\\|$)/.test(value)) return value.slice(4);
  return value;
}

// Normalize lexical paths without resolving symlinks. Windows paths are case-insensitive.
export function normalizePath(value) {
  const resolved = path.resolve(stripExtendedPathPrefix(value));
  return IS_WIN ? resolved.toLowerCase() : resolved;
}

export function realPath(value) {
  return stripExtendedPathPrefix(fs.realpathSync.native(stripExtendedPathPrefix(value)));
}

// Resolve existing aliases (including Windows 8.3 names) and existing parents of new paths.
export function canonicalPath(value) {
  const resolved = path.resolve(stripExtendedPathPrefix(value));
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
  let current = path.resolve(stripExtendedPathPrefix(value));
  const root = path.parse(current).root;
  while (current && current !== root) {
    if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) return true;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}
