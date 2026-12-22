/** Values → YAML text, byte for byte what PyYAML's SafeDumper writes (width 120, unicode kept). */
import { PyBytes, PyDate, PyDateTime, PyFloat, PySet, PyTuple, compareText, repr, str } from '../python.ts';
import type { Value } from '../python.ts';
import { TAG, resolvePlain } from './nodes.ts';
import type { YamlNode } from './nodes.ts';

const BREAK = '\n\x85\u2028\u2029';
const BLANK_OR_END = '\0 \t\r\n\x85\u2028\u2029';

export interface DumpYamlOptions {
  /** Indent the `-` of a sequence inside a mapping, and write lists of scalars inline. */
  handwritten?: boolean;
}

interface Analysis {
  empty: boolean;
  multiline: boolean;
  flowPlain: boolean;
  blockPlain: boolean;
  singleQuoted: boolean;
  block: boolean;
}

const isPlainAscii = (ch: string): boolean => ch >= ' ' && ch <= '~' && ch.length === 1;
const isPrintable = (ch: string): boolean => {
  const code = ch.codePointAt(0) ?? 0;
  return (
    (code === 0x85 || (code >= 0xa0 && code <= 0xd7ff) || (code >= 0xe000 && code <= 0xfffd) ||
      (code >= 0x10000 && code < 0x10ffff)) &&
    code !== 0xfeff
  );
};

function analyze(chars: string[]): Analysis {
  if (!chars.length) {
    return { empty: true, multiline: false, flowPlain: false, blockPlain: true, singleQuoted: true, block: false };
  }
  const text = chars.join('');
  const n = chars.length;
  const marker = text.startsWith('---') || text.startsWith('...');
  let blockIndicators = marker;
  let flowIndicators = marker;
  let lineBreaks = false;
  let special = false;
  let leading = false;
  let trailingSpace = false;
  let trailingBreak = false;
  let breakSpace = false;
  let spaceBreak = false;
  let precededByBlank = true;
  let previousSpace = false;
  let previousBreak = false;
  for (const [i, ch] of chars.entries()) {
    const next = chars[i + 1];
    const followedByBlank = next === undefined || BLANK_OR_END.includes(next);
    if (i === 0) {
      if ('#,[]{}&*!|>\'"%@`'.includes(ch)) flowIndicators = blockIndicators = true;
      if ('?:'.includes(ch)) {
        flowIndicators = true;
        if (followedByBlank) blockIndicators = true;
      }
      if (ch === '-' && followedByBlank) flowIndicators = blockIndicators = true;
    } else {
      if (',?[]{}'.includes(ch)) flowIndicators = true;
      if (ch === ':') {
        flowIndicators = true;
        if (followedByBlank) blockIndicators = true;
      }
      if (ch === '#' && precededByBlank) flowIndicators = blockIndicators = true;
    }
    if (BREAK.includes(ch)) lineBreaks = true;
    if (ch !== '\n' && !isPlainAscii(ch) && !isPrintable(ch)) special = true;
    if (ch === ' ') {
      if (i === 0) leading = true;
      if (i === n - 1) trailingSpace = true;
      if (previousBreak) breakSpace = true;
      previousSpace = true;
      previousBreak = false;
    } else if (BREAK.includes(ch)) {
      if (i === 0) leading = true;
      if (i === n - 1) trailingBreak = true;
      if (previousSpace) spaceBreak = true;
      previousSpace = false;
      previousBreak = true;
    } else previousSpace = previousBreak = false;
    precededByBlank = BLANK_OR_END.includes(ch);
  }
  const broken = spaceBreak || special;
  const plain = !(leading || trailingSpace || trailingBreak || breakSpace || broken || lineBreaks);
  return {
    empty: false,
    multiline: lineBreaks,
    flowPlain: plain && !flowIndicators,
    blockPlain: plain && !blockIndicators,
    singleQuoted: !(breakSpace || broken),
    block: !(trailingSpace || broken),
  };
}

