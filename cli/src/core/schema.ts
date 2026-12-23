/**
 * JSON Schema draft 7, for the keywords the dvac schemas use.
 *
 * The messages and their order are those of the Python `jsonschema` package (4.26): they are
 * what users and agents read in `validate`. An unsupported keyword in a schema is an error, so a
 * schema can't silently check less than it says.
 */
import {
  PyFloat, compareText, findKey, get, isDict, isNumber, length, numericCompare, repr, sortBy, str, typeName,
} from './python.ts';
import type { Dict, Value } from './python.ts';

export interface SchemaError {
  message: string;
  path: (string | number)[];
  /** The rule that isn't met, and the value that doesn't meet it. */
  keyword: string;
  value: Value;
}

const ANNOTATIONS = new Set(['$schema', '$id', 'title', 'description', 'default', 'definitions', 'then', 'else']);

function isType(v: Value, type: string): boolean {
  switch (type) {
    case 'object':
      return isDict(v);
    case 'array':
      return Array.isArray(v);
    case 'string':
      return typeof v === 'string';
    case 'boolean':
      return typeof v === 'boolean';
    case 'null':
      return v === null;
    case 'number':
      return typeof v !== 'boolean' && isNumber(v);
    case 'integer':
      return typeof v === 'number' || typeof v === 'bigint' || (v instanceof PyFloat && Number.isInteger(v.value));
    default:
      throw new Error(`unknown JSON Schema type '${type}'`);
  }
}

/** Equality of JSON values: unlike Python's `==`, `true` is not `1`. */
function same(a: Value, b: Value): boolean {
  if (a === b) return true;
  if (typeof a === 'boolean' || typeof b === 'boolean' || a === null || b === null) return false;
  if (isNumber(a) && isNumber(b)) return numericCompare(a, b) === 0;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => same(v, b[i] ?? null));
  if (isDict(a) && isDict(b)) {
    return a.size === b.size && [...a].every(([k, v]) => {
      const key = findKey(b, k);
      return key !== undefined && same(v, b.get(key) ?? null);
    });
  }
  return typeName(a) === typeName(b) && repr(a) === repr(b);
}

const patterns = new Map<string, RegExp>();
/** `re.search`: `$` also matches before a final line break. */
function search(pattern: string, text: string): boolean {
  let regexp = patterns.get(pattern);
  if (!regexp) {
    regexp = new RegExp(pattern.replace(/(?<!\\)\$$/, '(?=\\n?$)'), 'u');
    patterns.set(pattern, regexp);
  }
  return regexp.test(text);
}

export class Schema {
  private readonly root: Dict;

  constructor(root: Dict) {
    this.root = root;
  }

  /** Every error, sorted by the path of the value (stable: keyword order within a value). */
  errors(instance: Value): SchemaError[] {
    return [...this.check(instance, this.root, [])].sort((a, b) => comparePaths(a.path, b.path));
  }

  private valid(instance: Value, schema: Value): boolean {
    return this.check(instance, schema, []).next().done === true;
  }

