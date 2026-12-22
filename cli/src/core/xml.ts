/** XML → element tree, with the few queries the unpacked solutions need. Read only. */
import * as fs from 'node:fs';
import { SaxesParser } from 'saxes';
import { PyError } from './python.ts';

export class XmlElement {
  readonly tag: string;
  readonly attributes: Map<string, string>;
  /** Text before the first child. */
  text = '';
  children: XmlElement[] = [];

  constructor(tag: string, attributes: Map<string, string>) {
    this.tag = tag;
    this.attributes = attributes;
  }

  get(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  /** First element at a path of tags (`Publisher/CustomizationPrefix`). */
  find(path: string): XmlElement | null {
    const [tag, ...rest] = path.split('/');
    for (const child of this.children) {
      if (child.tag !== tag) continue;
      const found = rest.length ? child.find(rest.join('/')) : child;
      if (found) return found;
    }
    return null;
  }

  /** Text of the element at a path: `''` when it is empty, null when it is absent. */
  findText(path: string): string | null {
    return this.find(path)?.text ?? null;
  }

  /** The element itself and its descendants with a tag, in document order. */
  *iter(tag: string): Generator<XmlElement> {
    if (this.tag === tag) yield this;
    for (const child of this.children) yield* child.iter(tag);
  }

  /** The element itself and its descendants, in document order. */
  *descendants(): Generator<XmlElement> {
    yield this;
    for (const child of this.children) yield* child.descendants();
  }

  clone(): XmlElement {
    const out = new XmlElement(this.tag, new Map(this.attributes));
    out.text = this.text;
    out.children = this.children.map((c) => c.clone());
    return out;
  }
}

function decode(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  const declared = /^(?:\xef\xbb\xbf)?\s*<\?xml[^>]*?encoding=["']([\w.-]+)["']/.exec(bytes.subarray(0, 200).toString('latin1'))?.[1];
  return new TextDecoder(declared ?? 'utf-8', { fatal: true }).decode(bytes);
}

/** Throws a ParseError that says what is wrong, without naming the document. */
export function parseXml(bytes: Buffer): XmlElement {
  const parser = new SaxesParser({ xmlns: true });
  const stack: XmlElement[] = [];
  const roots: XmlElement[] = [];
  const fail = (message: string): never => {
    throw new PyError('ParseError', message);
  };
  const name = (uri: string, local: string): string => (uri ? `{${uri}}${local}` : local);
  const text = (value: string): void => {
    const element = stack.at(-1);
    if (element && !element.children.length) element.text += value;
  };
  parser.on('error', (error) => fail(error.message));
  parser.on('opentag', (node) => {
    const attributes = new Map<string, string>();
    for (const a of Object.values(node.attributes)) {
      if (a.name !== 'xmlns' && a.prefix !== 'xmlns') attributes.set(name(a.uri, a.local), a.value);
      else if (a.value.includes('}')) fail('syntax error'); // it would be mixed up with the names
    }
    const element = new XmlElement(name(node.uri, node.local), attributes);
    stack.at(-1)?.children.push(element);
    if (!stack.length) roots.push(element);
    stack.push(element);
  });
  parser.on('closetag', () => stack.pop());
  parser.on('text', text);
  parser.on('cdata', text);
  let source: string;
  try {
    source = decode(bytes);
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) return fail('not well-formed (invalid encoding)');
    throw error;
  }
  parser.write(source).close();
  return roots[0] ?? fail('no element found');
}

export function readXml(path: string): XmlElement {
  const bytes = fs.readFileSync(path);
  try {
    return parseXml(bytes);
  } catch (error) {
    if (!(error instanceof PyError)) throw error;
    throw new PyError('ParseError', `${path} is not valid XML: ${error.message}`);
  }
}
