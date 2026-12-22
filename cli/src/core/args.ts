/** Command-line options with the rules of Python's argparse: `--opt value`, `--opt=value`, unique
 * prefixes, `--`, exit code 2 on a wrong usage. */
import { print, printError } from './output.ts';

export interface OptionSpec {
  /** `--out` */
  flag: string;
  help: string;
  /** Without a type, the option takes no value. */
  type?: 'text' | 'int';
  required?: boolean;
  choices?: readonly string[];
  default?: string;
}

export interface PositionalSpec {
  name: string;
  help: string;
  count: 'one' | 'optional' | 'many';
}

export interface CommandSpec {
  help: string;
  positionals: readonly PositionalSpec[];
  options: readonly OptionSpec[];
  /** Flags of which exactly one must be given. */
  oneOf?: readonly string[];
}

/** Values by option flag (without `--`) or positional name. */
export class Args {
  private readonly values: ReadonlyMap<string, string | number | boolean | string[]>;
  constructor(values: ReadonlyMap<string, string | number | boolean | string[]>) {
    this.values = values;
  }
  text(name: string): string | undefined {
    const v = this.values.get(name);
    return typeof v === 'string' ? v : undefined;
  }
  int(name: string): number | undefined {
    const v = this.values.get(name);
    return typeof v === 'number' ? v : undefined;
  }
  list(name: string): string[] {
    const v = this.values.get(name);
    return Array.isArray(v) ? v : [];
  }
  flag(name: string): boolean {
    return this.values.get(name) === true;
  }
  /** A required value: parseArgs has checked that it is there. */
  need(name: string): string {
    const v = this.text(name);
    if (v === undefined) throw new Error(`missing argument ${name}`);
    return v;
  }
}

/** The usage was wrong or help was asked: the message is printed, this is the exit code. */
export class UsageExit extends Error {
  readonly code: number;
  constructor(code: number) {
    super('usage');
    this.code = code;
  }
}

const metavar = (o: OptionSpec): string => (o.choices ? `{${o.choices.join(',')}}` : o.flag.slice(2).toUpperCase().replaceAll('-', '_'));
const shape = (o: OptionSpec): string => (o.type ? `${o.flag} ${metavar(o)}` : o.flag);

function usage(name: string, spec: CommandSpec): string {
  const alternatives = spec.options.filter((o) => spec.oneOf?.includes(o.flag));
  const options = [
    '[-h]',
    ...spec.options.filter((o) => !alternatives.includes(o)).map((o) => (o.required ? shape(o) : `[${shape(o)}]`)),
    ...(alternatives.length ? [`(${alternatives.map(shape).join(' | ')})`] : []),
  ];
  const positionals = spec.positionals.map((p) =>
    p.count === 'one' ? p.name : p.count === 'optional' ? `[${p.name}]` : `${p.name} [${p.name} ...]`,
  );
  return `usage: ${name} ${[...options, ...positionals].join(' ')}`;
}

export function usageError(name: string, usageText: string, message: string): never {
  printError(usageText);
  printError(`${name}: error: ${message}`);
  throw new UsageExit(2);
}

export function printHelp(usageText: string, description: string, sections: readonly [string, readonly [string, string][]][]): void {
  print(usageText);
  print(`\n${description}`);
  for (const [title, rows] of sections) {
    if (!rows.length) continue;
    print(`\n${title}:`);
    for (const [left, right] of rows) {
      print(left.length <= 21 ? `  ${left.padEnd(22)}${right}` : `  ${left}\n${' '.repeat(24)}${right}`);
    }
  }
}

