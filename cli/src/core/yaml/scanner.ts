/** Text → tokens (port of the PyYAML reader and scanner). */
import { PyError, repr } from '../python.ts';
import { BREAKS, Mark, YamlError, markedError } from './nodes.ts';

export type TokenKind =
  | '<stream start>'
  | '<stream end>'
  | '<directive>'
  | '<document start>'
  | '<document end>'
  | '['
  | '{'
  | ']'
  | '}'
  | ','
  | '-'
  | '?'
  | ':'
  | '<block sequence start>'
  | '<block mapping start>'
  | '<block end>'
  | '<alias>'
  | '<anchor>'
  | '<tag>'
  | '<scalar>';

export interface Token {
  id: TokenKind;
  start: Mark;
  end: Mark;
  /** Text of a scalar, name of an anchor or alias, name of a directive. */
  value: string;
  plain?: boolean;
  style?: string | null;
  tag?: [string | null, string];
  directive?: [number, number] | [string, string] | null;
}

interface SimpleKey {
  tokenNumber: number;
  required: boolean;
  index: number;
  line: number;
  mark: Mark;
}

const END = `\0${BREAKS}`;
const END_SPACE = `\0 ${BREAKS}`;
const END_BLANK = `\0 \t${BREAKS}`;
// eslint-disable-next-line no-control-regex
const NON_PRINTABLE = /[^\x09\x0A\x0D\x20-\x7E\x85\xA0-\uD7FF\uE000-\uFFFD\u{10000}-\u{10ffff}]/u;
const WORD = /^[0-9A-Za-z\-_]$/;
const URI = /^[0-9A-Za-z\-;/?:@&=+$,_.!~*'()[\]%]$/;
const HEX = '0123456789ABCDEFabcdef';
const DIGITS = '0123456789';

const ESCAPES: Record<string, string> = {
  '0': '\0', a: '\x07', b: '\x08', t: '\t', '\t': '\t', n: '\n', v: '\x0b', f: '\x0c', r: '\r', e: '\x1b',
  ' ': ' ', '"': '"', '\\': '\\', '/': '/', N: '\x85', _: '\xa0', L: '\u2028', P: '\u2029',
};
const ESCAPE_CODES: Record<string, number> = { x: 2, u: 4, U: 8 };

export class Scanner {
  private readonly name: string;
  private readonly buffer: string[];
  private readonly keepBuffer: boolean;
  private index = 0;
  private line = 0;
  private column = 0;

  private done = false;
  private flowLevel = 0;
  private tokens: Token[] = [];
  private tokensTaken = 0;
  private indent = -1;
  private indents: number[] = [];
  private allowSimpleKey = true;
  private possibleSimpleKeys = new Map<number, SimpleKey>();

  /** `name` is the file read, or null for a text (errors then show the line itself). */
  constructor(text: string, name: string | null) {
    this.name = name ?? '<unicode string>';
    this.keepBuffer = name === null;
    this.buffer = Array.from(text);
    const bad = this.buffer.findIndex((ch) => NON_PRINTABLE.test(ch));
    if (bad >= 0) {
      const code = (this.buffer[bad]?.codePointAt(0) ?? 0).toString(16).padStart(4, '0');
      throw new YamlError(
        `unacceptable character #x${code}: special characters are not allowed\n  in "${this.name}", position ${bad}`,
      );
    }
    this.buffer.push('\0');
    this.add('<stream start>', this.mark());
  }

  // -- reader ---------------------------------------------------------------
  private peek(offset = 0): string {
    const ch = this.buffer[this.index + offset];
    if (ch === undefined) throw new PyError('IndexError', 'string index out of range');
    return ch;
  }

  private prefix(length: number): string {
    return this.buffer.slice(this.index, this.index + length).join('');
  }

  private forward(length = 1): void {
    for (; length > 0; length--) {
      const ch = this.peek();
      this.index++;
      if ('\n\x85\u2028\u2029'.includes(ch) || (ch === '\r' && this.buffer[this.index] !== '\n')) {
        this.line++;
        this.column = 0;
      } else if (ch !== '\uFEFF') this.column++;
    }
  }

  private mark(): Mark {
    return new Mark(this.name, this.index, this.line, this.column, this.keepBuffer ? this.buffer : null);
  }

  private fail(context: string | null, contextMark: Mark | null, problem: string): never {
    throw markedError(context, contextMark, problem, this.mark());
  }

  // -- tokens ---------------------------------------------------------------
  check(...ids: TokenKind[]): boolean {
    this.fill();
    const token = this.tokens[0];
    return token !== undefined && ids.includes(token.id);
  }

  peekToken(): Token {
    this.fill();
    const token = this.tokens[0];
    if (!token) throw new YamlError('no more tokens');
    return token;
  }

  getToken(): Token {
    const token = this.peekToken();
    this.tokensTaken++;
    this.tokens.shift();
    return token;
  }

  private fill(): void {
    while (this.needMoreTokens()) this.fetchMoreTokens();
  }

  private needMoreTokens(): boolean {
    if (this.done) return false;
    if (!this.tokens.length) return true;
    this.stalePossibleSimpleKeys();
    let next: number | null = null;
    for (const key of this.possibleSimpleKeys.values()) {
      if (next === null || key.tokenNumber < next) next = key.tokenNumber;
    }
    return next === this.tokensTaken;
  }

  private add(id: TokenKind, start: Mark, end = start, value = ''): void {
    this.tokens.push({ id, start, end, value });
  }

  private fetchMoreTokens(): void {
    this.scanToNextToken();
    this.stalePossibleSimpleKeys();
    this.unwindIndent(this.column);
    const ch = this.peek();
    if (ch === '\0') { this.fetchStreamEnd(); return; }
    if (ch === '%' && this.column === 0) { this.fetchDirective(); return; }
    if (ch === '-' && this.checkDocument('---')) { this.fetchDocumentIndicator('<document start>'); return; }
    if (ch === '.' && this.checkDocument('...')) { this.fetchDocumentIndicator('<document end>'); return; }
    if (ch === '[' || ch === '{') { this.fetchFlowStart(ch); return; }
    if (ch === ']' || ch === '}') { this.fetchFlowEnd(ch); return; }
    if (ch === ',') { this.fetchFlowEntry(); return; }
    const blankNext = (): boolean => END_BLANK.includes(this.peek(1));
    if (ch === '-' && blankNext()) { this.fetchBlockEntry(); return; }
    if (ch === '?' && (this.flowLevel || blankNext())) { this.fetchKey(); return; }
    if (ch === ':' && (this.flowLevel || blankNext())) { this.fetchValue(); return; }
    if (ch === '*' || ch === '&') {
      this.saveSimpleKey();
      this.allowSimpleKey = false;
      this.tokens.push(this.scanAnchor(ch));
      return;
    }
    if (ch === '!') {
      this.saveSimpleKey();
      this.allowSimpleKey = false;
      this.tokens.push(this.scanTag());
      return;
    }
    if ((ch === '|' || ch === '>') && !this.flowLevel) {
      this.allowSimpleKey = true;
      this.removeSimpleKey();
      this.tokens.push(this.scanBlockScalar(ch));
      return;
    }
    if (ch === "'" || ch === '"') {
      this.saveSimpleKey();
      this.allowSimpleKey = false;
      this.tokens.push(this.scanFlowScalar(ch));
      return;
    }
    if (
      !`${END_BLANK}-?:,[]{}#&*!|>'"%@\``.includes(ch) ||
      (!blankNext() && (ch === '-' || (!this.flowLevel && '?:'.includes(ch))))
    ) {
      this.saveSimpleKey();
      this.allowSimpleKey = false;
      this.tokens.push(this.scanPlain());
      return;
    }
    this.fail('while scanning for the next token', null, `found character ${repr(ch)} that cannot start any token`);
  }

  private stalePossibleSimpleKeys(): void {
    for (const [level, key] of [...this.possibleSimpleKeys]) {
      if (key.line !== this.line || this.index - key.index > 1024) {
        if (key.required) this.fail('while scanning a simple key', key.mark, "could not find expected ':'");
        this.possibleSimpleKeys.delete(level);
      }
    }
  }

  private saveSimpleKey(): void {
    const required = !this.flowLevel && this.indent === this.column;
    if (!this.allowSimpleKey) return;
    this.removeSimpleKey();
    this.possibleSimpleKeys.set(this.flowLevel, {
      tokenNumber: this.tokensTaken + this.tokens.length,
      required,
      index: this.index,
      line: this.line,
      mark: this.mark(),
    });
  }

  private removeSimpleKey(): void {
    const key = this.possibleSimpleKeys.get(this.flowLevel);
    if (!key) return;
    if (key.required) this.fail('while scanning a simple key', key.mark, "could not find expected ':'");
    this.possibleSimpleKeys.delete(this.flowLevel);
  }

  private unwindIndent(column: number): void {
    if (this.flowLevel) return;
    while (this.indent > column) {
      this.indent = this.indents.pop() ?? -1;
      this.add('<block end>', this.mark());
    }
  }

  private addIndent(column: number): boolean {
    if (this.indent >= column) return false;
    this.indents.push(this.indent);
    this.indent = column;
    return true;
  }

  private fetchStreamEnd(): void {
    this.unwindIndent(-1);
    this.removeSimpleKey();
    this.allowSimpleKey = false;
    this.possibleSimpleKeys.clear();
    this.add('<stream end>', this.mark());
    this.done = true;
  }

  private fetchDirective(): void {
    this.unwindIndent(-1);
    this.removeSimpleKey();
    this.allowSimpleKey = false;
    this.tokens.push(this.scanDirective());
  }

  private checkDocument(marker: string): boolean {
    return this.column === 0 && this.prefix(3) === marker && END_BLANK.includes(this.peek(3));
  }

  private advance(id: TokenKind, length = 1): void {
    const start = this.mark();
    this.forward(length);
    this.add(id, start, this.mark());
  }

  private fetchDocumentIndicator(id: TokenKind): void {
    this.unwindIndent(-1);
    this.removeSimpleKey();
    this.allowSimpleKey = false;
    this.advance(id, 3);
  }

  private fetchFlowStart(id: '[' | '{'): void {
    this.saveSimpleKey();
    this.flowLevel++;
    this.allowSimpleKey = true;
    this.advance(id);
  }

  private fetchFlowEnd(id: ']' | '}'): void {
    this.removeSimpleKey();
    this.flowLevel--;
    this.allowSimpleKey = false;
    this.advance(id);
  }

  private fetchFlowEntry(): void {
    this.allowSimpleKey = true;
    this.removeSimpleKey();
    this.advance(',');
  }

  private fetchBlockEntry(): void {
    if (!this.flowLevel) {
      if (!this.allowSimpleKey) this.fail(null, null, 'sequence entries are not allowed here');
      if (this.addIndent(this.column)) this.add('<block sequence start>', this.mark());
    }
    this.allowSimpleKey = true;
    this.removeSimpleKey();
    this.advance('-');
  }

  private fetchKey(): void {
    if (!this.flowLevel) {
      if (!this.allowSimpleKey) this.fail(null, null, 'mapping keys are not allowed here');
      if (this.addIndent(this.column)) this.add('<block mapping start>', this.mark());
    }
    this.allowSimpleKey = !this.flowLevel;
    this.removeSimpleKey();
    this.advance('?');
  }

  private fetchValue(): void {
    const key = this.possibleSimpleKeys.get(this.flowLevel);
    if (key) {
      this.possibleSimpleKeys.delete(this.flowLevel);
      const at = key.tokenNumber - this.tokensTaken;
      const insert = (id: TokenKind): void => {
        this.tokens.splice(at, 0, { id, start: key.mark, end: key.mark, value: '' });
      };
      insert('?');
      if (!this.flowLevel && this.addIndent(key.mark.column)) insert('<block mapping start>');
      this.allowSimpleKey = false;
    } else {
      if (!this.flowLevel) {
        if (!this.allowSimpleKey) this.fail(null, null, 'mapping values are not allowed here');
        if (this.addIndent(this.column)) this.add('<block mapping start>', this.mark());
      }
      this.allowSimpleKey = !this.flowLevel;
      this.removeSimpleKey();
    }
    this.advance(':');
  }

  // -- scanners -------------------------------------------------------------
  private skipSpaces(): void {
    while (this.peek() === ' ') this.forward();
  }

  private skipComment(): void {
    if (this.peek() === '#') while (!END.includes(this.peek())) this.forward();
  }

  private scanToNextToken(): void {
    if (this.index === 0 && this.peek() === '\uFEFF') this.forward();
    for (;;) {
      this.skipSpaces();
      this.skipComment();
      if (!this.scanLineBreak()) return;
      if (!this.flowLevel) this.allowSimpleKey = true;
    }
  }

  private scanLineBreak(): string {
    const ch = this.peek();
    if ('\r\n\x85'.includes(ch)) {
      this.forward(this.prefix(2) === '\r\n' ? 2 : 1);
      return '\n';
    }
    if ('\u2028\u2029'.includes(ch)) {
      this.forward();
      return ch;
    }
    return '';
  }

  private scanWord(context: string, start: Mark): string {
    let length = 0;
    while (WORD.test(this.peek(length))) length++;
    if (!length) {
      this.fail(context, start, `expected alphabetic or numeric character, but found ${repr(this.peek())}`);
    }
    const value = this.prefix(length);
    this.forward(length);
    return value;
  }

  private scanDirective(): Token {
    const context = 'while scanning a directive';
    const start = this.mark();
    this.forward();
    const name = this.scanWord(context, start);
    if (!END_SPACE.includes(this.peek())) {
      this.fail(context, start, `expected alphabetic or numeric character, but found ${repr(this.peek())}`);
    }
    let directive: Token['directive'] = null;
    let end: Mark;
    if (name === 'YAML') {
      this.skipSpaces();
      const major = this.scanDirectiveNumber(start);
      if (this.peek() !== '.') this.fail(context, start, `expected a digit or '.', but found ${repr(this.peek())}`);
      this.forward();
      const minor = this.scanDirectiveNumber(start);
      if (!END_SPACE.includes(this.peek())) {
        this.fail(context, start, `expected a digit or ' ', but found ${repr(this.peek())}`);
      }
      directive = [major, minor];
      end = this.mark();
    } else if (name === 'TAG') {
      this.skipSpaces();
      const handle = this.scanTagHandle('directive', start);
      if (this.peek() !== ' ') this.fail(context, start, `expected ' ', but found ${repr(this.peek())}`);
      this.skipSpaces();
      const prefix = this.scanTagUri('directive', start);
      if (!END_SPACE.includes(this.peek())) this.fail(context, start, `expected ' ', but found ${repr(this.peek())}`);
      directive = [handle, prefix];
      end = this.mark();
    } else {
      end = this.mark();
      while (!END.includes(this.peek())) this.forward();
    }
    this.scanIgnoredLine(context, start);
    return { id: '<directive>', start, end, value: name, directive };
  }

  private scanDirectiveNumber(start: Mark): number {
    let length = 0;
    while (DIGITS.includes(this.peek(length))) length++;
    if (!length) this.fail('while scanning a directive', start, `expected a digit, but found ${repr(this.peek())}`);
    const value = Number(this.prefix(length));
    this.forward(length);
    return value;
  }

  private scanIgnoredLine(context: string, start: Mark): void {
    this.skipSpaces();
    this.skipComment();
    if (!END.includes(this.peek())) {
      this.fail(context, start, `expected a comment or a line break, but found ${repr(this.peek())}`);
    }
    this.scanLineBreak();
  }

  private scanAnchor(indicator: '*' | '&'): Token {
    const context = `while scanning an ${indicator === '*' ? 'alias' : 'anchor'}`;
    const start = this.mark();
    this.forward();
    const value = this.scanWord(context, start);
    if (!`${END_BLANK}?:,]}%@\``.includes(this.peek())) {
      this.fail(context, start, `expected alphabetic or numeric character, but found ${repr(this.peek())}`);
    }
    return { id: indicator === '*' ? '<alias>' : '<anchor>', start, end: this.mark(), value };
  }

  private scanTag(): Token {
    const start = this.mark();
    let handle: string | null;
    let suffix: string;
    let ch = this.peek(1);
    if (ch === '<') {
      handle = null;
      this.forward(2);
      suffix = this.scanTagUri('tag', start);
      if (this.peek() !== '>') this.fail('while parsing a tag', start, `expected '>', but found ${repr(this.peek())}`);
      this.forward();
    } else if (END_BLANK.includes(ch)) {
      handle = null;
      suffix = '!';
      this.forward();
    } else {
      let length = 1;
      let useHandle = false;
      while (!END_SPACE.includes(ch)) {
        if (ch === '!') {
          useHandle = true;
          break;
        }
        length++;
        ch = this.peek(length);
      }
      if (useHandle) handle = this.scanTagHandle('tag', start);
      else {
        handle = '!';
        this.forward();
      }
      suffix = this.scanTagUri('tag', start);
    }
    if (!END_SPACE.includes(this.peek())) {
      this.fail('while scanning a tag', start, `expected ' ', but found ${repr(this.peek())}`);
    }
    return { id: '<tag>', start, end: this.mark(), value: '', tag: [handle, suffix] };
  }

  private scanTagHandle(name: string, start: Mark): string {
    const wrong = (ch: string): never =>
      this.fail(`while scanning a ${name}`, start, `expected '!', but found ${repr(ch)}`);
    if (this.peek() !== '!') wrong(this.peek());
    let length = 1;
    let ch = this.peek(length);
    if (ch !== ' ') {
      while (WORD.test(ch)) ch = this.peek(++length);
      if (ch !== '!') {
        this.forward(length);
        wrong(ch);
      }
      length++;
    }
    const value = this.prefix(length);
    this.forward(length);
    return value;
  }

  private scanTagUri(name: string, start: Mark): string {
    let out = '';
    let found = false;
    let length = 0;
    let ch = this.peek();
    while (URI.test(ch)) {
      if (ch === '%') {
        out += this.prefix(length);
        this.forward(length);
        length = 0;
        out += this.scanUriEscapes(name, start);
        found = true;
      } else length++;
      ch = this.peek(length);
    }
    if (length) {
      out += this.prefix(length);
      this.forward(length);
      found = true;
    }
    if (!found) this.fail(`while parsing a ${name}`, start, `expected URI, but found ${repr(ch)}`);
    return out;
  }

  private scanUriEscapes(name: string, start: Mark): string {
    const codes: number[] = [];
    const mark = this.mark();
    while (this.peek() === '%') {
      this.forward();
      for (let k = 0; k < 2; k++) {
        if (!HEX.includes(this.peek(k))) {
          this.fail(
            `while scanning a ${name}`,
            start,
            `expected URI escape sequence of 2 hexadecimal numbers, but found ${repr(this.peek(k))}`,
          );
        }
      }
      codes.push(parseInt(this.prefix(2), 16));
      this.forward(2);
    }
    try {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(codes));
    } catch {
      throw markedError(`while scanning a ${name}`, start, "'utf-8' codec can't decode the escaped bytes", mark);
    }
  }

  private scanBlockScalar(style: '|' | '>'): Token {
    const context = 'while scanning a block scalar';
    let out = '';
    const start = this.mark();
    this.forward();
    const [chomping, increment] = this.scanBlockIndicators(context, start);
    this.scanIgnoredLine(context, start);
    const minIndent = Math.max(this.indent + 1, 1);
    let indent: number;
    let breaks: string[];
    let end: Mark;
    if (increment === null) {
      let maxIndent: number;
      [breaks, maxIndent, end] = this.scanBlockIndentation();
      indent = Math.max(minIndent, maxIndent);
    } else {
      indent = minIndent + increment - 1;
      [breaks, end] = this.scanBlockBreaks(indent);
    }
    let lineBreak = '';
    while (this.column === indent && this.peek() !== '\0') {
      out += breaks.join('');
      const leadingNonSpace = !' \t'.includes(this.peek());
      let length = 0;
      while (!END.includes(this.peek(length))) length++;
      out += this.prefix(length);
      this.forward(length);
      lineBreak = this.scanLineBreak();
      [breaks, end] = this.scanBlockBreaks(indent);
      if (this.column !== indent || this.peek() === '\0') break;
      if (style === '>' && lineBreak === '\n' && leadingNonSpace && !' \t'.includes(this.peek())) {
        if (!breaks.length) out += ' ';
      } else out += lineBreak;
    }
    if (chomping !== false) out += lineBreak;
    if (chomping === true) out += breaks.join('');
    return { id: '<scalar>', start, end, value: out, plain: false, style };
  }

  private scanBlockIndicators(context: string, start: Mark): [boolean | null, number | null] {
    let chomping: boolean | null = null;
    let increment: number | null = null;
    const chomp = (): void => {
      const ch = this.peek();
      if ('+-'.includes(ch)) {
        chomping = ch === '+';
        this.forward();
      }
    };
    const size = (): void => {
      const ch = this.peek();
      if (DIGITS.includes(ch)) {
        increment = Number(ch);
        if (increment === 0) {
          this.fail(context, start, 'expected indentation indicator in the range 1-9, but found 0');
        }
        this.forward();
      }
    };
    if ('+-'.includes(this.peek())) {
      chomp();
      size();
    } else {
      const before = this.index;
      size();
      if (this.index !== before) chomp();
    }
    if (!END_SPACE.includes(this.peek())) {
      this.fail(context, start, `expected chomping or indentation indicators, but found ${repr(this.peek())}`);
    }
    return [chomping, increment];
  }

  private scanBlockIndentation(): [string[], number, Mark] {
    const chunks: string[] = [];
    let maxIndent = 0;
    let end = this.mark();
    while (` ${BREAKS}`.includes(this.peek())) {
      if (this.peek() !== ' ') {
        chunks.push(this.scanLineBreak());
        end = this.mark();
      } else {
        this.forward();
        if (this.column > maxIndent) maxIndent = this.column;
      }
    }
    return [chunks, maxIndent, end];
  }

  private scanBlockBreaks(indent: number): [string[], Mark] {
    const chunks: string[] = [];
    let end = this.mark();
    while (this.column < indent && this.peek() === ' ') this.forward();
    while (BREAKS.includes(this.peek())) {
      chunks.push(this.scanLineBreak());
      end = this.mark();
      while (this.column < indent && this.peek() === ' ') this.forward();
    }
    return [chunks, end];
  }

  private scanFlowScalar(style: "'" | '"'): Token {
    const double = style === '"';
    const start = this.mark();
    this.forward();
    let out = this.scanFlowNonSpaces(double, start);
    while (this.peek() !== style) {
      out += this.scanFlowSpaces(start);
      out += this.scanFlowNonSpaces(double, start);
    }
    this.forward();
    return { id: '<scalar>', start, end: this.mark(), value: out, plain: false, style };
  }

  private scanFlowNonSpaces(double: boolean, start: Mark): string {
    const context = 'while scanning a double-quoted scalar';
    let out = '';
    for (;;) {
      let length = 0;
      while (!`'"\\${END_BLANK}`.includes(this.peek(length))) length++;
      if (length) {
        out += this.prefix(length);
        this.forward(length);
      }
      let ch = this.peek();
      if (!double && ch === "'" && this.peek(1) === "'") {
        out += "'";
        this.forward(2);
      } else if ((double && ch === "'") || (!double && '"\\'.includes(ch))) {
        out += ch;
        this.forward();
      } else if (double && ch === '\\') {
        this.forward();
        ch = this.peek();
        const plain = Object.hasOwn(ESCAPES, ch) ? ESCAPES[ch] : undefined;
        const size = Object.hasOwn(ESCAPE_CODES, ch) ? ESCAPE_CODES[ch] : undefined;
        if (plain !== undefined) {
          out += plain;
          this.forward();
        } else if (size !== undefined) {
          this.forward();
          for (let k = 0; k < size; k++) {
            if (!HEX.includes(this.peek(k))) {
              this.fail(
                context,
                start,
                `expected escape sequence of ${size} hexadecimal numbers, but found ${repr(this.peek(k))}`,
              );
            }
          }
          const code = parseInt(this.prefix(size), 16);
          if (code > 0x10ffff) throw new PyError('ValueError', 'chr() arg not in range(0x110000)');
          out += String.fromCodePoint(code);
          this.forward(size);
        } else if (BREAKS.includes(ch)) {
          this.scanLineBreak();
          out += this.scanFlowBreaks(start).join('');
        } else this.fail(context, start, `found unknown escape character ${repr(ch)}`);
      } else return out;
    }
  }

  private scanFlowSpaces(start: Mark): string {
    let length = 0;
    while (' \t'.includes(this.peek(length))) length++;
    const spaces = this.prefix(length);
    this.forward(length);
    const ch = this.peek();
    if (ch === '\0') this.fail('while scanning a quoted scalar', start, 'found unexpected end of stream');
    if (!BREAKS.includes(ch)) return spaces;
    const lineBreak = this.scanLineBreak();
    const breaks = this.scanFlowBreaks(start);
    return (lineBreak !== '\n' ? lineBreak : breaks.length ? '' : ' ') + breaks.join('');
  }

  private scanFlowBreaks(start: Mark): string[] {
    const chunks: string[] = [];
    for (;;) {
      if (this.atDocumentMarker()) {
        this.fail('while scanning a quoted scalar', start, 'found unexpected document separator');
      }
      while (' \t'.includes(this.peek())) this.forward();
      if (!BREAKS.includes(this.peek())) return chunks;
      chunks.push(this.scanLineBreak());
    }
  }

  private atDocumentMarker(): boolean {
    const prefix = this.prefix(3);
    return (prefix === '---' || prefix === '...') && END_BLANK.includes(this.peek(3));
  }

  private scanPlain(): Token {
    let out = '';
    const start = this.mark();
    let end = start;
    const indent = this.indent + 1;
    let spaces: string | null = '';
    const afterColon = END_BLANK + (this.flowLevel ? ',[]{}' : '');
    for (;;) {
      if (this.peek() === '#') break;
      let length = 0;
      for (;;) {
        const ch = this.peek(length);
        if (
          END_BLANK.includes(ch) ||
          (ch === ':' && afterColon.includes(this.peek(length + 1))) ||
          (this.flowLevel && ',?[]{}'.includes(ch))
        ) {
          break;
        }
        length++;
      }
      if (!length) break;
      this.allowSimpleKey = false;
      out += spaces + this.prefix(length);
      this.forward(length);
      end = this.mark();
      spaces = this.scanPlainSpaces();
      if (!spaces || this.peek() === '#' || (!this.flowLevel && this.column < indent)) break;
    }
    return { id: '<scalar>', start, end, value: out, plain: true, style: null };
  }

  private scanPlainSpaces(): string | null {
    let length = 0;
    while (this.peek(length) === ' ') length++;
    const spaces = this.prefix(length);
    this.forward(length);
    if (!BREAKS.includes(this.peek())) return spaces;
    const lineBreak = this.scanLineBreak();
    this.allowSimpleKey = true;
    if (this.atDocumentMarker()) return null;
    let breaks = '';
    while (` ${BREAKS}`.includes(this.peek())) {
      if (this.peek() === ' ') this.forward();
      else {
        breaks += this.scanLineBreak();
        if (this.atDocumentMarker()) return null;
      }
    }
    return (lineBreak !== '\n' ? lineBreak : breaks ? '' : ' ') + breaks;
  }
}
