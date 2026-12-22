/** Paths and files, with the rules the Python tool relied on (pathlib, universal newlines). */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PyError, compareText } from './python.ts';

const windows = process.platform === 'win32';

export const isFile = (p: string): boolean => fs.statSync(p, { throwIfNoEntry: false })?.isFile() ?? false;
export const isDir = (p: string): boolean => fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;

/** `str(Path(p))`: separators and `.` segments cleaned, `..` kept. */
export function plainPath(p: string): string {
  const { root } = path.parse(p);
  const parts = p.slice(root.length).split(windows ? /[\\/]+/ : /\/+/).filter((s) => s && s !== '.');
  return (windows ? root.replaceAll('/', '\\') : root) + parts.join(path.sep) || '.';
}

/** Absolute path with symbolic links resolved, for the part of the path that exists. */
export function resolvePath(p: string): string {
  const absolute = path.resolve(p);
  const missing: string[] = [];
  let existing = absolute;
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(existing), ...missing);
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return absolute;
      missing.unshift(path.basename(existing));
      existing = parent;
    }
  }
}

/** The folder and every folder above it, nearest first. */
export function withParents(p: string): string[] {
  const out = [p];
  for (let parent = path.dirname(p); parent !== out.at(-1); parent = path.dirname(parent)) out.push(parent);
  return out;
}

export const isInside = (p: string, folder: string): boolean => withParents(p).includes(folder);

/** A UTF-8 text with every line break read as `\n`. */
export function readText(p: string): string {
  let bytes: Uint8Array;
  try {
    bytes = fs.readFileSync(p);
  } catch (error) {
    // Node leaves the path out when it is a folder.
    throw error instanceof Error ? Object.assign(error, { path: p }) : error;
  }
  return decodeUtf8(bytes).replace(/\r\n?/g, '\n');
}

export function decodeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new PyError('UnicodeDecodeError', "'utf-8' codec can't decode the file: invalid UTF-8");
  }
}

/** Writes a text as is (`\n` line breaks on every system), creating its folder. */
export function writeText(p: string, text: string): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text, 'utf8');
}

/** The text with the line breaks of the system. */
export const nativeText = (text: string): string => (os.EOL === '\n' ? text : text.replaceAll('\n', os.EOL));

/** Writes a text with the line breaks of the system, creating its folder. */
export function writeNativeText(p: string, text: string): void {
  writeText(p, nativeText(text));
}

const sortKey = (name: string): string => (windows ? name.toLowerCase() : name);

/** Names in a folder that end with a suffix, in the order Python sorts paths. Empty when the
 * folder doesn't exist. */
export function listNames(dir: string, suffix = ''): string[] {
  if (!isDir(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => (windows ? name.toLowerCase().endsWith(suffix.toLowerCase()) : name.endsWith(suffix)))
    .sort((a, b) => compareText(sortKey(a), sortKey(b)));
}

export const listFiles = (dir: string, suffix: string): string[] =>
  listNames(dir, suffix).map((name) => path.join(dir, name));

/** Paths in the order Python sorts them: folder by folder. */
export function sortPaths(paths: Iterable<string>): string[] {
  const parts = (p: string): string[] => sortKey(p).split(path.sep);
  return [...paths].map((p) => ({ p, key: parts(p) })).sort((a, b) => {
    for (const [i, part] of a.key.entries()) {
      const other = b.key[i];
      if (other === undefined) return 1;
      if (part !== other) return compareText(part, other);
    }
    return a.key.length - b.key.length;
  }).map(({ p }) => p);
}

/** Every file below a folder, sorted. The folders `skip` names are not entered, nor are links to a
 * folder. */
export function filesBelow(root: string, wanted: (name: string) => boolean, skip: (folder: string) => boolean): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of entriesOf(dir)) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skip(entry.name)) walk(full);
      } else if (wanted(entry.name) && isFile(full)) found.push(full);
    }
  };
  walk(root);
  return sortPaths(found);
}

/** A folder that can't be read has no entries. */
function entriesOf(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

export const hasSuffix = (suffix: string) => (name: string): boolean => sortKey(name).endsWith(sortKey(suffix));

export const isPattern = (p: string): boolean => /[*?[]/.test(p);

/** One segment of a pattern: `*`, `?`, `[abc]`, `[!abc]`. */
function segmentRegExp(segment: string): RegExp {
  const source = segment.replace(/\[(!?)(\]?[^\]]*)\]|[\s\S]/gu, (part: string, not?: string, set?: string) => {
    if (set) return `[${not ? '^' : ''}${set.replace(/[\\[\]^]/g, '\\$&')}]`;
    if (part === '*') return '.*';
    return part === '?' ? '.' : part.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
  });
  return new RegExp(`^${source}$`, windows ? 'isu' : 'su');
}

/** The files a relative pattern matches below a folder, sorted. `**`: any number of folders. */
export function globFiles(base: string, pattern: string): string[] {
  const segments = pattern.split(windows ? /[\\/]+/ : /\/+/).filter((s) => s && s !== '.');
  const found = new Set<string>();
  const walk = (dir: string, at: number): void => {
    const segment = segments[at];
    if (segment === undefined) return;
    const last = at === segments.length - 1;
    const enter = (name: string): void => {
      const full = dir.endsWith(path.sep) ? dir + name : dir + path.sep + name;
      if (!last) walk(full, at + 1);
      else if (isFile(full)) found.add(full);
    };
    if (segment === '**') {
      walk(dir, at + 1);
      for (const entry of entriesOf(dir)) if (entry.isDirectory()) walk(path.join(dir, entry.name), at);
    } else if (isPattern(segment)) {
      const expression = segmentRegExp(segment);
      for (const { name } of entriesOf(dir)) if (expression.test(name)) enter(name);
    } else enter(segment);
  };
  walk(base, 0);
  return sortPaths(found);
}
