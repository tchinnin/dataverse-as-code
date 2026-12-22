/**
 * Python value semantics.
 *
 * The model files, the plans and the messages of dvac were defined by a Python tool. The
 * notions JavaScript doesn't have are kept here, once: `1` is not `1.0`, integers of any
 * size, mappings with ordered keys of any type, truthiness, `repr`, and text sorted by code
 * point (never by the locale of the machine).
 */

/** A YAML or JSON number written as a float: `1.0` stays distinct from `1`. */
export class PyFloat {
  readonly value: number;
  constructor(value: number) {
    this.value = value;
  }
}

const pad = (n: number, width: number): string => String(n).padStart(width, '0');

/** A YAML date (`2024-01-31`). */
export class PyDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  constructor(year: number, month: number, day: number) {
    checkDate(year, month, day);
    this.year = year;
    this.month = month;
    this.day = day;
  }
  iso(): string {
    return `${pad(this.year, 4)}-${pad(this.month, 2)}-${pad(this.day, 2)}`;
  }
}

/** A YAML timestamp. `offset` is in minutes, null without a time zone. */
export class PyDateTime {
  readonly date: PyDate;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly micro: number;
  readonly offset: number | null;
  constructor(date: PyDate, hour: number, minute: number, second: number, micro: number, offset: number | null) {
    if (hour > 23) throw new PyError('ValueError', 'hour must be in 0..23');
    if (minute > 59) throw new PyError('ValueError', 'minute must be in 0..59');
    if (second > 59) throw new PyError('ValueError', 'second must be in 0..59');
    this.date = date;
    this.hour = hour;
    this.minute = minute;
    this.second = second;
    this.micro = micro;
    this.offset = offset;
  }
  iso(separator = 'T'): string {
    let out = `${this.date.iso()}${separator}${pad(this.hour, 2)}:${pad(this.minute, 2)}:${pad(this.second, 2)}`;
    if (this.micro) out += `.${pad(this.micro, 6)}`;
    if (this.offset !== null) {
      const abs = Math.abs(this.offset);
      out += `${this.offset < 0 ? '-' : '+'}${pad(Math.floor(abs / 60), 2)}:${pad(abs % 60, 2)}`;
    }
    return out;
  }
  /** Comparable instant; naive and aware values never compare equal. */
  instant(): string {
    const utc = Date.UTC(2000, this.date.month - 1, this.date.day, this.hour, this.minute, this.second);
    const d = new Date(utc);
    d.setUTCFullYear(this.date.year);
    return `${this.offset === null ? 'n' : 'a'}:${d.getTime() - (this.offset ?? 0) * 60000}:${this.micro}`;
  }
}

/** `!!binary` content. */
export class PyBytes {
  readonly bytes: Uint8Array;
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }
}

/** `!!set` content, in document order. */
export class PySet {
  readonly items: Value[];
  constructor(items: Value[]) {
    this.items = items;
  }
}

/** One entry of `!!omap` / `!!pairs`. */
export class PyTuple {
  readonly items: Value[];
  constructor(items: Value[]) {
    this.items = items;
  }
}

// An interface, because the two types refer to each other.
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface Dict extends Map<Value, Value> {}
export type Value =
  | null
  | boolean
  | number
  | bigint
  | string
  | PyFloat
  | PyDate
  | PyDateTime
  | PyBytes
  | PySet
  | PyTuple
  | Value[]
  | Dict;

/** An error Python would raise from a built-in operation. Nothing catches it on purpose except
 * where the Python tool did: it ends the command with exit code 1. */
export class PyError extends Error {
  readonly kind: string;
  constructor(kind: string, message: string) {
    super(message);
    this.name = kind;
    this.kind = kind;
  }
}

export function keyError(key: Value): PyError {
  return new PyError('KeyError', repr(key));
}

function checkDate(year: number, month: number, day: number): void {
  if (year < 1) throw new PyError('ValueError', `year ${year} is out of range`);
  if (month < 1 || month > 12) throw new PyError('ValueError', 'month must be in 1..12');
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;
  if (day < 1 || day > days) throw new PyError('ValueError', 'day is out of range for month');
}