const ESCAPES: Record<string, string> = {
  '\0': '0', '\x07': 'a', '\x08': 'b', '\t': 't', '\n': 'n', '\x0b': 'v', '\x0c': 'f', '\r': 'r', '\x1b': 'e',
  '"': '"', '\\': '\\', '\x85': 'N', '\xa0': '_', '\u2028': 'L', '\u2029': 'P',
};

class Emitter {
  private out = '';
  private column = 0;
  private whitespace = true;
  private indention = true;
  private openEnded = false;
  private indent = 0;
  private flowLevel = 0;
  private readonly width: number;
  private readonly options: DumpYamlOptions;
  private readonly anchors = new Map<YamlNode, string | null>();
  private readonly written = new Set<YamlNode>();
  private lastAnchor = 0;

  constructor(width: number, options: DumpYamlOptions) {
    this.width = width;
    this.options = options;
  }

  document(node: YamlNode): string {
    this.collectAnchors(node);
    this.indent = 0;
    this.node(node, { root: true });
    this.indent = 0;
    this.writeIndent();
    if (this.openEnded) {
      this.indicator('...', true);
      this.writeIndent();
    }
    return this.out;
  }

  private collectAnchors(node: YamlNode): void {
    if (this.anchors.has(node)) {
      if (this.anchors.get(node) === null) this.anchors.set(node, `id${String(++this.lastAnchor).padStart(3, '0')}`);
      return;
    }
    this.anchors.set(node, null);
    if (node.kind === 'sequence') node.value.forEach((child) => { this.collectAnchors(child); });
    else if (node.kind === 'mapping') {
      for (const [key, value] of node.value) {
        this.collectAnchors(key);
        this.collectAnchors(value);
      }
    }
  }

  // -- structure ------------------------------------------------------------
  // `null` is the indentation PyYAML starts with: a first flow collection indents by 2, a
  // first block collection by 0.
  private level: number | null = null;

  private nested<T>(flow: boolean, indentless: boolean, body: () => T): T {
    const previous = this.level;
    if (previous === null) this.level = flow ? 2 : 0;
    else if (!indentless) this.level = previous + 2;
    this.indent = this.level ?? 0;
    const result = body();
    this.level = previous;
    this.indent = previous ?? 0;
    return result;
  }

  private node(node: YamlNode, where: { root?: boolean; mapping?: boolean; simpleKey?: boolean }): void {
    const anchor = this.anchors.get(node) ?? null;
    if (this.written.has(node)) {
      this.indicator(`*${anchor ?? ''}`, true);
      return;
    }
    this.written.add(node);
    if (anchor !== null) this.indicator(`&${anchor}`, true);
    if (node.kind === 'scalar') {
      this.scalar(node.tag, node.value, node.style, where.simpleKey ?? false, where.root ?? false);
      return;
    }
    const standard = node.kind === 'sequence' ? `${TAG}seq` : `${TAG}map`;
    if (node.tag !== standard) this.indicator(shortTag(node.tag), true);
    if (node.kind === 'sequence') {
      if (this.flowLevel || node.flow || !node.value.length) this.flowSequence(node.value);
      else this.blockSequence(node.value, where.mapping ?? false);
    } else if (this.flowLevel || node.flow || !node.value.length) this.flowMapping(node.value);
    else this.blockMapping(node.value);
  }

  private flowSequence(items: YamlNode[]): void {
    this.indicator('[', true, true);
    this.flowLevel++;
    this.nested(true, false, () => {
      items.forEach((child, i) => {
        if (i) this.indicator(',', false);
        if (this.column > this.width) this.writeIndent();
        this.node(child, {});
      });
    });
    this.flowLevel--;
    this.indicator(']', false);
  }

