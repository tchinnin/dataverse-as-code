/** Power Fx formulas: the comparison form, the columns they read, their creation order. */
import { PyError, entries, get, isSpace, lower, strip, truthy, typeName } from '../core/python.ts';
import type { Value } from '../core/python.ts';

type Token = ['str' | 'quoted' | 'name' | 'ws' | 'other', string];

/** Best effort: "…" strings ("" escapes), '…' quoted names and comments are opaque. */
function tokens(formula: Value): Token[] {
  if (!truthy(formula)) return [];
  if (typeof formula !== 'string') {
    throw new PyError('TypeError', `object of type '${typeName(formula)}' has no len()`);
  }
  const text = Array.from(formula);
  const out: Token[] = [];
  const n = text.length;
  const at = (i: number): string => text[i] ?? '';
  const until = (i: number, test: (ch: string) => boolean): number => {
    let j = i;
    while (j < n && test(at(j))) j++;
    return j;
  };
  let i = 0;
  while (i < n) {
    const c = at(i);
    let end: number;
    if (c === '"' || c === "'") {
      end = i + 1;
      while (end < n && (at(end) !== c || at(end + 1) === c)) end += at(end) === c ? 2 : 1;
      out.push([c === '"' ? 'str' : 'quoted', text.slice(i, end + 1).join('')]);
      end++;
    } else if (c === '/' && at(i + 1) === '/') {
      end = until(i, (ch) => ch !== '\n');
      out.push(['ws', ' ']);
    } else if (c === '/' && at(i + 1) === '*') {
      end = i;
      while (end < n && !(at(end) === '*' && at(end + 1) === '/')) end++;
      end = Math.min(n, end + 2);
      out.push(['ws', ' ']);
    } else if (isSpace(c)) {
      end = until(i, isSpace);
      out.push(['ws', ' ']);
    } else if (/[\p{L}_]/u.test(c)) {
      end = until(i, (ch) => /[\p{L}\p{N}_]/u.test(ch));
      out.push(['name', text.slice(i, end).join('')]);
    } else {
      end = i + 1;
      out.push(['other', c]);
    }
    i = end;
  }
  return out;
}

/** Formula as compared by the plan: leading '=' dropped, whitespace and line breaks collapsed to
 * one space outside string literals, comments kept out of the comparison. */
export function normaliseFormula(formula: Value): string {
  const parts: string[] = [];
  for (const [kind, value] of tokens(formula)) {
    if (kind !== 'ws' || (parts.length && parts.at(-1) !== ' ')) parts.push(value);
  }
  const out = strip(parts.join(''));
  return out.startsWith('=') ? strip(out.slice(1)) : out;
}

/** Names a formula reads on its own row: a name after '.' is a column of a related table. */
export function formulaRefs(formula: Value): string[] {
  const refs: string[] = [];
  let previous = '';
  for (const [kind, value] of tokens(formula)) {
    if (kind === 'ws') continue;
    if (kind === 'name' && previous !== '.') refs.push(value);
    previous = kind === 'other' ? value : kind;
  }
  return refs;
}

/** Column names with formulas placed after the formulas they read. ValueError on a cycle. */
export function formulaOrder(columns: Value): string[] {
  const all = entries(columns).map(([name, col]): [string, Value] => [name as string, truthy(col) ? col : new Map()]);
  const byLower = new Map(all.map(([name]) => [lower(name), name]));
  const position = new Map(all.map(([name], i) => [name, i]));
  const isFormula = (name: string): boolean => {
    const col = get(columns, name);
    return truthy(col) && get(col, 'type') === 'formula';
  };
  const reads = new Map<string, string[]>();
  for (const [name, col] of all) {
    if (get(col, 'type') !== 'formula') continue;
    const names = formulaRefs(get(col, 'formula'))
      .map((ref) => ref.toLowerCase())
      .filter((ref) => ref !== name.toLowerCase())
      .map((ref) => byLower.get(ref))
      .filter((ref): ref is string => ref !== undefined && isFormula(ref));
    reads.set(name, [...new Set(names)].sort((a, b) => (position.get(a) ?? 0) - (position.get(b) ?? 0)));
  }
  const ordered: string[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (name: string, path: string[]): void => {
    if (state.get(name) === 'done') return;
    if (state.get(name) === 'visiting') throw new PyError('ValueError', [...path, name].join(' → '));
    state.set(name, 'visiting');
    for (const next of reads.get(name) ?? []) visit(next, [...path, name]);
    state.set(name, 'done');
    ordered.push(name);
  };
  for (const [name] of all) visit(name, []);
  return ordered;
}