// ------------------------------------------------------------------------- //
// Types
// ------------------------------------------------------------------------- //
export const isDict = (v: unknown): v is Dict => v instanceof Map;
export const isStr = (v: unknown): v is string => typeof v === 'string';
/** Python's `isinstance(v, int)`: booleans included. */
export const isInt = (v: unknown): v is number | bigint | boolean =>
  typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean';
export const isNumber = (v: unknown): v is number | bigint | boolean | PyFloat => isInt(v) || v instanceof PyFloat;

export function typeName(v: Value): string {
  if (v === null) return 'NoneType';
  if (typeof v === 'boolean') return 'bool';
  if (typeof v === 'number' || typeof v === 'bigint') return 'int';
  if (typeof v === 'string') return 'str';
  if (v instanceof PyFloat) return 'float';
  if (v instanceof PyDate) return 'datetime.date';
  if (v instanceof PyDateTime) return 'datetime.datetime';
  if (v instanceof PyBytes) return 'bytes';
  if (v instanceof PySet) return 'set';
  if (v instanceof PyTuple) return 'tuple';
  return Array.isArray(v) ? 'list' : 'dict';
}

export function truthy(v: Value | undefined): boolean {
  if (v === null || v === undefined || v === false || v === 0 || v === 0n || v === '') return false;
  if (v instanceof PyFloat) return v.value !== 0;
  if (Array.isArray(v)) return v.length > 0;
  if (v instanceof Map) return v.size > 0;
  if (v instanceof PyBytes) return v.bytes.length > 0;
  if (v instanceof PySet || v instanceof PyTuple) return v.items.length > 0;
  return true;
}

/** An integer as a number when it is exact, else as a bigint. Never `-0`. */
export function normInt(v: bigint): number | bigint {
  return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v;
}

export function toNumber(v: number | bigint | boolean | PyFloat): number {
  return v instanceof PyFloat ? v.value : Number(v);
}

/** `int(v)`. */
export function toInt(v: Value): number | bigint {
  if (typeof v === 'number' || typeof v === 'bigint') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof PyFloat) {
    if (Number.isNaN(v.value)) throw new PyError('ValueError', 'cannot convert float NaN to integer');
    if (!Number.isFinite(v.value)) throw new PyError('OverflowError', 'cannot convert float infinity to integer');
    return normInt(BigInt(Math.trunc(v.value)));
  }
  if (typeof v === 'string') {
    const text = strip(v);
    if (/^[-+]?[0-9]+(?:_[0-9]+)*$/.test(text)) {
      const digits = text.replace(/[_+]/g, '');
      return normInt(digits.startsWith('-') ? -BigInt(digits.slice(1)) : BigInt(digits));
    }
    throw new PyError('ValueError', `invalid literal for int() with base 10: ${repr(v)}`);
  }
  throw new PyError(
    'TypeError',
    `int() argument must be a string, a bytes-like object or a real number, not '${typeName(v)}'`,
  );
}

/** `float(v)`. */
export function toFloat(v: Value): PyFloat {
  if (isNumber(v)) return new PyFloat(toNumber(v));
  if (typeof v === 'string') {
    const text = strip(v).toLowerCase();
    if (/^[-+]?(?:[0-9]+(?:_[0-9]+)*\.?(?:[0-9]+(?:_[0-9]+)*)?|\.[0-9]+(?:_[0-9]+)*)(?:e[-+]?[0-9]+)?$/.test(text)) {
      return new PyFloat(Number(text.replace(/_/g, '')));
    }
    const special = /^([-+]?)(inf|infinity|nan)$/.exec(text);
    if (special) return new PyFloat(special[2] === 'nan' ? NaN : special[1] === '-' ? -Infinity : Infinity);
    throw new PyError('ValueError', `could not convert string to float: ${repr(v)}`);
  }
  throw new PyError('TypeError', `float() argument must be a string or a real number, not '${typeName(v)}'`);
}

