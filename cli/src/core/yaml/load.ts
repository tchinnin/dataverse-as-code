/** YAML 1.1 text → values, as PyYAML's `safe_load` reads it (parser, composer, constructor). */
import {
  PyBytes, PyDate, PyDateTime, PyError, PyFloat, PySet, PyTuple, hashKey, normInt, repr, setItem, toFloat,
} from '../python.ts';
import type { Dict, Value } from '../python.ts';
import { TAG, markedError, resolvePlain } from './nodes.ts';
import type { MappingNode, Mark, ScalarNode, SequenceNode, YamlNode } from './nodes.ts';
import { Scanner } from './scanner.ts';
import type { Token } from './scanner.ts';

/**
 * Parser and composer in one: recursive descent over the grammar PyYAML walks with a state
 * machine. The order in which tokens are read, hence which error comes first, is the same.
 */
/** No model comes near these: a file past them is a mistake or an attack (aliases of aliases). */
const MAX_DEPTH = 200;
const MAX_VALUES = 1_000_000;

/** How many values a node gives once its aliases are followed. */
function expandedSize(node: YamlNode, known = new Map<YamlNode, number>()): number {
  const size = known.get(node);
  if (size !== undefined) return size;
  known.set(node, 1); // a node inside itself: counted once
  let total = 1;
  if (node.kind === 'sequence') for (const child of node.value) total += expandedSize(child, known);
  if (node.kind === 'mapping') for (const [key, value] of node.value) total += expandedSize(key, known) + expandedSize(value, known);
  known.set(node, total);
  return total;
}

class Composer {
  private readonly scanner: Scanner;
  private anchors = new Map<string, YamlNode>();
  private handles = new Map<string, string>();
  private depth = 0;

  constructor(text: string, name: string | null) {
    this.scanner = new Scanner(text, name);
  }

  /** Unquoted values that YAML 1.1 reads as something else than they look. */
  readonly notes: string[] = [];

  private note(value: string, mark: Mark): void {
    const tag = resolvePlain(value).slice(TAG.length);
    let read = '';
    if (tag === 'bool' && !/^(?:true|false)$/i.test(value)) read = /^(?:y|yes|on)$/i.test(value) ? 'true' : 'false';
    else if (tag === 'int' && /^[-+]?0[0-7_]+$/.test(value) && !/^[-+]?0+$/.test(value)) read = 'an octal number';
    else if ((tag === 'int' || tag === 'float') && value.includes(':')) read = 'a base-60 number';
    if (read) this.notes.push(`line ${mark.line + 1}: ${value} is read as ${read}, not as text — quote it if text is meant`);
  }

  /** The node of the only document, or null for an empty stream. */
  single(): YamlNode | null {
    const s = this.scanner;
    s.getToken(); // stream start
    let explicit = false;
    if (s.check('<directive>', '<document start>', '<stream end>')) {
      if (!this.documentStart()) return null;
      explicit = true;
    } else this.handles = new Map([['!', '!'], ['!!', TAG]]);
    const node =
      explicit && s.check('<directive>', '<document start>', '<document end>', '<stream end>')
        ? this.empty(s.peekToken().start)
        : this.node(true, false);
    if (s.check('<document end>')) s.getToken();
    // The next document start is parsed before "found another document" is reported.
    if (this.documentStart()) {
      throw markedError('expected a single document in the stream', node.start, 'but found another document', this.documentMark);
    }
    return node;
  }

  private documentMark: Mark | null = null;

  /** Reads `---` and its directives; false at the end of the stream. */
  private documentStart(): boolean {
    const s = this.scanner;
    while (s.check('<document end>')) s.getToken();
    if (s.check('<stream end>')) return false;
    this.documentMark = s.peekToken().start;
    this.directives();
    if (!s.check('<document start>')) {
      const token = s.peekToken();
      throw markedError(null, null, `expected '<document start>', but found ${repr(token.id)}`, token.start);
    }
    s.getToken();
    return true;
  }

  private directives(): void {
    const s = this.scanner;
    let version = false;
    this.handles = new Map();
    while (s.check('<directive>')) {
      const token = s.getToken();
      if (token.value === 'YAML') {
        if (version) throw markedError(null, null, 'found duplicate YAML directive', token.start);
        if (token.directive?.[0] !== 1) {
          throw markedError(null, null, 'found incompatible YAML document (version 1.* is required)', token.start);
        }
        version = true;
      } else if (token.value === 'TAG' && token.directive) {
        const [handle, prefix] = token.directive as [string, string];
        if (this.handles.has(handle)) {
          throw markedError(null, null, `duplicate tag handle ${repr(handle)}`, token.start);
        }
        this.handles.set(handle, prefix);
      }
    }
    if (!this.handles.has('!')) this.handles.set('!', '!');
    if (!this.handles.has('!!')) this.handles.set('!!', TAG);
  }

