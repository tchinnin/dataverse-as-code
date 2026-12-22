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

/** Writes a text with the line breaks of the system, creating its folder. */
export function writeNativeText(p: string, text: string): void {
  writeText(p, os.EOL === '\n' ? text : text.replaceAll('\n', os.EOL));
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