  private flowMapping(pairs: [YamlNode, YamlNode][]): void {
    this.indicator('{', true, true);
    this.flowLevel++;
    this.nested(true, false, () => {
      pairs.forEach(([key, value], i) => {
        if (i) this.indicator(',', false);
        if (this.column > this.width) this.writeIndent();
        if (this.isSimpleKey(key)) {
          this.node(key, { mapping: true, simpleKey: true });
          this.indicator(':', false);
        } else {
          this.indicator('?', true);
          this.node(key, { mapping: true });
          if (this.column > this.width) this.writeIndent();
          this.indicator(':', true);
        }
        this.node(value, { mapping: true });
      });
    });
    this.flowLevel--;
    this.indicator('}', false);
  }

  private blockSequence(items: YamlNode[], inMapping: boolean): void {
    const indentless = !this.options.handwritten && inMapping && !this.indention;
    this.nested(false, indentless, () => {
      for (const child of items) {
        this.writeIndent();
        this.indicator('-', true, false, true);
        this.node(child, {});
      }
    });
  }

  private blockMapping(pairs: [YamlNode, YamlNode][]): void {
    this.nested(false, false, () => {
      for (const [key, value] of pairs) {
        this.writeIndent();
        if (this.isSimpleKey(key)) {
          this.node(key, { mapping: true, simpleKey: true });
          this.indicator(':', false);
        } else {
          this.indicator('?', true, false, true);
          this.node(key, { mapping: true });
          this.writeIndent();
          this.indicator(':', true, false, true);
        }
        this.node(value, { mapping: true });
      }
    });
  }

  private isSimpleKey(node: YamlNode): boolean {
    const anchor = this.anchors.get(node) ?? null;
    let size = anchor?.length ?? 0;
    if (this.written.has(node)) return size < 128;
    size += shortTag(node.tag).length;
    if (node.kind !== 'scalar') return size < 128 && !node.value.length;
    const chars = Array.from(node.value);
    const analysis = analyze(chars);
    return size + chars.length < 128 && !analysis.empty && !analysis.multiline;
  }

  // -- scalars --------------------------------------------------------------
  private scalar(tag: string, value: string, wanted: string | null, simpleKey: boolean, root: boolean): void {
    const chars = Array.from(value);
    const analysis = analyze(chars);
    const implicitPlain = tag === resolvePlain(value);
    const implicitQuoted = tag === `${TAG}str`;
    let style: string;
    if (
      !wanted && implicitPlain && !(simpleKey && (analysis.empty || analysis.multiline)) &&
      (this.flowLevel ? analysis.flowPlain : analysis.blockPlain)
    ) {
      style = '';
    } else if (wanted === '|' && !this.flowLevel && !simpleKey && analysis.block) style = '|';
    else if (!wanted && analysis.singleQuoted && !(simpleKey && analysis.multiline)) style = "'";
    else style = '"';
    if (!(style === '' ? implicitPlain : implicitQuoted)) this.indicator(shortTag(tag), true);
    this.nested(true, false, () => {
      if (style === '"') this.doubleQuoted(chars, !simpleKey);
      else if (style === "'") this.singleQuoted(chars, !simpleKey);
      else if (style === '|') this.literal(chars);
      else this.plain(chars, !simpleKey, root);
    });
  }

  // -- writers --------------------------------------------------------------
  private write(text: string, width = Array.from(text).length): void {
    this.out += text;
    this.column += width;
  }

  private indicator(text: string, needWhitespace: boolean, whitespace = false, indention = false): void {
    const data = this.whitespace || !needWhitespace ? text : ` ${text}`;
    this.whitespace = whitespace;
    this.indention = this.indention && indention;
    this.openEnded = false;
    this.write(data);
  }

  private writeIndent(): void {
    const { indent } = this;
    if (!this.indention || this.column > indent || (this.column === indent && !this.whitespace)) this.lineBreak();
    if (this.column < indent) {
      this.whitespace = true;
      this.write(' '.repeat(indent - this.column));
    }
  }

  private lineBreak(data = '\n'): void {
    this.whitespace = true;
    this.indention = true;
    this.out += data;
    this.column = 0;
  }