  private empty(mark: Mark): ScalarNode {
    return { kind: 'scalar', tag: `${TAG}null`, value: '', style: null, start: mark };
  }

  private node(block: boolean, indentless: boolean): YamlNode {
    if (++this.depth > MAX_DEPTH) {
      throw markedError(null, null, `nested deeper than ${MAX_DEPTH} levels`, this.scanner.peekToken().start);
    }
    try {
      return this.nodeAt(block, indentless);
    } finally {
      this.depth--;
    }
  }

  private nodeAt(block: boolean, indentless: boolean): YamlNode {
    const s = this.scanner;
    if (s.check('<alias>')) {
      const token = s.getToken();
      const target = this.anchors.get(token.value);
      if (!target) throw markedError(null, null, `found undefined alias ${repr(token.value)}`, token.start);
      return target;
    }
    let anchor: string | null = null;
    let tagToken: Token | null = null;
    let start: Mark | null = null;
    for (let i = 0; i < 2; i++) {
      if (anchor === null && s.check('<anchor>')) {
        const token = s.getToken();
        start ??= token.start;
        anchor = token.value;
      } else if (tagToken === null && s.check('<tag>')) {
        tagToken = s.getToken();
        start ??= tagToken.start;
      } else break;
    }
    let tag: string | null = null;
    if (tagToken?.tag) {
      const [handle, suffix] = tagToken.tag;
      if (handle === null) tag = suffix;
      else {
        const prefix = this.handles.get(handle);
        if (prefix === undefined) {
          throw markedError('while parsing a node', start, `found undefined tag handle ${repr(handle)}`, tagToken.start);
        }
        tag = prefix + suffix;
      }
    }
    start ??= s.peekToken().start;
    const mark = start;
    const known = tag === null || tag === '!' ? null : tag;
    const register = <T extends YamlNode>(node: T): T => {
      if (anchor !== null) {
        const first = this.anchors.get(anchor);
        if (first) {
          throw markedError(`found duplicate anchor ${repr(anchor)}; first occurrence`, first.start, 'second occurrence', mark);
        }
        this.anchors.set(anchor, node);
      }
      return node;
    };
    const sequence = (flow: boolean): SequenceNode =>
      register({ kind: 'sequence', tag: known ?? `${TAG}seq`, value: [], flow, start: mark });
    const mapping = (flow: boolean): MappingNode =>
      register({ kind: 'mapping', tag: known ?? `${TAG}map`, value: [], flow, start: mark });

    if (indentless && s.check('-')) return this.indentlessSequence(sequence(false));
    if (s.check('<scalar>')) {
      const token = s.getToken();
      const plain = (token.plain && tag === null) || tag === '!';
      if (plain && tag === null) this.note(token.value, mark);
      return register({
        kind: 'scalar',
        tag: known ?? (plain ? resolvePlain(token.value) : `${TAG}str`),
        value: token.value,
        style: token.style ?? null,
        start: mark,
      });
    }
    if (s.check('[')) return this.flowSequence(sequence(true));
    if (s.check('{')) return this.flowMapping(mapping(true));
    if (block && s.check('<block sequence start>')) return this.blockSequence(sequence(false));
    if (block && s.check('<block mapping start>')) return this.blockMapping(mapping(false));
    if (anchor !== null || tag !== null) {
      return register({ kind: 'scalar', tag: known ?? `${TAG}null`, value: '', style: null, start: mark });
    }
    const token = s.peekToken();
    throw markedError(
      `while parsing a ${block ? 'block' : 'flow'} node`,
      mark,
      `expected the node content, but found ${repr(token.id)}`,
      token.start,
    );
  }

  private blockSequence(node: SequenceNode): SequenceNode {
    const s = this.scanner;
    const open = s.getToken();
    while (s.check('-')) {
      const token = s.getToken();
      node.value.push(s.check('-', '<block end>') ? this.empty(token.end) : this.node(true, false));
    }
    this.blockEnd('while parsing a block collection', open.start);
    return node;
  }

