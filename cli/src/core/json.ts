/** JSON as Python reads and writes it: key order, `1` / `1.0`, big integers, separators. */
import { PyError, PyFloat, compareText, isNumber, normInt, numericCompare, repr, setItem, str, typeName } from './python.ts';
import type { Dict, Value } from './python.ts';

/** What `dumps` accepts: values, and plain objects for the structures built in the code. */
export type Json = Value | undefined | Json[] | { [key: string]: Json };

export interface DumpOptions {
  indent?: number;
  sortKeys?: boolean;
  /** `default=str`: dates and other values are written as text. */
  defaultStr?: boolean;
  /** `ensure_ascii=True`: other characters are written as `\\uXXXX`. */
  ascii?: boolean;
}

function quoteText(s: string): string {
  // eslint-disable-next-line no-control-regex
  return `"${s.replace(/["\\\x00-\x1f]/g, (ch) => {
    const short = { '"': '\\"', '\\': '\\\\', '\n': '\\n', '\r': '\\r', '\t': '\\t', '\f': '\\f', '\b': '\\b' }[ch];
    return short ?? `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
  })}"`;
}

function floatText(v: PyFloat): string {
  if (Number.isNaN(v.value)) return 'NaN';
  if (!Number.isFinite(v.value)) return v.value < 0 ? '-Infinity' : 'Infinity';
  return repr(v);
}

function keyText(k: Value): string {
  if (typeof k === 'string') return k;
  if (k === null) return 'null';
  if (typeof k === 'boolean') return k ? 'true' : 'false';
  if (k instanceof PyFloat) return floatText(k);
  if (isNumber(k)) return String(k);
  throw new PyError('TypeError', `keys must be str, int, float, bool or None, not ${typeName(k)}`);
}

/** `json.dumps(value, ensure_ascii=False, …)`. */
export function dumps(value: Json, options: DumpOptions = {}): string {
  const { indent, sortKeys = false, defaultStr = false, ascii = false } = options;
  const quote = (s: string): string =>
    ascii
      ? // eslint-disable-next-line no-control-regex
        quoteText(s).replace(/[^\x00-\x7e]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)
      : quoteText(s);
  const wrap = (open: string, close: string, parts: string[], level: number): string => {
    if (!parts.length) return open + close;
    if (indent === undefined) return open + parts.join(', ') + close;
    const pad = ' '.repeat(indent * (level + 1));
    return `${open}\n${pad}${parts.join(`,\n${pad}`)}\n${' '.repeat(indent * level)}${close}`;
  };
  const write = (v: Json, level: number): string => {
    if (v === null || v === undefined) return 'null';
    if (typeof v === 'string') return quote(v);
    if (typeof v === 'boolean' || typeof v === 'number' || typeof v === 'bigint') return String(v);
    if (v instanceof PyFloat) return floatText(v);
    if (Array.isArray(v)) return wrap('[', ']', v.map((x) => write(x, level + 1)), level);
    let pairs: [Value, Json][];
    if (v instanceof Map) pairs = [...v];
    else if (Object.getPrototypeOf(v) === Object.prototype) {
      pairs = Object.entries(v as Record<string, Json>).filter(([, x]) => x !== undefined);
    } else if (defaultStr) return quote(str(v as Value));
    else throw new PyError('TypeError', `Object of type ${typeName(v as Value)} is not JSON serializable`);
    if (sortKeys) {
      pairs.sort(([a], [b]) => {
        if (typeof a === 'string' && typeof b === 'string') return compareText(a, b);
        if (isNumber(a) && isNumber(b)) return numericCompare(a, b);
        throw new PyError('TypeError', `'<' not supported between instances of '${typeName(b)}' and '${typeName(a)}'`);
      });
    }
    return wrap('{', '}', pairs.map(([k, x]) => `${quote(keyText(k))}: ${write(x, level + 1)}`), level);
  };
  return write(value, 0);
}

/** `json.loads(text)`: objects are Dicts, floats are PyFloat. Throws a ValueError. */
export function loads(text: string): Value {
  let pos = 0;
  const fail = (message: string, at = pos): never => {
    const before = text.slice(0, at);
    const line = before.split('\n').length;
    throw new PyError(
      'ValueError',
      `${message}: line ${line} column ${at - before.lastIndexOf('\n')} (char ${at})`,
    );
  };
  const space = (): void => {
    while (pos < text.length && ' \t\n\r'.includes(text.charAt(pos))) pos++;
  };
  const string = (): string => {
    const start = pos;
    let out = '';
    pos++;
    for (;;) {
      if (pos >= text.length) fail('Unterminated string starting at', start);
      const ch = text.charAt(pos++);
      if (ch === '"') return out;
      if (ch < ' ') fail('Invalid control character at', pos - 1);
      if (ch !== '\\') {
        out += ch;
        continue;
      }
      const esc = text.charAt(pos++);
      const plain = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }[esc];
      if (plain !== undefined) out += plain;
      else if (esc === 'u' && /^[0-9a-fA-F]{4}$/.test(text.slice(pos, pos + 4))) {
        out += String.fromCharCode(parseInt(text.slice(pos, pos + 4), 16));
        pos += 4;
      } else fail(esc === 'u' ? 'Invalid \\uXXXX escape' : 'Invalid \\escape', pos - 1);
    }
  };
  const number = /-?(?:0|[1-9][0-9]*)(\.[0-9]+)?([eE][-+]?[0-9]+)?/y;
  const value = (): Value => {
    const ch = text.charAt(pos);
    if (ch === '"') return string();
    if (ch === '{') {
      const out: Dict = new Map();
      pos++;
      space();
      if (text.charAt(pos) === '}') {
        pos++;
        return out;
      }
      for (;;) {
        if (text.charAt(pos) !== '"') fail('Expecting property name enclosed in double quotes');
        const key = string();
        space();
        if (text.charAt(pos) !== ':') fail("Expecting ':' delimiter");
        pos++;
        space();
        setItem(out, key, value());
        space();
        const next = text.charAt(pos);
        if (next === '}') {
          pos++;
          return out;
        }
        if (next !== ',') fail("Expecting ',' delimiter");
        pos++;
        space();
      }
    }
    if (ch === '[') {
      const out: Value[] = [];
      pos++;
      space();
      if (text.charAt(pos) === ']') {
        pos++;
        return out;
      }
      for (;;) {
        out.push(value());
        space();
        const next = text.charAt(pos);
        if (next === ']') {
          pos++;
          return out;
        }
        if (next !== ',') fail("Expecting ',' delimiter");
        pos++;
        space();
      }
    }
    for (const [word, v] of [['true', true], ['false', false], ['null', null]] as const) {
      if (text.startsWith(word, pos)) {
        pos += word.length;
        return v;
      }
    }
    for (const [word, v] of [['NaN', NaN], ['Infinity', Infinity], ['-Infinity', -Infinity]] as const) {
      if (text.startsWith(word, pos)) {
        pos += word.length;
        return new PyFloat(v);
      }
    }
    number.lastIndex = pos;
    const m = number.exec(text);
    if (!m) return fail('Expecting value');
    pos += m[0].length;
    return m[1] !== undefined || m[2] !== undefined ? new PyFloat(Number(m[0])) : normInt(BigInt(m[0]));
  };
  space();
  const out = value();
  space();
  if (pos !== text.length) fail('Extra data');
  return out;
}
