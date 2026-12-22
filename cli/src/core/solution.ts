/** `import` and `compare`: the model files and solutions unpacked in the repo (`pac solution unpack`
 * XML layout), offline. The unpacked solutions are read only; the model is never reduced. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Args, OptionSpec, PositionalSpec } from './args.ts';
import type { Command } from './command.ts';
import { unifiedDiff } from './difflib.ts';
import { OperationError } from './errors.ts';
import { isDir, isFile, isInside, plainPath, resolvePath, writeText } from './files.ts';
import { bold, commandLine, green, grey, print, printError, printStatus, red, yellow } from './output.ts';
import { PyError, sortBy, splitLines, strip } from './python.ts';
import type { Report } from './report.ts';
import { readXml } from './xml.ts';
import type { XmlElement } from './xml.ts';

/** A solution the tool cannot read consistently. */
export class SolutionError extends OperationError {}

export function xmlRoot(file: string): XmlElement {
  try {
    return readXml(file);
  } catch (error) {
    if (error instanceof PyError && error.kind === 'ParseError') throw new SolutionError(error.message);
    throw error;
  }
}

/** The root and the manifest of Other/Solution.xml, which every unpacked solution has. */
export function solutionManifest(dir: string): { root: XmlElement; manifest: XmlElement } {
  const file = path.join(dir, 'Other', 'Solution.xml');
  if (!isFile(file)) throw new SolutionError(`${dir}: no Other/Solution.xml — not an unpacked solution`);
  const root = xmlRoot(file);
  const manifest = root.find('SolutionManifest');
  if (!manifest) throw new SolutionError(`${dir}: no <SolutionManifest> in Other/Solution.xml — not an unpacked solution`);
  return { root, manifest };
}

export interface SolutionOptions {
  solutions: readonly string[];
  model: string;
  /** Comma-separated names the command is restricted to. */
  only?: string | undefined;
  detailedExitCode: boolean;
}

export interface ImportOptions extends SolutionOptions {
  write: boolean;
  diff: boolean;
}

/** `before` is null for a new file, equal to `after` when nothing changes. */
export interface FileChange {
  file: string;
  before: string | null;
  after: string;
}

export interface Built {
  changes: FileChange[];
  /** `[where, what]`: only in the model, never removed. */
  kept: [string, string][];
  /** `[where, why]`: in the solution, but not imported. */
  skipped: [string, string][];
}

export interface Comparison {
  onlySolution: string[];
  onlyModel: string[];
  differs: string[];
  /** Informational: values of the solution the model doesn't declare. */
  undeclared: string[];
  /** Informational: what cannot be described or compared. */
  skipped: string[];
}

/** What a domain gives to `import` and `compare`. */
export interface SolutionTool {
  domain: string;
  metaFile: string;
  validate: (modelDir: string) => Report;
  /** Reads the solutions and the model. */
  build: (options: ImportOptions, modelDir: string) => Built;
  compare: (options: SolutionOptions, modelDir: string) => Comparison;
  /** The option that restricts the command: `--tables`, `--roles`. */
  filter: { flag: string; help: string };
  help: { import: string; compare: string };
  words: {
    /** `The <result> would be invalid`. */
    result: string;
    /** `In the solution but <unread> (skipped)`. */
    unread: string;
    /** Title of the components that are not compared. */
    notCompared: string;
    /** `describe the same <components>`. */
    components: string;
  };
}

export const splitNames = (value: string | undefined): string[] | null =>
  value ? value.split(',').map(strip).filter(Boolean) : null;

/** Leading comment block of a YAML file (kept when the file is rewritten). */
export function headerOf(text: string): string {
  const lines: string[] = [];
  for (const line of text.split(/(?<=\n)/)) {
    if (!line.startsWith('#') && !(lines.length && !strip(line))) break;
    lines.push(line);
  }
  while (lines.length && !strip(lines.at(-1) ?? '')) lines.pop();
  return lines.join('');
}