// ------------------------------------------------------------------------- //
// Equality and mappings
// ------------------------------------------------------------------------- //
/** `a == b`: `1 == 1.0 == True`, key order ignored. */
export function equal(a: Value | undefined, b: Value | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a === null || b === null) return false;
  if (isNumber(a) && isNumber(b)) {
    if (a instanceof PyFloat || b instanceof PyFloat) return numericCompare(a, b) === 0;
    return BigInt(a) === BigInt(b);
  }
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => equal(v, b[i]));
  if (a instanceof Map && b instanceof Map) {
    if (a.size !== b.size) return false;
    for (const [k, v] of a) {
      const key = findKey(b, k);
      if (key === undefined || !equal(v, b.get(key))) return false;
    }
    return true;
  }
  if (a instanceof PyDate && b instanceof PyDate) return a.iso() === b.iso();
  if (a instanceof PyDateTime && b instanceof PyDateTime) return a.instant() === b.instant();
  if (a instanceof PyBytes && b instanceof PyBytes) return Buffer.compare(a.bytes, b.bytes) === 0;
  if (a instanceof PyTuple && b instanceof PyTuple) return equal(a.items, b.items);
  if (a instanceof PySet && b instanceof PySet) {
    return a.items.length === b.items.length && a.items.every((x) => b.items.some((y) => equal(x, y)));
  }
  return false;
}

/** -1, 0, 1, or NaN when one side is NaN. Exact for integers of any size. */
export function numericCompare(a: number | bigint | boolean | PyFloat, b: number | bigint | boolean | PyFloat): number {
  const x = a instanceof PyFloat ? a.value : typeof a === 'boolean' ? Number(a) : a;
  const y = b instanceof PyFloat ? b.value : typeof b === 'boolean' ? Number(b) : b;
  return x < y ? -1 : x > y ? 1 : x == y ? 0 : NaN;
}

/** `a > b` between numbers, or the TypeError Python raises. */
export function greater(a: Value, b: number): boolean {
  if (!isNumber(a)) {
    throw new PyError('TypeError', `'>' not supported between instances of '${typeName(a)}' and 'int'`);
  }
  return numericCompare(a, b) > 0;
}

/** Identity of a value used as a key: equal values share one string. */
export function hashKey(v: Value): string {
  if (typeof v === 'string') return `s:${v}`;
  if (v === null) return 'none';
  if (isNumber(v)) {
    if (v instanceof PyFloat) {
      return Number.isInteger(v.value) ? `n:${BigInt(v.value)}` : `n:${v.value}`;
    }
    return `n:${BigInt(v)}`;
  }
  if (v instanceof PyDate) return `d:${v.iso()}`;
  if (v instanceof PyDateTime) return `t:${v.instant()}`;
  if (v instanceof PyBytes) return `b:${Buffer.from(v.bytes).toString('hex')}`;
  if (v instanceof PyTuple) return `(${v.items.map((i) => JSON.stringify(hashKey(i))).join()})`;
  throw new PyError('TypeError', `unhashable type: '${typeName(v)}'`);
}

/** The key of `d` equal to `key` (`1`, `1.0` and `true` are one key), or undefined. */
export function findKey(d: Dict, key: Value): Value | undefined {
  if (d.has(key)) return key;
  if (typeof key === 'string') return undefined;
  const wanted = hashKey(key);
  for (const k of d.keys()) if (typeof k !== 'string' && hashKey(k) === wanted) return k;
  return undefined;
}

/** `d[key] = value`: an equal key keeps its first spelling and position. */
export function setItem(d: Dict, key: Value, value: Value): void {
  d.set(findKey(d, key) ?? key, value);
}

/** `v.get(key, fallback)`, with Python's error when `v` is not a mapping. */
export function get(v: Value | undefined, key: Value, fallback: Value = null): Value {
  if (!(v instanceof Map)) throw attributeError(v, 'get');
  const k = findKey(v, key);
  return k === undefined ? fallback : (v.get(k) ?? null);
}

/** `v[key]`, with a KeyError when it is absent. */
export function item(v: Value | undefined, key: Value): Value {
  if (!(v instanceof Map)) {
    throw new PyError('TypeError', `'${typeName(v ?? null)}' object is not subscriptable`);
  }
  const k = findKey(v, key);
  if (k === undefined) throw keyError(key);
  return v.get(k) ?? null;
}