  private breaks(chars: string[]): void {
    if (chars[0] === '\n') this.lineBreak();
    for (const br of chars) this.lineBreak(br);
  }

  private singleQuoted(chars: string[], split: boolean): void {
    this.indicator("'", true);
    let spaces = false;
    let breaks = false;
    let start = 0;
    const n = chars.length;
    for (let end = 0; end <= n; end++) {
      const ch = chars[end];
      if (spaces) {
        if (ch !== ' ') {
          if (start + 1 === end && this.column > this.width && split && start !== 0 && end !== n) this.writeIndent();
          else this.write(chars.slice(start, end).join(''));
          start = end;
        }
      } else if (breaks) {
        if (ch === undefined || !BREAK.includes(ch)) {
          this.breaks(chars.slice(start, end));
          this.writeIndent();
          start = end;
        }
      } else if ((ch === undefined || ` ${BREAK}'`.includes(ch)) && start < end) {
        this.write(chars.slice(start, end).join(''));
        start = end;
      }
      if (ch === "'") {
        this.write("''");
        start = end + 1;
      }
      if (ch !== undefined) {
        spaces = ch === ' ';
        breaks = BREAK.includes(ch);
      }
    }
    this.indicator("'", false);
  }

  private doubleQuoted(chars: string[], split: boolean): void {
    this.indicator('"', true);
    let start = 0;
    const n = chars.length;
    for (let end = 0; end <= n; end++) {
      const ch = chars[end];
      const code = ch?.codePointAt(0) ?? 0;
      const kept =
        ch !== undefined && !'"\\\x85\u2028\u2029\uFEFF'.includes(ch) &&
        (isPlainAscii(ch) || (code >= 0xa0 && code <= 0xd7ff) || (code >= 0xe000 && code <= 0xfffd));
      if (!kept) {
        if (start < end) {
          this.write(chars.slice(start, end).join(''));
          start = end;
        }
        if (ch !== undefined) {
          const short = ESCAPES[ch];
          const hex = code.toString(16).toUpperCase();
          if (short !== undefined) this.write(`\\${short}`);
          else if (code <= 0xff) this.write(`\\x${hex.padStart(2, '0')}`);
          else if (code <= 0xffff) this.write(`\\u${hex.padStart(4, '0')}`);
          else this.write(`\\U${hex.padStart(8, '0')}`);
          start = end + 1;
        }
      }
      if (end > 0 && end < n - 1 && (ch === ' ' || start >= end) && this.column + (end - start) > this.width && split) {
        this.write(`${chars.slice(start, end).join('')}\\`);
        if (start < end) start = end;
        this.writeIndent();
        this.whitespace = false;
        this.indention = false;
        if (chars[start] === ' ') this.write('\\');
      }
    }
    this.indicator('"', false);
  }

  private literal(chars: string[]): void {
    const first = chars[0] ?? '';
    const last = chars.at(-1) ?? '';
    const before = chars.at(-2);
    let hints = first && ` ${BREAK}`.includes(first) ? '2' : '';
    if (!BREAK.includes(last)) hints += '-';
    else if (before === undefined || BREAK.includes(before)) hints += '+';
    this.indicator(`|${hints}`, true);
    if (hints.endsWith('+')) this.openEnded = true;
    this.lineBreak();
    let breaks = true;
    let start = 0;
    for (let end = 0; end <= chars.length; end++) {
      const ch = chars[end];
      if (breaks) {
        if (ch === undefined || !BREAK.includes(ch)) {
          for (const br of chars.slice(start, end)) this.lineBreak(br);
          if (ch !== undefined) this.writeIndent();
          start = end;
        }
      } else if (ch === undefined || BREAK.includes(ch)) {
        this.out += chars.slice(start, end).join('');
        if (ch === undefined) this.lineBreak();
        start = end;
      }
      if (ch !== undefined) breaks = BREAK.includes(ch);
    }
  }