/** Validates the model as it would be after the write, in a scratch copy. */
function validateResult(tool: SolutionTool, modelDir: string, changes: readonly FileChange[]): Report {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dvac-'));
  try {
    const copy = path.join(scratch, tool.domain);
    if (isDir(modelDir)) fs.cpSync(modelDir, copy, { recursive: true, dereference: true });
    for (const { file, after } of changes) writeText(path.join(copy, path.relative(modelDir, file)), after);
    return tool.validate(copy);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function showDiff(before: string, after: string): void {
  for (const line of unifiedDiff(splitLines(before), splitLines(after), 2)) {
    const colour = line.startsWith('+') ? green : line.startsWith('-') ? red : grey;
    print(`    ${colour(line)}`);
  }
}

/** Prints the files (paths relative to the model folder) and returns how many would be written. */
function report(tool: SolutionTool, { changes, kept, skipped }: Built, modelDir: string, diff: boolean): number {
  const base = resolvePath(modelDir);
  const display = (file: string): string => {
    const resolved = resolvePath(file);
    return isInside(resolved, base) ? path.relative(base, resolved).replaceAll(path.sep, '/') : file;
  };
  let pending = 0;
  for (const { file, before, after } of sortBy(changes, (c) => c.file)) {
    if (before === after) {
      print(grey(`= ${display(file)}`));
      continue;
    }
    pending++;
    print(before === null ? green(`+ ${display(file)}`) : yellow(`~ ${display(file)}`));
    if (before !== null && diff) showDiff(before, after);
  }
  const list = (title: string, items: readonly [string, string][]): void => {
    if (!items.length) return;
    print(bold(`\n${title}:`));
    for (const [where, what] of items) print(`  · ${where}: ${what}`);
  };
  list('Only in the model (kept)', kept);
  list(`In the solution but ${tool.words.unread} (skipped)`, skipped);
  return pending;
}

/** Unpacked solutions are read only: refuses a write target inside one. True when refused. */
function refuseInsideSolution(targets: readonly string[], solutions: readonly string[]): boolean {
  for (const target of targets) {
    const resolved = resolvePath(target);
    const folder = solutions
      .map(resolvePath)
      .find((d) => isFile(path.join(d, 'Other', 'Solution.xml')) && isInside(resolved, d));
    if (folder === undefined) continue;
    printStatus('refused', {
      reason: `${target} is inside the unpacked solution ${folder} — an unpacked solution is read only`,
      fix: 'pass a --model folder outside every unpacked solution',
    });
    return true;
  }
  return false;
}

/** The import of the same solutions, every path absolute. */
function importCommand(tool: SolutionTool, options: SolutionOptions, write: boolean): string {
  return commandLine(
    tool.domain, 'import', ...options.solutions.map(resolvePath), '--model', resolvePath(options.model),
    ...(options.only ? [tool.filter.flag, options.only] : []), ...(write ? ['--write'] : []),
  );
}

function invalidModel(tool: SolutionTool, errors: readonly string[]): string {
  return `the model is invalid (${errors.length} error(s): ${errors[0] ?? ''}) — run validate with dvac-${tool.domain}`;
}

function importSolutions(tool: SolutionTool, options: ImportOptions): number {
  const { domain, words } = tool;
  const modelDir = plainPath(options.model);
  if (refuseInsideSolution([modelDir], options.solutions)) return 1;
  let built: Built;
  try {
    built = tool.build(options, modelDir);
  } catch (error) {
    let reason = error instanceof SolutionError ? error.message : null;
    if (error instanceof PyError && ['AttributeError', 'KeyError', 'TypeError', 'ValueError'].includes(error.kind)) {
      // A value of the wrong type in the model: the validation says which one.
      const errors = isFile(path.join(modelDir, tool.metaFile)) ? tool.validate(modelDir).errors : [];
      if (errors.length) reason = invalidModel(tool, errors);
    }
    if (reason === null) throw error;
    printStatus('error', { reason, fix: 'fix what the reason names, then run the import again' });
    return 1;
  }
  const { changes } = built;
  if (refuseInsideSolution(changes.map((c) => c.file), options.solutions)) return 1;
  const pending = report(tool, built, modelDir, options.diff);
  const { errors, warnings } = validateResult(tool, modelDir, changes);
  for (const w of warnings) print(yellow('  ⚠ ') + w);
  if (errors.length) {
    for (const e of errors) printError(red('  ✗ ') + e);
    printError(red(`\nThe ${words.result} would be invalid (${errors.length} error(s)) — nothing written.`));
    printStatus('error', {
      reason: `the ${words.result} would be invalid — nothing written`,
      fix: 'fix the errors listed above, then run the import again',
    });
    return 1;
  }
  if (!pending) {
    print(green('\nThe model already matches the solution.'));
    printStatus('no-changes');
    return 0;
  }
  if (!options.write) {
    print(bold(`\n${pending} file(s) to write — review, then run again with --write.`));
    printStatus('changes-pending', { next: importCommand(tool, options, true) });
    return options.detailedExitCode ? 2 : 0;
  }
  for (const { file, before, after } of changes) if (before !== after) writeText(file, after);
  print(green(`\nWritten: ${pending} file(s). Next: plan.`));
  printStatus('written', { next: commandLine(domain, 'plan', resolvePath(modelDir)) });
  return 0;
}

function printComparison(tool: SolutionTool, c: Comparison): void {
  const section = (title: string, mark: string, items: readonly string[], colour: (text: string) => string): void => {
    if (!items.length) return;
    print(bold(`${title}:`));
    for (const line of items) print(colour(`  ${mark} ${line}`));
    print();
  };
  section('Only in the solution', '+', c.onlySolution, green);
  section('Only in the model', '-', c.onlyModel, red);
  section('Differs', '~', c.differs, yellow);
  section('In the solution, not declared in the model (informational)', '·', c.undeclared, grey);
  section(`${tool.words.notCompared} (informational)`, '!', c.skipped, grey);
}

/** Writes nothing. */
function compareSolutions(tool: SolutionTool, options: SolutionOptions): number {
  const modelDir = plainPath(options.model);
  let comparison: Comparison;
  try {
    if (!isFile(path.join(modelDir, tool.metaFile))) {
      throw new SolutionError(`no ${tool.metaFile} in ${modelDir} — there is no model to compare (run import)`);
    }
    const { errors } = tool.validate(modelDir);
    if (errors.length) throw new SolutionError(invalidModel(tool, errors));
    comparison = tool.compare(options, modelDir);
  } catch (error) {
    if (!(error instanceof SolutionError)) throw error;
    printStatus('error', { reason: error.message, fix: 'fix what the reason names, then run compare again' });
    return 1;
  }
  printComparison(tool, comparison);
  const drift = comparison.onlySolution.length + comparison.onlyModel.length + comparison.differs.length;
  if (!drift) {
    print(green(`The model and the solution describe the same ${tool.words.components}.`));
    printStatus('in-sync');
    return 0;
  }
  printStatus('drift', {
    reason: `${drift} difference(s) between the model and the solution`,
    fix:
      'to align the model on the solution, review the import below; to align the solution on the model, plan and ' +
      `apply with dvac-${tool.domain}, then export and unpack again (dataverse:dv-solution) — never edit the unpacked solution`,
    next: importCommand(tool, options, false),
  });
  return options.detailedExitCode ? 2 : 0;
}

export function solutionCommands(tool: SolutionTool): Record<'import' | 'compare', Command> {
  const folder = `dataverse/${tool.domain}`;
  const positionals: PositionalSpec[] = [
    { name: 'solutions', count: 'many', help: 'unpacked solution folder(s) (holding Other/Solution.xml)' },
  ];
  const options = (pending: string): OptionSpec[] => [
    { flag: '--model', type: 'text', default: folder, help: `model dir (default: ${folder})` },
    { ...tool.filter, type: 'text' },
    { flag: '--detailed-exitcode', help: `CI: exit 2 when ${pending} (default: 0)` },
  ];
  const read = (args: Args): SolutionOptions => ({
    solutions: args.list('solutions'), model: args.text('model') ?? '', only: args.text(tool.filter.flag.slice(2)),
    detailedExitCode: args.flag('detailed-exitcode'),
  });
  return {
    import: {
      spec: {
        help: tool.help.import,
        positionals,
        options: [
          ...options('files would change'),
          { flag: '--write', help: 'write the new and changed files' },
          { flag: '--no-diff', help: 'list the files without their diff' },
        ],
      },
      run: (args) => importSolutions(tool, { ...read(args), write: args.flag('write'), diff: !args.flag('no-diff') }),
      footer: true,
    },
    compare: {
      spec: { help: tool.help.compare, positionals, options: options('the model and the solution differ') },
      run: (args) => compareSolutions(tool, read(args)),
      footer: true,
    },
  };
}