export function has(v: Value | undefined, key: Value): boolean {
  return v instanceof Map && findKey(v, key) !== undefined;
}

export function attributeError(v: Value | undefined, attribute: string): PyError {
  return new PyError('AttributeError', `'${typeName(v ?? null)}' object has no attribute '${attribute}'`);
}

/** `v.items()` of `v or {}`. */
export function entries(v: Value | undefined): [Value, Value][] {
  if (!truthy(v)) return [];
  if (!(v instanceof Map)) throw attributeError(v, 'items');
  return [...v.entries()];
}

/** The elements iterated by `for x in v or []`. */
export function elements(v: Value | undefined): Value[] {
  if (!truthy(v) || v === undefined) return [];
  if (Array.isArray(v)) return v;
  if (v instanceof Map) return [...v.keys()];
  if (typeof v === 'string') return Array.from(v);
  if (v instanceof PySet || v instanceof PyTuple) return v.items;
  throw new PyError('TypeError', `'${typeName(v)}' object is not iterable`);
}

/** `v.lower()` of a value expected to be a string. */
export function lower(v: Value | undefined): string {
  if (typeof v !== 'string') throw attributeError(v, 'lower');
  return v.toLowerCase();
}

export const dict = (pairs: [Value, Value][] | Record<string, Value> = []): Dict =>
  new Map(Array.isArray(pairs) ? pairs : Object.entries(pairs));

export function deepCopy<T extends Value>(v: T): T {
  if (Array.isArray(v)) return v.map((x) => deepCopy(x)) as T;
  const value: Value = v;
  if (isDict(value)) {
    const copy: Dict = new Map();
    for (const [k, x] of value) copy.set(k, deepCopy(x));
    return copy as T;
  }
  return v;
}

// ------------------------------------------------------------------------- //
// Text
// ------------------------------------------------------------------------- //
/** Order by code point, as Python sorts strings. UTF-16 order differs above U+FFFF. */
export function compareText(a: string, b: string): number {
  if (a === b) return 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    let x = a.charCodeAt(i);
    let y = b.charCodeAt(i);
    if (x !== y) {
      // Surrogates sort after the rest of the basic plane.
      if (x >= 0xd800 && y >= 0xd800) {
        x = x >= 0xe000 ? x - 0x800 : x + 0x2000;
        y = y >= 0xe000 ? y - 0x800 : y + 0x2000;
      }
      return x < y ? -1 : 1;
    }
  }
  return a.length < b.length ? -1 : 1;
}

export const sortText = (values: Iterable<string>): string[] => [...values].sort(compareText);

export function sortBy<T>(values: Iterable<T>, key: (v: T) => string): T[] {
  return [...values].sort((a, b) => compareText(key(a), key(b)));
}

/** Sort of keys that are all integers (LCIDs) or all strings. */
export function sortValues(values: Iterable<Value>): Value[] {
  return [...values].sort((a, b) => {
    if (typeof a === 'string' && typeof b === 'string') return compareText(a, b);
    if (isNumber(a) && isNumber(b)) return numericCompare(a, b);
    throw new PyError('TypeError', `'<' not supported between instances of '${typeName(b)}' and '${typeName(a)}'`);
  });
}

const SPACE = '\\t-\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const STRIP = new RegExp(`^[${SPACE}]+|[${SPACE}]+$`, 'g');
const SPLIT = new RegExp(`[${SPACE}]+`);
/** One character `str.isspace()` accepts. */
export const isSpace = (ch: string): boolean => new RegExp(`^[${SPACE}]$`).test(ch);
export const strip = (s: string): string => s.replace(STRIP, '');
/** `s.split()`. */
export const splitWords = (s: string): string[] => strip(s).split(SPLIT).filter(Boolean);
/** `s.splitlines()`. */
export function splitLines(s: string): string[] {
  // eslint-disable-next-line no-control-regex
  const lines = s.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}
/** Length in code points. */
export const length = (s: string): number => {
  let n = 0;
  for (const _ of s) n++;
  return n;
};

