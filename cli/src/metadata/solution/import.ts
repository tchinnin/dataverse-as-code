/** `import`: aligns the model files with unpacked solutions. Diff first, never reduces the model. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { unifiedDiff } from '../../core/difflib.ts';
import { isDir, isFile, isInside, plainPath, readText, resolvePath, writeText } from '../../core/files.ts';
import { bold, commandLine, green, grey, print, printError, printStatus, red, yellow } from '../../core/output.ts';
import {
  PyError, deepCopy, dict, entries, equal, get, has, isDict, item, lower, sortBy, sortText, splitLines, str, strip,
  truthy,
} from '../../core/python.ts';
import type { Dict, Value } from '../../core/python.ts';
import type { Report } from '../../core/report.ts';
import { dumpYaml } from '../../core/yaml/dump.ts';
import { loadYaml } from '../../core/yaml/load.ts';
import {
  CHOICES_FILE, EXT, LOCALE_LCID, META_FILE, TABLES_DIR, loadYamlFile, localizeModel, tableFiles,
} from '../model.ts';
import { validateModel } from '../validate.ts';
import { Builder } from './builder.ts';
import { SolutionError, byName, mergeSolutions, readSolution } from './read.ts';
import type { Solution } from './read.ts';

export interface SolutionOptions {
  solutions: readonly string[];
  model: string;
  tables?: string | undefined;
  detailedExitCode: boolean;
}

export interface ImportOptions extends SolutionOptions {
  write: boolean;
  diff: boolean;
}

/** `before` is null for a new file, equal to `after` when nothing changes. */
interface FileChange {
  file: string;
  before: string | null;
  after: string;
}

interface Built {
  changes: FileChange[];
  builder: Builder;
}

export const splitNames = (value: string | undefined): string[] | null =>
  value ? value.split(',').map(strip).filter(Boolean) : null;

/** Lowercase names of a `--tables` filter, null without one. */
export const wantedTables = (value: string | undefined): Set<string> | null => {
  const names = splitNames(value);
  return names?.length ? new Set(names.map((n) => n.toLowerCase())) : null;
};

// ------------------------------------------------------------------------- //
// Files
// ------------------------------------------------------------------------- //
const dump = (doc: Value, header: string): string => header + dumpYaml(doc, { handwritten: true });

/** Leading comment block of a YAML file (kept when the file is rewritten). */
function headerOf(text: string): string {
  const lines: string[] = [];
  for (const line of text.split(/(?<=\n)/)) {
    if (!line.startsWith('#') && !(lines.length && !strip(line))) break;
    lines.push(line);
  }
  while (lines.length && !strip(lines.at(-1) ?? '')) lines.pop();
  return lines.join('');
}

/** The yaml-language-server line of an existing file of the same kind, if any. */
function schemaDirective(files: readonly string[], schema: string): string {
  for (const file of files) {
    if (!isFile(file)) continue;
    const line = splitLines(readText(file)).find((l) => l.startsWith('# yaml-language-server:') && l.includes(schema));
    if (line !== undefined) return `${line}\n`;
  }
  return '';
}

/** Whether a YAML text describes the same data as a document (labels compared localized). */
function sameData(text: string, doc: Dict, meta: Value): boolean {
  const [a, b] = [deepCopy(loadYaml(text)), deepCopy(doc)];
  if (has(a, 'columns')) for (const table of [a, b]) localizeModel(meta, new Map(), [table as Dict]);
  else if (has(a, 'choices')) {
    for (const file of [a, b]) localizeModel(meta, new Map(entries(get(file, 'choices'))), []);
  }
  return equal(a, b);
}

function fileChange(file: string, doc: Dict, meta: Value, schema: string, siblings: readonly string[]): FileChange {
  if (!isFile(file)) return { file, before: null, after: dump(doc, schemaDirective(siblings, schema)) };
  const before = readText(file);
  return { file, before, after: sameData(before, doc, meta) ? before : dump(doc, headerOf(before)) };
}