  private indentlessSequence(node: SequenceNode): SequenceNode {
    const s = this.scanner;
    while (s.check('-')) {
      const token = s.getToken();
      node.value.push(s.check('-', '?', ':', '<block end>') ? this.empty(token.end) : this.node(true, false));
    }
    return node;
  }

  private blockEnd(context: string, start: Mark): void {
    const token = this.scanner.peekToken();
    if (token.id !== '<block end>') {
      throw markedError(context, start, `expected <block end>, but found ${repr(token.id)}`, token.start);
    }
    this.scanner.getToken();
  }

  private blockMapping(node: MappingNode): MappingNode {
    const s = this.scanner;
    const open = s.getToken();
    // A `:` without a key is refused by blockEnd, as in PyYAML.
    while (s.check('?')) {
      const token = s.getToken();
      const key = s.check('?', ':', '<block end>') ? this.empty(token.end) : this.node(true, true);
      let value: YamlNode;
      if (s.check(':')) {
        const colon = s.getToken();
        value = s.check('?', ':', '<block end>') ? this.empty(colon.end) : this.node(true, true);
      } else value = this.empty(s.peekToken().start);
      node.value.push([key, value]);
    }
    this.blockEnd('while parsing a block mapping', open.start);
    return node;
  }

  private flowSequence(node: SequenceNode): SequenceNode {
    const s = this.scanner;
    const open = s.getToken();
    for (let first = true; !s.check(']'); first = false) {
      if (!first) {
        this.flowSeparator('sequence', ']', open.start);
        if (s.check(']')) break;
      }
      if (s.check('?')) {
        // `[a: b]` holds one mapping per entry.
        const token = s.getToken();
        const key = s.check(':', ',', ']') ? this.empty(token.end) : this.node(false, false);
        const pair: MappingNode = { kind: 'mapping', tag: `${TAG}map`, value: [], flow: true, start: token.start };
        pair.value.push([key, this.flowValue(']')]);
        node.value.push(pair);
      } else node.value.push(this.node(false, false));
    }
    s.getToken();
    return node;
  }

  private flowMapping(node: MappingNode): MappingNode {
    const s = this.scanner;
    const open = s.getToken();
    for (let first = true; !s.check('}'); first = false) {
      if (!first) {
        this.flowSeparator('mapping', '}', open.start);
        if (s.check('}')) break;
      }
      if (s.check('?')) {
        const token = s.getToken();
        const key = s.check(':', ',', '}') ? this.empty(token.end) : this.node(false, false);
        node.value.push([key, this.flowValue('}')]);
      } else {
        const key = this.node(false, false);
        node.value.push([key, this.empty(s.peekToken().start)]);
      }
    }
    s.getToken();
    return node;
  }

  private flowSeparator(what: string, close: string, start: Mark): void {
    const token = this.scanner.peekToken();
    if (token.id !== ',') {
      throw markedError(
        `while parsing a flow ${what}`, start, `expected ',' or '${close}', but got ${repr(token.id)}`, token.start,
      );
    }
    this.scanner.getToken();
  }

  private flowValue(close: ']' | '}'): YamlNode {
    const s = this.scanner;
    if (!s.check(':')) return this.empty(s.peekToken().start);
    const token = s.getToken();
    return s.check(',', close) ? this.empty(token.end) : this.node(false, false);
  }
}

// ------------------------------------------------------------------------- //
// Values
// ------------------------------------------------------------------------- //
const BOOLS: Record<string, boolean> = { yes: true, no: false, true: true, false: false, on: true, off: false };

function parseDigits(digits: string, radix: 2 | 8 | 10 | 16): bigint {
  const valid = { 2: /^[01]+$/, 8: /^[0-7]+$/, 10: /^[0-9]+$/, 16: /^[0-9a-fA-F]+$/ }[radix].test(digits);
  if (!valid) throw new PyError('ValueError', `invalid literal for int() with base ${radix}: ${repr(digits)}`);
  return BigInt(({ 2: '0b', 8: '0o', 10: '', 16: '0x' } as const)[radix] + digits);
}

function sign(value: string): [string, boolean] {
  if (!value) throw new PyError('IndexError', 'string index out of range');
  return [/^[-+]/.test(value) ? value.slice(1) : value, value.startsWith('-')];
}