export function parseArgs(name: string, spec: CommandSpec, argv: readonly string[]): Args {
  const text = usage(name, spec);
  const fail = (message: string): never => usageError(name, text, message);
  const values = new Map<string, string | number | boolean | string[]>();
  for (const o of spec.options) if (o.default !== undefined) values.set(o.flag.slice(2), o.default);

  const isOption = (arg: string): boolean =>
    arg.startsWith('-') && arg !== '-' && !/^-\d+$|^-\d*\.\d+$/.test(arg) && (find(arg) !== null || !arg.includes(' '));

  /** The option an argument names, with the value after `=`; null when there is none. */
  const find = (arg: string): { flag: string; value: string | undefined } | null => {
    const flags = ['-h', '--help', ...spec.options.map((o) => o.flag)];
    if (flags.includes(arg)) return { flag: arg, value: undefined };
    const at = arg.indexOf('=');
    const typed = at < 0 ? arg : arg.slice(0, at);
    const value = at < 0 ? undefined : arg.slice(at + 1);
    if (flags.includes(typed)) return { flag: typed, value };
    if (!typed.startsWith('--')) return null;
    const matches = flags.filter((f) => f.startsWith(typed));
    if (matches.length > 1) fail(`ambiguous option: ${arg} could match ${matches.join(', ')}`);
    return matches[0] === undefined ? null : { flag: matches[0], value };
  };

  const pending = [...spec.positionals];
  const extras: string[] = [];
  /** Consecutive positionals are given to the declared ones, as many as fit. */
  const consume = (chunk: string[]): void => {
    if (!chunk.length) return;
    while (pending.length && chunk.length) {
      const p = pending.shift();
      if (!p) break;
      if (p.count === 'many') values.set(p.name, chunk.splice(0, Math.max(1, chunk.length - pending.length)));
      else values.set(p.name, chunk.shift() ?? '');
    }
    extras.push(...chunk);
  };

  let chunk: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (arg === '--') {
      chunk.push(...argv.slice(i + 1));
      break;
    }
    if (!isOption(arg)) {
      chunk.push(arg);
      continue;
    }
    consume(chunk);
    chunk = [];
    const found = find(arg);
    if (!found) {
      extras.push(arg);
      continue;
    }
    if (found.flag === '-h' || found.flag === '--help') {
      printHelp(text, spec.help, [
        ['positional arguments', spec.positionals.map((p) => [p.name, p.help])],
        ['options', [['-h, --help', 'show this help message and exit'], ...spec.options.map((o): [string, string] => [shape(o), o.help])]],
      ]);
      throw new UsageExit(0);
    }
    const option = spec.options.find((o) => o.flag === found.flag);
    if (!option) continue;
    const key = option.flag.slice(2);
    if (!option.type) {
      if (found.value !== undefined) fail(`argument ${option.flag}: ignored explicit argument '${found.value}'`);
      values.set(key, true);
      continue;
    }
    let value = found.value;
    if (value === undefined) {
      const next = argv[i + 1];
      if (next === undefined || next === '--' || isOption(next)) fail(`argument ${option.flag}: expected one argument`);
      value = next ?? '';
      i++;
    }
    if (option.type === 'int') {
      if (!/^\s*[-+]?\d+\s*$/.test(value)) fail(`argument ${option.flag}: invalid int value: '${value}'`);
      values.set(key, Number(value));
    } else {
      if (option.choices && !option.choices.includes(value)) {
        fail(`argument ${option.flag}: invalid choice: '${value}' (choose from ${option.choices.join(', ')})`);
      }
      values.set(key, value);
    }
  }
  consume(chunk);
  const missing = [
    ...pending.filter((p) => p.count !== 'optional').map((p) => p.name),
    ...spec.options.filter((o) => o.required && !values.has(o.flag.slice(2))).map((o) => o.flag),
  ];
  if (missing.length) fail(`the following arguments are required: ${missing.join(', ')}`);
  if (spec.oneOf) {
    const [given, other] = spec.oneOf.filter((flag) => values.has(flag.slice(2)));
    if (given === undefined) fail(`one of the arguments ${spec.oneOf.join(' ')} is required`);
    if (other !== undefined) fail(`argument ${other}: not allowed with argument ${given ?? ''}`);
  }
  if (extras.length) fail(`unrecognized arguments: ${extras.join(' ')}`);
  return new Args(values);
}