function floatRepr(v: number): string {
  if (Number.isNaN(v)) return 'nan';
  if (!Number.isFinite(v)) return v < 0 ? '-inf' : 'inf';
  if (v === 0) return Object.is(v, -0) ? '-0.0' : '0.0';
  const [mantissa = '', exponent = '0'] = v.toExponential().split('e');
  const e = Number(exponent);
  if (e < -4 || e >= 16) return `${mantissa}e${e < 0 ? '-' : '+'}${pad(Math.abs(e), 2)}`;
  const plain = e >= 0 ? BigIntPlain(mantissa, e) : v.toFixed(Math.max(0, mantissa.replace(/[-.]/g, '').length - 1 - e));
  return plain.includes('.') ? plain : `${plain}.0`;
}

function BigIntPlain(mantissa: string, e: number): string {
  const sign = mantissa.startsWith('-') ? '-' : '';
  const digits = mantissa.replace(/[-.]/g, '').padEnd(e + 1, '0');
  const fraction = digits.slice(e + 1);
  return sign + digits.slice(0, e + 1) + (fraction ? `.${fraction}` : '');
}

function strRepr(s: string): string {
  const quote = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === quote || ch === '\\') out += `\\${ch}`;
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (ch === ' ' || !/[\p{C}\p{Z}]/u.test(ch)) out += ch;
    else if (code < 0x100) out += `\\x${code.toString(16).padStart(2, '0')}`;
    else if (code < 0x10000) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += `\\U${code.toString(16).padStart(8, '0')}`;
  }
  return out + quote;
}

function bytesRepr(bytes: Uint8Array): string {
  const text = Buffer.from(bytes).toString('latin1');
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
  let out = `b${quote}`;
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (ch === quote || ch === '\\') out += `\\${ch}`;
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (code >= 0x20 && code < 0x7f) out += ch;
    else out += `\\x${code.toString(16).padStart(2, '0')}`;
  }
  return out + quote;
}

function offsetRepr(minutes: number): string {
  if (minutes === 0) return 'datetime.timezone.utc';
  const days = Math.floor(minutes / 1440);
  const seconds = (minutes - days * 1440) * 60;
  const parts = [days ? `days=${days}` : '', seconds ? `seconds=${seconds}` : ''].filter(Boolean);
  return `datetime.timezone(datetime.timedelta(${parts.join(', ')}))`;
}

/** `repr(v)`. */
export function repr(v: Value): string {
  if (v === null) return 'None';
  if (typeof v === 'boolean') return v ? 'True' : 'False';
  if (typeof v === 'number' || typeof v === 'bigint') return String(v);
  if (typeof v === 'string') return strRepr(v);
  if (v instanceof PyFloat) return floatRepr(v.value);
  if (v instanceof PyDate) return `datetime.date(${v.year}, ${v.month}, ${v.day})`;
  if (v instanceof PyDateTime) {
    const { date: d } = v;
    let parts = [d.year, d.month, d.day, v.hour, v.minute, v.second, v.micro];
    if (!v.micro) parts = parts.slice(0, v.second ? 6 : 5);
    return `datetime.datetime(${parts.join(', ')}${v.offset === null ? '' : `, tzinfo=${offsetRepr(v.offset)}`})`;
  }
  if (v instanceof PyBytes) return bytesRepr(v.bytes);
  if (v instanceof PySet) return v.items.length ? `{${v.items.map(repr).join(', ')}}` : 'set()';
  if (v instanceof PyTuple) return `(${v.items.map(repr).join(', ')}${v.items.length === 1 ? ',' : ''})`;
  if (Array.isArray(v)) return `[${v.map(repr).join(', ')}]`;
  return `{${[...v].map(([k, x]) => `${repr(k)}: ${repr(x)}`).join(', ')}}`;
}

/** `str(v)`. */
export function str(v: Value | undefined): string {
  if (typeof v === 'string') return v;
  if (v instanceof PyDate) return v.iso();
  if (v instanceof PyDateTime) return v.iso(' ');
  return repr(v ?? null);
}