export function yamlInt(source: string): number | bigint {
  const [value, negative] = sign(source.replace(/_/g, ''));
  let out: bigint;
  if (value === '0') return 0;
  if (value.startsWith('0b')) out = parseDigits(value.slice(2), 2);
  else if (value.startsWith('0x')) out = parseDigits(value.slice(2), 16);
  else if (value.startsWith('0')) out = parseDigits(value, 8);
  else if (value.includes(':')) out = value.split(':').reduce((sum, part) => sum * 60n + parseDigits(part, 10), 0n);
  else out = parseDigits(value, 10);
  return normInt(negative ? -out : out);
}

function yamlFloat(source: string): PyFloat {
  const [value, negative] = sign(source.replace(/_/g, '').toLowerCase());
  if (value === '.nan') return new PyFloat(NaN);
  let out: number;
  if (value === '.inf') out = Infinity;
  else if (value.includes(':')) {
    out = 0;
    let base = 1;
    for (const part of value.split(':').reverse()) {
      out += toFloat(part).value * base;
      base *= 60;
    }
  } else out = toFloat(value).value;
  return new PyFloat(negative ? -out : out);
}

const TIMESTAMP =
  /^([0-9]{4})-([0-9][0-9]?)-([0-9][0-9]?)(?:(?:[Tt]|[ \t]+)([0-9][0-9]?):([0-9][0-9]):([0-9][0-9])(?:\.([0-9]*))?(?:[ \t]*(Z|([-+])([0-9][0-9]?)(?::([0-9][0-9]))?))?)?\n?$/;

function yamlTimestamp(value: string): PyDate | PyDateTime {
  const m = TIMESTAMP.exec(value);
  if (!m) throw new PyError('AttributeError', "'NoneType' object has no attribute 'groupdict'");
  const date = (): PyDate => new PyDate(Number(m[1]), Number(m[2]), Number(m[3]));
  if (!m[4]) return date();
  const micro = m[7] ? Number(m[7].slice(0, 6).padEnd(6, '0')) : 0;
  let offset: number | null = null;
  if (m[9]) offset = (Number(m[10]) * 60 + Number(m[11] ?? 0)) * (m[9] === '-' ? -1 : 1) || 0;
  else if (m[8]) offset = 0;
  return new PyDateTime(date(), Number(m[4]), Number(m[5]), Number(m[6]), micro, offset);
}

class Constructor {
  private readonly built = new Map<YamlNode, Value>();
  private readonly active = new Set<YamlNode>();
  private pending: (() => void)[] = [];

  document(node: YamlNode): Value {
    const out = this.build(node);
    // Collections are filled after the document is walked, level by level, as PyYAML does:
    // an anchor can then refer to the collection that holds it.
    while (this.pending.length) {
      const todo = this.pending;
      this.pending = [];
      for (const fill of todo) fill();
    }
    return out;
  }

  private build(node: YamlNode): Value {
    const known = this.built.get(node);
    if (known !== undefined) return known;
    if (this.active.has(node)) throw markedError(null, null, 'found unconstructable recursive node', node.start);
    this.active.add(node);
    const value = this.construct(node);
    this.built.set(node, value);
    this.active.delete(node);
    return value;
  }

  private construct(node: YamlNode): Value {
    switch (node.tag) {
      case `${TAG}null`:
        this.scalar(node);
        return null;
      case `${TAG}bool`: {
        const value = this.scalar(node).toLowerCase();
        const out = Object.hasOwn(BOOLS, value) ? BOOLS[value] : undefined;
        if (out === undefined) throw new PyError('KeyError', repr(value));
        return out;
      }
      case `${TAG}int`:
        return yamlInt(this.scalar(node));
      case `${TAG}float`:
        return yamlFloat(this.scalar(node));
      case `${TAG}binary`:
        return new PyBytes(Buffer.from(this.scalar(node), 'base64'));
      case `${TAG}timestamp`:
        return yamlTimestamp(this.scalar(node));
      case `${TAG}str`:
        return this.scalar(node);
      case `${TAG}seq`: {
        const out: Value[] = [];
        this.pending.push(() => {
          if (node.kind !== 'sequence') throw this.wrongKind('sequence', node);
          for (const child of node.value) out.push(this.build(child));
        });
        return out;
      }
      case `${TAG}map`: {
        const out: Dict = new Map();
        this.pending.push(() => { this.fill(node, out); });
        return out;
      }
      case `${TAG}set`: {
        const items: Value[] = [];
        this.pending.push(() => {
          const keys: Dict = new Map();
          this.fill(node, keys);
          items.push(...keys.keys());
        });
        return new PySet(items);
      }
      case `${TAG}omap`:
        return this.pairs(node, 'while constructing an ordered map');
      case `${TAG}pairs`:
        return this.pairs(node, 'while constructing pairs');
      default:
        throw markedError(
          null, null, `could not determine a constructor for the tag ${repr(node.tag)}`, node.start,
        );
    }
  }

