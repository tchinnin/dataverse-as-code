/** The build output a model file points to: a NuGet package or an assembly. */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { globFiles, isFile, isPattern, plainPath } from '../core/files.ts';
import { PyError, get, item, str, strip } from '../core/python.ts';
import type { Value } from '../core/python.ts';
import { parseXml } from '../core/xml.ts';
import { Zip } from '../core/zip.ts';
import { unitKind } from './model.ts';

export interface Artifact {
  path: string;
  sha256: string;
  version: string;
  nuspecId: string;
}

function nuspecInfo(file: string): { id: string; version: string } {
  const zip = new Zip(fs.readFileSync(file));
  const name = zip.names.find((n) => n.endsWith('.nuspec') && !n.includes('/'));
  if (name === undefined) throw new PyError('ValueError', `${path.basename(file)}: no .nuspec at the package root`);
  const root = parseXml(zip.read(name));
  const find = (tag: string): string => {
    for (const element of root.descendants()) if (element.tag.split('}').at(-1) === tag) return strip(element.text);
    return '';
  };
  return { id: find('id'), version: find('version') };
}

const versionKey = (version: string): bigint[] => (version || '0').split(/[.\-+]/).map((x) => (/^\d+$/.test(x) ? BigInt(x) : 0n));

function compareVersions(a: string, b: string): number {
  const [x, y] = [versionKey(a), versionKey(b)];
  for (const [i, part] of x.entries()) {
    const other = y[i];
    if (other === undefined) return 1;
    if (part !== other) return part < other ? -1 : 1;
  }
  return x.length - y.length;
}

/** The highest version, then the last built. Null when the project isn't built yet. */
export function locateArtifact(unitFile: string, data: Value): Artifact | null {
  const kind = unitKind(data);
  const pattern = str(item(get(data, kind), kind === 'package' ? 'nupkg' : 'dll'));
  const base = path.dirname(unitFile);
  const literal = path.isAbsolute(pattern) ? pattern : plainPath(`${base}${path.sep}${pattern}`);
  if (isPattern(pattern) && path.isAbsolute(pattern)) {
    throw new PyError('NotImplementedError', 'Non-relative patterns are unsupported');
  }
  const matches = isPattern(pattern) ? globFiles(base, pattern) : isFile(literal) ? [literal] : [];
  const found = matches.map((file) => ({
    file, built: fs.statSync(file).mtimeMs, ...(kind === 'package' ? nuspecInfo(file) : { id: path.parse(file).name, version: '' }),
  }));
  const [first, ...others] = found;
  if (!first) return null;
  const best = others.reduce((a, b) => ((compareVersions(b.version, a.version) || b.built - a.built) > 0 ? b : a), first);
  return {
    path: best.file, sha256: crypto.createHash('sha256').update(fs.readFileSync(best.file)).digest('hex'), version: best.version,
    nuspecId: best.id,
  };
}

/** Whether an error says that the build output can't be read. */
export const isUnreadable = (error: unknown): error is Error =>
  error instanceof PyError ? ['BadZipFile', 'ParseError', 'ValueError'].includes(error.kind) : error instanceof Error && 'syscall' in error;
