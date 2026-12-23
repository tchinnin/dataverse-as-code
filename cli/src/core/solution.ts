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
  /** Comma-separated names the command is restricted to. */
  only?: string | undefined;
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

/** The model and the solutions of one run. */
export interface SolutionRun {
  solutions: readonly string[];
  /** The folder the names of the files are relative to. */
  base: string;
  /** The options to repeat on another import. */
  options: readonly string[];
  /** Every place the import may write in, once the changes are known or before. */
  targets: (changes: readonly FileChange[]) => string[];
  /** The errors of the model as it is. */
  errors: () => readonly string[];
  /** Reads the solutions and the model. */
  build: () => Built;
  /** Validates the model as it would be after the write. */
  validateResult: (changes: readonly FileChange[]) => Report;
  compare: () => Comparison;
}

/** What a domain gives to `import` and `compare`. */
export interface SolutionTool {
  domain: string;
  /** The run that the arguments describe. */
  open: (args: Args) => SolutionRun;
  /** Options of both commands, and those of import only. */
  options: readonly OptionSpec[];
  importOptions?: readonly OptionSpec[];
  /** Whether the footer of a failure asks to run the command again; else it follows the message. */
  runAgain: boolean;
  help: { import: string; compare: string };
  words: {
    /** What the model is called: `the <model>`, and its verb. */
    model: string;
    matches: string;
    /** Same, in a sentence that has already named it. */
    it: string;
    /** `The <result> would be invalid`. */
    result: string;
    /** `In the solution but <unread> (skipped)`. */
    unread: string;
    /** Title of the components that are not compared. */
    notCompared: string;
    /** What compare never looks at. */
    limits?: string;
    /** `describe the same <components>`. */
    components: string;
    /** Where the files may be written, when an unpacked solution is refused. */
    outside: string;
  };
}

/** What a domain whose model is one folder gives to `import` and `compare`. */
export interface FolderSolutionTool {
  domain: string;
  metaFile: string;
  validate: (modelDir: string) => Report;
  build: (options: SolutionOptions, modelDir: string) => Built;
  compare: (options: SolutionOptions, modelDir: string) => Comparison;
  /** The option that restricts the command: `--tables`, `--roles`. */
  filter: { flag: string; help: string };
  help: SolutionTool['help'];
  words: Pick<SolutionTool['words'], 'result' | 'unread' | 'notCompared' | 'components'>;
}