  private wrongKind(expected: string, node: YamlNode): Error {
    return markedError(null, null, `expected a ${expected} node, but found ${node.kind}`, node.start);
  }

  private scalar(node: YamlNode): string {
    if (node.kind === 'mapping') {
      const value = node.value.find(([key]) => key.tag === `${TAG}value`);
      if (value) return this.scalar(value[1]);
    }
    if (node.kind !== 'scalar') throw this.wrongKind('scalar', node);
    return node.value;
  }

  private pairs(node: YamlNode, context: string): Value[] {
    const out: Value[] = [];
    this.pending.push(() => {
      if (node.kind !== 'sequence') {
        throw markedError(context, node.start, `expected a sequence, but found ${node.kind}`, node.start);
      }
      for (const sub of node.value) {
        if (sub.kind !== 'mapping') {
          throw markedError(context, node.start, `expected a mapping of length 1, but found ${sub.kind}`, sub.start);
        }
        const [pair] = sub.value;
        if (sub.value.length !== 1 || !pair) {
          const problem = `expected a single mapping item, but found ${sub.value.length} items`;
          throw markedError(context, node.start, problem, sub.start);
        }
        out.push(new PyTuple([this.build(pair[0]), this.build(pair[1])]));
      }
    });
    return out;
  }

  private fill(node: YamlNode, out: Dict): void {
    if (node.kind !== 'mapping') throw this.wrongKind('mapping', node);
    // PyYAML keeps the last of two equal keys without a word; in a model that hides a mistake.
    const seen = new Set<string>();
    for (const [keyNode] of node.value) {
      if (keyNode.kind !== 'scalar' || keyNode.tag === `${TAG}merge`) continue;
      const key = `${keyNode.tag} ${keyNode.value}`;
      if (seen.has(key)) throw markedError('while constructing a mapping', node.start, `found duplicate key ${repr(keyNode.value)}`, keyNode.start);
      seen.add(key);
    }
    this.flatten(node);
    for (const [keyNode, valueNode] of node.value) {
      const key = this.build(keyNode);
      if (Array.isArray(key) || key instanceof Map || key instanceof PySet) {
        throw markedError('while constructing a mapping', node.start, 'found unhashable key', keyNode.start);
      }
      hashKey(key);
      setItem(out, key, this.build(valueNode));
    }
  }

  /** `<<` merge keys: the merged entries come first, the mapping's own entries win. */
  private flatten(node: MappingNode): void {
    const merge: [YamlNode, YamlNode][] = [];
    const own: [YamlNode, YamlNode][] = [];
    const context = 'while constructing a mapping';
    const entries = node.value;
    for (const entry of entries) {
      const [key, value] = entry;
      if (key.tag !== `${TAG}merge`) {
        if (key.tag === `${TAG}value`) key.tag = `${TAG}str`;
        own.push(entry);
        continue;
      }
      if (value.kind === 'mapping') {
        this.flatten(value);
        merge.push(...value.value);
      } else if (value.kind === 'sequence') {
        const parts: [YamlNode, YamlNode][][] = [];
        for (const sub of value.value) {
          if (sub.kind !== 'mapping') {
            throw markedError(context, node.start, `expected a mapping for merging, but found ${sub.kind}`, sub.start);
          }
          this.flatten(sub);
          parts.push(sub.value);
        }
        for (const part of parts.reverse()) merge.push(...part);
      } else {
        const problem = `expected a mapping or list of mappings for merging, but found ${value.kind}`;
        throw markedError(context, node.start, problem, value.start);
      }
    }
    node.value = [...merge, ...own];
  }
}

/** What `validate` warns about, by file read: the reading itself never changes. */
export const yamlNotes = new Map<string, string[]>();

/** `yaml.safe_load(text)`. `name` is the file shown in errors, null for a text. */
export function loadYaml(text: string, name: string | null = null): Value {
  const composer = new Composer(text, name);
  const node = composer.single();
  if (name !== null) yamlNotes.set(name, composer.notes);
  if (node === null) return null;
  if (expandedSize(node) > MAX_VALUES) {
    throw markedError(null, null, `the aliases of this document expand to more than ${MAX_VALUES} values`, node.start);
  }
  return new Constructor().document(node);
}
