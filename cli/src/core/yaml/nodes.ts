/** Marks, errors and nodes shared by the YAML reader and writer (port of PyYAML). */

export const BREAKS = '\r\n\x85\u2028\u2029';

export class Mark {
  readonly name: string;
  readonly index: number;
  readonly line: number;
  readonly column: number;
  readonly buffer: readonly string[] | null;
  constructor(name: string, index: number, line: number, column: number, buffer: readonly string[] | null) {
    this.name = name;
    this.index = index;
    this.line = line;
    this.column = column;
    this.buffer = buffer;
  }

  private snippet(): string | null {
    const { buffer, index } = this;
    if (buffer === null) return null;
    const stop = `\0${BREAKS}`;
    let head = '';
    let start = index;
    while (start > 0 && !stop.includes(buffer[start - 1] ?? '\0')) {
      start--;
      if (index - start > 75 / 2 - 1) {
        head = ' ... ';
        start += 5;
        break;
      }
    }
    let tail = '';
    let end = index;
    while (end < buffer.length && !stop.includes(buffer[end] ?? '\0')) {
      end++;
      if (end - index > 75 / 2 - 1) {
        tail = ' ... ';
        end -= 5;
        break;
      }
    }
    return `    ${head}${buffer.slice(start, end).join('')}${tail}\n${' '.repeat(4 + index - start + head.length)}^`;
  }

  toString(): string {
    const snippet = this.snippet();
    const where = `  in "${this.name}", line ${this.line + 1}, column ${this.column + 1}`;
    return snippet === null ? where : `${where}:\n${snippet}`;
  }
}

/** Any YAML reading or writing failure. The message is the one PyYAML gives. */
export class YamlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'YAMLError';
  }
}

export function markedError(
  context: string | null,
  contextMark: Mark | null,
  problem: string | null,
  problemMark: Mark | null,
): YamlError {
  const lines: string[] = [];
  if (context !== null) lines.push(context);
  if (
    contextMark !== null &&
    (problem === null ||
      problemMark === null ||
      contextMark.name !== problemMark.name ||
      contextMark.line !== problemMark.line ||
      contextMark.column !== problemMark.column)
  ) {
    lines.push(contextMark.toString());
  }
  if (problem !== null) lines.push(problem);
  if (problemMark !== null) lines.push(problemMark.toString());
  return new YamlError(lines.join('\n'));
}

export const TAG = 'tag:yaml.org,2002:';

export interface ScalarNode {
  kind: 'scalar';
  tag: string;
  value: string;
  style: string | null;
  start: Mark | null;
}
export interface SequenceNode {
  kind: 'sequence';
  tag: string;
  value: YamlNode[];
  flow: boolean;
  start: Mark | null;
}
export interface MappingNode {
  kind: 'mapping';
  tag: string;
  value: [YamlNode, YamlNode][];
  flow: boolean;
  start: Mark | null;
}
export type YamlNode = ScalarNode | SequenceNode | MappingNode;

// YAML 1.1 implicit types. `\n?$` is Python's `$`, which also matches before a final newline.
const RESOLVERS: readonly [string, RegExp, string][] = [
  ['bool', /^(?:yes|Yes|YES|no|No|NO|true|True|TRUE|false|False|FALSE|on|On|ON|off|Off|OFF)\n?$/, 'yYnNtTfFoO'],
  [
    'float',
    /^(?:[-+]?(?:[0-9][0-9_]*)\.[0-9_]*(?:[eE][-+][0-9]+)?|\.[0-9][0-9_]*(?:[eE][-+][0-9]+)?|[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+\.[0-9_]*|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))\n?$/,
    '-+0123456789.',
  ],
  [
    'int',
    /^(?:[-+]?0b[0-1_]+|[-+]?0[0-7_]+|[-+]?(?:0|[1-9][0-9_]*)|[-+]?0x[0-9a-fA-F_]+|[-+]?[1-9][0-9_]*(?::[0-5]?[0-9])+)\n?$/,
    '-+0123456789',
  ],
  ['merge', /^(?:<<)\n?$/, '<'],
  ['null', /^(?:~|null|Null|NULL|)\n?$/, '~nN'],
  [
    'timestamp',
    /^(?:[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]|[0-9][0-9][0-9][0-9]-[0-9][0-9]?-[0-9][0-9]?(?:[Tt]|[ \t]+)[0-9][0-9]?:[0-9][0-9]:[0-9][0-9](?:\.[0-9]*)?(?:[ \t]*(?:Z|[-+][0-9][0-9]?(?::[0-9][0-9])?))?)\n?$/,
    '0123456789',
  ],
  ['value', /^(?:=)\n?$/, '='],
  ['yaml', /^(?:!|&|\*)\n?$/, '!&*'],
];

/** The tag of a plain scalar. */
export function resolvePlain(value: string): string {
  if (value === '') return `${TAG}null`;
  const first = value.charAt(0);
  for (const [tag, pattern, firsts] of RESOLVERS) {
    if (firsts.includes(first) && pattern.test(value)) return TAG + tag;
  }
  return `${TAG}str`;
}
