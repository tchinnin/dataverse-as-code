/** The classes a plug-in project declares, from its .cs files: a .NET assembly can't be inspected
 * without .NET. Best effort. */
import * as fs from 'node:fs';
import { filesBelow, hasSuffix } from '../core/files.ts';
import { strip } from '../core/python.ts';
import { isSkippedFolder } from './model.ts';

const W = '[\\p{L}\\p{N}_]';
const S = '[^\\S\\ufeff]';
const CLASS = new RegExp(`(?<!${W})class${S}+(${W}+)(?:${S}*<[^>{]*>)?${S}*(?::${S}*([^{]+?))?${S}*(?:where(?!${W})[^{]*)?\\{`, 'gu');
const NAMESPACE = new RegExp(`(?:^|\\n)${S}*namespace${S}+((?:${W}|\\.)+)${S}*[;{]`, 'u');

/** `Namespace.Class` → names of its base types. */
export function scanSources(folder: string): Map<string, string[]> {
  const classes = new Map<string, string[]>();
  for (const file of filesBelow(folder, hasSuffix('.cs'), isSkippedFolder)) {
    const text = new TextDecoder('utf-8', { ignoreBOM: true })
      .decode(fs.readFileSync(file)).replace(/\r\n?/g, '\n').replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '');
    const namespace = NAMESPACE.exec(text)?.[1];
    for (const [, name = '', bases = ''] of text.matchAll(CLASS)) {
      classes.set(
        namespace ? `${namespace}.${name}` : name,
        bases.split(',').map(strip).filter(Boolean).map((b) => (b.split('<')[0] ?? '').split('.').at(-1) ?? ''),
      );
    }
  }
  return classes;
}

/** The classes that reach PluginBase or IPlugin through their base types. */
export function pluginClasses(classes: ReadonlyMap<string, readonly string[]>): Set<string> {
  const byShortName = new Map<string, string[]>();
  for (const full of classes.keys()) {
    const short = full.split('.').at(-1) ?? full;
    byShortName.set(short, [...(byShortName.get(short) ?? []), full]);
  }
  const isPlugin = (full: string, seen: ReadonlySet<string>): boolean =>
    (classes.get(full) ?? []).some((base) =>
      base === 'IPlugin' || base === 'PluginBase' ||
      (byShortName.get(base) ?? []).some((c) => !seen.has(c) && isPlugin(c, new Set([...seen, c]))));
  return new Set([...classes.keys()].filter((full) => isPlugin(full, new Set([full]))));
}