  /** A plain scalar never holds a line break: analyze() refuses it. */
  private plain(chars: string[], split: boolean, root: boolean): void {
    if (root) this.openEnded = true;
    if (!chars.length) return;
    if (!this.whitespace) this.write(' ');
    this.whitespace = false;
    this.indention = false;
    let spaces = false;
    let start = 0;
    for (let end = 0; end <= chars.length; end++) {
      const ch = chars[end];
      if (spaces) {
        if (ch !== ' ') {
          if (start + 1 === end && this.column > this.width && split) {
            this.writeIndent();
            this.whitespace = false;
            this.indention = false;
          } else this.write(chars.slice(start, end).join(''));
          start = end;
        }
      } else if (ch === undefined || ch === ' ') {
        this.write(chars.slice(start, end).join(''));
        start = end;
      }
      spaces = ch === ' ';
    }
  }
}

/** Only the standard tags are ever written. */
const shortTag = (tag: string): string => tag.replace(TAG, '!!');

// ------------------------------------------------------------------------- //
// Values → nodes
// ------------------------------------------------------------------------- //
function represent(value: Value, handwritten: boolean, sortKeys: boolean): YamlNode {
  // The same list or mapping object used twice is written once, then as an alias.
  const seen = new Map<Value, YamlNode>();
  const scalar = (tag: string, text: string, style: string | null = null): YamlNode => ({
    kind: 'scalar', tag: TAG + tag, value: text, style, start: null,
  });
  const walk = (v: Value): YamlNode => {
    if (v === null) return scalar('null', 'null');
    if (typeof v === 'string') return scalar('str', v);
    if (typeof v === 'boolean') return scalar('bool', v ? 'true' : 'false');
    if (typeof v === 'number' || typeof v === 'bigint') return scalar('int', String(v));
    if (v instanceof PyFloat) {
      if (Number.isNaN(v.value)) return scalar('float', '.nan');
      if (!Number.isFinite(v.value)) return scalar('float', v.value < 0 ? '-.inf' : '.inf');
      const text = repr(v);
      return scalar('float', text.includes('.') ? text : text.replace('e', '.0e'));
    }
    if (v instanceof PyBytes) {
      const text = Buffer.from(v.bytes).toString('base64').replace(/(.{1,76})/g, '$1\n');
      return scalar('binary', text, '|');
    }
    const known = seen.get(v);
    if (known) return known;
    if (v instanceof PyDate) return remember(v, scalar('timestamp', v.iso()));
    if (v instanceof PyDateTime) return remember(v, scalar('timestamp', str(v)));
    if (Array.isArray(v) || v instanceof PyTuple) {
      const items = Array.isArray(v) ? v : v.items;
      const flow = handwritten && Array.isArray(v) && items.length > 0 &&
        items.every((x) => !Array.isArray(x) && !(x instanceof Map));
      const node: YamlNode = { kind: 'sequence', tag: `${TAG}seq`, value: [], flow, start: null };
      remember(v, node);
      for (const x of items) node.value.push(walk(x));
      return node;
    }
    const isSet = v instanceof PySet;
    const node: YamlNode = { kind: 'mapping', tag: TAG + (isSet ? 'set' : 'map'), value: [], flow: false, start: null };
    remember(v, node);
    let pairs: [Value, Value][] = isSet ? v.items.map((x) => [x, null]) : [...v];
    if (sortKeys && pairs.every(([k]) => typeof k === 'string')) {
      pairs = pairs.sort(([a], [b]) => compareText(a as string, b as string));
    }
    for (const [k, x] of pairs) node.value.push([walk(k), walk(x)]);
    return node;
  };
  const remember = (v: Value, node: YamlNode): YamlNode => {
    seen.set(v, node);
    return node;
  };
  return walk(value);
}

/** `yaml.dump(value, SafeDumper, sort_keys=False, allow_unicode=True, width=120)`. */
export function dumpYaml(value: Value, options: DumpYamlOptions = {}): string {
  return new Emitter(120, options).document(represent(value, options.handwritten ?? false, false));
}