// ------------------------------------------------------------------------- //
// Alignment
// ------------------------------------------------------------------------- //
function newMeta(first: Solution): Dict {
  const locale = Object.keys(LOCALE_LCID).find((l) => LOCALE_LCID[l] === first.lcid);
  if (locale === undefined) {
    throw new SolutionError(
      `base language ${first.lcid} is not one the format supports (${sortText(Object.keys(LOCALE_LCID)).join(', ')})`,
    );
  }
  const meta = dict({
    version: '1.0', publisher: dict({ prefix: first.prefix, solution: first.uniqueName }), locale,
  });
  if (first.languages.length > 1) {
    meta.set('languages', [first.lcid, ...first.languages.filter((l) => l !== first.lcid)]);
  }
  return meta;
}

function build(options: ImportOptions, modelDir: string): Built {
  const solutions = options.solutions.map(readSolution);
  const metaFile = path.join(modelDir, META_FILE);
  const choicesFile = path.join(modelDir, CHOICES_FILE);
  const existingMeta = isFile(metaFile) ? loadYamlFile(metaFile) : null;
  const first = solutions[0];
  if (first === undefined) throw new SolutionError('no unpacked solution given');
  const meta = truthy(existingMeta) ? existingMeta : newMeta(first);
  const choicesDoc = isFile(choicesFile) ? loadYamlFile(choicesFile) : null;
  const existingChoices = entries(truthy(choicesDoc) ? get(choicesDoc, 'choices') : null);
  const existingTables = new Map<string, { file: string; doc: Dict }>();
  for (const file of tableFiles(modelDir)) {
    const doc = loadYamlFile(file);
    if (isDict(doc) && truthy(get(doc, 'key'))) existingTables.set(lower(get(doc, 'key')), { file, doc });
  }

  const merged = mergeSolutions(solutions);
  const builder = new Builder(meta, {
    tables: new Map([...existingTables].map(([k, { doc }]) => [k, doc])),
    choices: new Map(existingChoices.map(([k, v]) => [lower(k), v])),
  });
  const wanted = wantedTables(options.tables);
  const isWanted = (name: string): boolean => wanted === null || wanted.has(name.toLowerCase());
  const modelKeys = new Map([...merged.tables.keys()].filter((k) => builder.owned(k)).map((k) => [k.toLowerCase(), k]));
  for (const [k, { doc }] of existingTables) modelKeys.set(k, str(get(doc, 'key')));

  const changes: FileChange[] = [];
  if (existingMeta === null) {
    changes.push({ file: metaFile, before: null, after: dump(meta, schemaDirective([choicesFile], 'meta.schema.json')) });
  }

  // Choices: only those owned by the publisher.
  const choices: Dict = new Map();
  for (const [name, spec] of byName(merged.choices)) {
    if (!builder.owned(name)) builder.skipped.push([`choice ${name}`, 'not prefixed with the publisher prefix']);
    else {
      const existingName = existingChoices.find(([k]) => lower(k) === name.toLowerCase())?.[0] ?? name;
      choices.set(existingName, builder.choice(name, spec));
    }
  }
  if (choices.size && wanted === null) {
    const doc = dict({ choices: builder.ordered(choices, new Map(existingChoices), 'choices', 'choice') });
    changes.push(fileChange(choicesFile, doc, meta, 'choices.schema.json', [choicesFile]));
  }

  // Tables.
  const bare = new Set(solutions.flatMap((s) => s.noMetadata).filter((n) => !merged.tables.has(n)));
  for (const [key] of byName(new Map([...bare].map((n) => [n, null])))) {
    if (builder.owned(key) && isWanted(key)) {
      builder.skipped.push([`table ${key}`, 'the solution holds no metadata for it (forms or views only)']);
    }
  }
  for (const [key, raw] of byName(merged.tables)) {
    if (!builder.owned(key)) {
      builder.skipped.push([`table ${key}`, 'not prefixed with the publisher prefix (standard table)']);
      continue;
    }
    if (!isWanted(key)) continue;
    const doc = builder.table(key, raw, merged, modelKeys);
    const file = existingTables.get(key.toLowerCase())?.file ?? path.join(modelDir, TABLES_DIR, `${key}${EXT}`);
    changes.push(fileChange(file, doc, meta, 'table.schema.json', tableFiles(modelDir)));
  }
  const inSolution = new Set([...merged.tables.keys()].map((k) => k.toLowerCase()));
  for (const [key, { doc }] of sortBy(existingTables, ([k]) => k)) {
    if (!inSolution.has(key) && isWanted(key)) {
      builder.kept.push([`table ${str(item(doc, 'key'))}`, 'not in the solution — file left as is']);
    }
  }
  return { changes, builder };
}