export function folderSolutionTool(format: FolderSolutionTool): SolutionTool {
  const { domain, metaFile, filter } = format;
  const folder = `dataverse/${domain}`;
  return {
    domain,
    help: format.help,
    options: [
      { flag: '--model', type: 'text', default: folder, help: `model dir (default: ${folder})` }, { ...filter, type: 'text' },
    ],
    runAgain: true,
    words: {
      model: 'model', matches: 'matches', it: 'model', outside: 'pass a --model folder outside every unpacked solution', ...format.words,
    },
    open: (args) => {
      const model = args.text('model') ?? '';
      const options = { solutions: args.list('solutions'), only: args.text(filter.flag.slice(2)) };
      const base = plainPath(model);
      const errors = (): readonly string[] => (isFile(path.join(base, metaFile)) ? format.validate(base).errors : []);
      return {
        solutions: options.solutions,
        base,
        options: ['--model', resolvePath(model), ...(options.only ? [filter.flag, options.only] : [])],
        targets: (changes) => [base, ...changes.map((c) => c.file)],
        errors,
        build: () => format.build(options, base),
        validateResult: (changes) => validateCopy(format, base, changes),
        compare: () => {
          if (!isFile(path.join(base, metaFile))) {
            throw new SolutionError(`no ${metaFile} in ${base} — there is no model to compare (run import)`);
          }
          const found = errors();
          if (found.length) throw new SolutionError(invalidModel(domain, found));
          return format.compare(options, base);
        },
      };
    },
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
function validateCopy(tool: FolderSolutionTool, modelDir: string, changes: readonly FileChange[]): Report {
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

/** Prints the files (paths relative to a folder) and returns how many would be written. */
function report(tool: SolutionTool, { changes, kept, skipped }: Built, folder: string, diff: boolean): number {
  const base = resolvePath(folder);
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

/** The unpacked solution (it holds Other/Solution.xml) that a path is in. */
export function solutionFolderOf(file: string, solutions: readonly string[]): string | undefined {
  const resolved = resolvePath(file);
  return solutions.map(resolvePath).find((d) => isFile(path.join(d, 'Other', 'Solution.xml')) && isInside(resolved, d));
}

/** Unpacked solutions are read only: refuses a write target inside one. True when refused. */
function refuseInsideSolution(targets: readonly string[], solutions: readonly string[], fix: string): boolean {
  for (const target of targets) {
    const folder = solutionFolderOf(target, solutions);
    if (folder === undefined) continue;
    printStatus('refused', {
      reason: `${target} is inside the unpacked solution ${folder} — an unpacked solution is read only`,
      fix,
    });
    return true;
  }
  return false;
}

interface ImportOptions {
  write: boolean;
  diff: boolean;
  detailedExitCode: boolean;
}

/** The import of the same solutions, every path absolute. */
const importCommand = (tool: SolutionTool, run: SolutionRun, write: boolean): string => commandLine(
  tool.domain, 'import', ...run.solutions.map(resolvePath), ...run.options, ...(write ? ['--write'] : []),
);

const invalidModel = (domain: string, errors: readonly string[]): string =>
  `the model is invalid (${errors.length} error(s): ${errors[0] ?? ''}) — run validate with dvac-${domain}`;

function importSolutions(tool: SolutionTool, run: SolutionRun, options: ImportOptions): number {
  const { domain, words } = tool;
  if (refuseInsideSolution(run.targets([]), run.solutions, words.outside)) return 1;
  let built: Built;
  try {
    built = run.build();
  } catch (error) {
    let reason = error instanceof SolutionError && tool.runAgain ? error.message : null;
    if (error instanceof PyError && ['AttributeError', 'KeyError', 'TypeError', 'ValueError'].includes(error.kind)) {
      // A value of the wrong type in the model: the validation says which one.
      const errors = run.errors();
      if (errors.length) reason = invalidModel(domain, errors);
    }
    if (reason === null) throw error;
    printStatus('error', { reason, fix: 'fix what the reason names, then run the import again' });
    return 1;
  }
  const { changes } = built;
  if (refuseInsideSolution(run.targets(changes), run.solutions, words.outside)) return 1;
  const pending = report(tool, built, run.base, options.diff);
  const { errors, warnings } = run.validateResult(changes);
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
    print(green(`\nThe ${words.model} already ${words.matches} the solution.`));
    printStatus('no-changes');
    return 0;
  }
  if (!options.write) {
    print(bold(`\n${pending} file(s) to write — review, then run again with --write.`));
    printStatus('changes-pending', { next: importCommand(tool, run, true) });
    return options.detailedExitCode ? 2 : 0;
  }
  for (const { file, before, after } of changes) if (before !== after) writeText(file, after);
  print(green(`\nWritten: ${pending} file(s). Next: plan.`));
  printStatus('written', { next: commandLine(domain, 'plan', resolvePath(run.base)) });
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
  section(`Only in the ${tool.words.model}`, '-', c.onlyModel, red);
  section('Differs', '~', c.differs, yellow);
  section(`In the solution, not declared in the ${tool.words.it} (informational)`, '·', c.undeclared, grey);
  section(`${tool.words.notCompared} (warning, never touched)`, '!', c.skipped, yellow);
}

/** Writes nothing. */
function compareSolutions(tool: SolutionTool, run: SolutionRun, detailedExitCode: boolean): number {
  const { model, it, components, limits } = tool.words;
  let comparison: Comparison;
  try {
    comparison = run.compare();
  } catch (error) {
    if (!(error instanceof SolutionError && tool.runAgain)) throw error;
    printStatus('error', { reason: error.message, fix: 'fix what the reason names, then run compare again' });
    return 1;
  }
  printComparison(tool, comparison);
  if (limits) print(grey(`Not compared (the solution does not carry it): ${limits}.`));
  const drift = comparison.onlySolution.length + comparison.onlyModel.length + comparison.differs.length;
  if (!drift) {
    print(green(`The ${model} and the solution describe the same ${components}.`));
    printStatus('in-sync');
    return 0;
  }
  printStatus('drift', {
    reason: `${drift} difference(s) between the ${model} and the solution`,
    fix:
      `to align the ${it} on the solution, review the import below; to align the solution on the ${it}, plan and ` +
      `apply with dvac-${tool.domain}, then export and unpack again (dataverse:dv-solution) — never edit the unpacked solution`,
    next: importCommand(tool, run, false),
  });
  return detailedExitCode ? 2 : 0;
}

export function solutionCommands(tool: SolutionTool): Record<'import' | 'compare', Command> {
  const positionals: PositionalSpec[] = [
    { name: 'solutions', count: 'many', help: 'unpacked solution folder(s) (holding Other/Solution.xml)' },
  ];
  const options = (pending: string): OptionSpec[] => [
    ...tool.options, { flag: '--detailed-exitcode', help: `CI: exit 2 when ${pending} (default: 0)` },
  ];
  return {
    import: {
      spec: {
        help: tool.help.import,
        positionals,
        options: [
          ...options('files would change'),
          ...tool.importOptions ?? [],
          { flag: '--write', help: 'write the new and changed files' },
          { flag: '--no-diff', help: 'list the files without their diff' },
        ],
      },
      run: (args) => importSolutions(tool, tool.open(args), {
        write: args.flag('write'), diff: !args.flag('no-diff'), detailedExitCode: args.flag('detailed-exitcode'),
      }),
      footer: true,
    },
    compare: {
      spec: { help: tool.help.compare, positionals, options: options(`the ${tool.words.it} and the solution differ`) },
      run: (args) => compareSolutions(tool, tool.open(args), args.flag('detailed-exitcode')),
      footer: true,
    },
  };
}