  private resolve(ref: string): Value {
    return ref.replace(/^#\/?/, '').split('/').filter(Boolean).reduce<Value>((v, part) => get(v, part), this.root);
  }

  private *check(v: Value, schema: Value, path: (string | number)[]): Generator<SchemaError> {
    if (schema === true) return;
    if (schema === false) {
      yield { message: `False schema does not allow ${repr(v)}`, path, keyword: '', value: v };
      return;
    }
    const ref = get(schema, '$ref');
    if (typeof ref === 'string') {
      yield* this.check(v, this.resolve(ref), path);
      return;
    }
    for (const [keyword, rule] of schema as Dict) {
      yield* this.keyword(str(keyword), rule, v, schema as Dict, path);
    }
  }

  private *keyword(
    keyword: string, rule: Value, v: Value, schema: Dict, path: (string | number)[],
  ): Generator<SchemaError> {
    const error = (message: string): SchemaError => ({ message, path, keyword, value: v });
    const list = Array.isArray(rule) ? rule : [];
    const size = typeof rule === 'number' ? rule : 0;
    switch (keyword) {
      case 'type': {
        const types = Array.isArray(rule) ? rule : [rule];
        if (!types.some((t) => isType(v, str(t)))) {
          yield error(`${repr(v)} is not of type ${types.map(repr).join(', ')}`);
        }
        return;
      }
      case 'enum':
        if (!list.some((x) => same(x, v))) yield error(`${repr(v)} is not one of ${repr(rule)}`);
        return;
      case 'const':
        if (!same(v, rule)) yield error(`${repr(rule)} was expected`);
        return;
      case 'required':
        if (!isDict(v)) return;
        for (const name of list) if (!v.has(name)) yield error(`${repr(name)} is a required property`);
        return;
      case 'properties':
        if (!isDict(v)) return;
        for (const [name, sub] of rule as Dict) {
          if (v.has(name)) yield* this.check(v.get(name) ?? null, sub, [...path, ...step(name)]);
        }
        return;
      case 'additionalProperties': {
        if (!isDict(v)) return;
        const known = schema.get('properties');
        const extras = sortBy([...v.keys()].filter((k) => !(isDict(known) && known.has(k))), str);
        if (rule === false) {
          if (extras.length) {
            const verb = extras.length === 1 ? 'was' : 'were';
            yield error(`Additional properties are not allowed (${extras.map(repr).join(', ')} ${verb} unexpected)`);
          }
        } else for (const name of extras) yield* this.check(v.get(name) ?? null, rule, [...path, ...step(name)]);
        return;
      }
      case 'propertyNames':
        if (isDict(v)) for (const name of v.keys()) yield* this.check(name, rule, path);
        return;
      case 'items':
        if (Array.isArray(v)) for (const [i, x] of v.entries()) yield* this.check(x, rule, [...path, i]);
        return;
      case 'pattern':
        if (typeof v === 'string' && !search(str(rule), v)) {
          yield error(`${repr(v)} does not match ${repr(rule)}`);
        }
        return;
      case 'minLength':
        if (typeof v === 'string' && length(v) < size) {
          yield error(`${repr(v)} ${size === 1 ? 'should be non-empty' : 'is too short'}`);
        }
        return;
      case 'maxLength':
        if (typeof v === 'string' && length(v) > size) {
          yield error(`${repr(v)} ${size === 0 ? 'is expected to be empty' : 'is too long'}`);
        }
        return;
      case 'minItems':
        if (Array.isArray(v) && v.length < size) {
          yield error(`${repr(v)} ${size === 1 ? 'should be non-empty' : 'is too short'}`);
        }
        return;
      case 'maxItems':
        if (Array.isArray(v) && v.length > size) {
          yield error(`${repr(v)} ${size === 0 ? 'is expected to be empty' : 'is too long'}`);
        }
        return;
      case 'minProperties':
        if (isDict(v) && v.size < size) {
          yield error(`${repr(v)} ${size === 1 ? 'should be non-empty' : 'does not have enough properties'}`);
        }
        return;
      case 'uniqueItems':
        if (rule === true && Array.isArray(v) && v.some((x, i) => v.slice(0, i).some((y) => same(x, y)))) {
          yield error(`${repr(v)} has non-unique elements`);
        }
        return;
      case 'minimum':
        if (isType(v, 'number') && isNumber(v) && numericCompare(v, size) < 0) {
          yield error(`${repr(v)} is less than the minimum of ${repr(rule)}`);
        }
        return;
      case 'maximum':
        if (isType(v, 'number') && isNumber(v) && numericCompare(v, size) > 0) {
          yield error(`${repr(v)} is greater than the maximum of ${repr(rule)}`);
        }
        return;
      case 'allOf':
        for (const sub of list) yield* this.check(v, sub, path);
        return;
      case 'anyOf':
        if (!list.some((sub) => this.valid(v, sub))) {
          yield error(`${repr(v)} is not valid under any of the given schemas`);
        }
        return;
      case 'oneOf': {
        const [first, ...more] = list.filter((sub) => this.valid(v, sub));
        if (first === undefined) yield error(`${repr(v)} is not valid under any of the given schemas`);
        else if (more.length) yield error(`${repr(v)} is valid under each of ${[...more, first].map(repr).join(', ')}`);
        return;
      }
      case 'not':
        if (this.valid(v, rule)) yield error(`${repr(v)} should not be valid under ${repr(rule)}`);
        return;
      case 'if': {
        const branch = schema.get(this.valid(v, rule) ? 'then' : 'else');
        if (branch !== undefined) yield* this.check(v, branch, path);
        return;
      }
      default:
        if (!ANNOTATIONS.has(keyword)) throw new Error(`unsupported JSON Schema keyword '${keyword}'`);
    }
  }
}

/** The path step of a property; as in the reference validator, none for a null name. */
const step = (name: Value): string[] => (name === null ? [] : [str(name)]);

function comparePaths(a: (string | number)[], b: (string | number)[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    return typeof x === 'number' && typeof y === 'number' ? x - y : compareText(String(x), String(y));
  }
  return a.length - b.length;
}