/** Validates the model as it would be after the write, in a scratch copy. */
function validateResult(modelDir: string, changes: readonly FileChange[]): Report {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dvac-'));
  try {
    const copy = path.join(scratch, 'metadata');
    if (isDir(modelDir)) fs.cpSync(modelDir, copy, { recursive: true, dereference: true });
    for (const { file, after } of changes) writeText(path.join(copy, path.relative(modelDir, file)), after);
    return validateModel(copy);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------------- //
// Report
// ------------------------------------------------------------------------- //
function showDiff(before: string, after: string): void {
  for (const line of unifiedDiff(splitLines(before), splitLines(after), 2)) {
    const colour = line.startsWith('+') ? green : line.startsWith('-') ? red : grey;
    print(`    ${colour(line)}`);
  }
}

/** Prints the files (paths relative to the model folder) and returns how many would be written. */
function report({ changes, builder }: Built, modelDir: string, diff: boolean): number {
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
  list('Only in the model (kept)', builder.kept);
  list('In the solution but not describable by the format (skipped)', builder.skipped);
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
export function importCommand(options: SolutionOptions, write: boolean): string {
  return commandLine(
    'metadata', 'import', ...options.solutions.map(resolvePath), '--model', resolvePath(options.model),
    ...(options.tables ? ['--tables', options.tables] : []), ...(write ? ['--write'] : []),
  );
}

export function importSolutions(options: ImportOptions): number {
  const modelDir = plainPath(options.model);
  if (refuseInsideSolution([modelDir], options.solutions)) return 1;
  let built: Built;
  try {
    built = build(options, modelDir);
  } catch (error) {
    let reason = error instanceof SolutionError ? error.message : null;
    if (error instanceof PyError && ['AttributeError', 'KeyError', 'TypeError', 'ValueError'].includes(error.kind)) {
      // A value of the wrong type in the model: the validation says which one.
      const errors = isFile(path.join(modelDir, META_FILE)) ? validateModel(modelDir).errors : [];
      if (errors.length) {
        reason = `the model is invalid (${errors.length} error(s): ${errors[0] ?? ''}) — run validate with dvac-metadata`;
      }
    }
    if (reason === null) throw error;
    printStatus('error', { reason, fix: 'fix what the reason names, then run the import again' });
    return 1;
  }
  const { changes } = built;
  if (refuseInsideSolution(changes.map((c) => c.file), options.solutions)) return 1;
  const pending = report(built, modelDir, options.diff);
  const { errors, warnings } = validateResult(modelDir, changes);
  for (const w of warnings) print(yellow('  ⚠ ') + w);
  if (errors.length) {
    for (const e of errors) printError(red('  ✗ ') + e);
    printError(red(`\nThe aligned model would be invalid (${errors.length} error(s)) — nothing written.`));
    printStatus('error', {
      reason: 'the aligned model would be invalid — nothing written',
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
    printStatus('changes-pending', { next: importCommand(options, true) });
    return options.detailedExitCode ? 2 : 0;
  }
  for (const { file, before, after } of changes) if (before !== after) writeText(file, after);
  print(green(`\nWritten: ${pending} file(s). Next: plan.`));
  printStatus('written', { next: commandLine('metadata', 'plan', resolvePath(modelDir)) });
  return 0;
}

