/** `import`: the model files aligned with unpacked solutions. */
import * as path from 'node:path';
import { isFile, readText } from '../../core/files.ts';
import { loadYamlFile } from '../../core/model.ts';
import {
  deepCopy, dict, entries, equal, get, has, isDict, item, lower, sortBy, sortText, splitLines, str, truthy,
} from '../../core/python.ts';
import type { Dict, Value } from '../../core/python.ts';
import { SolutionError, headerOf, splitNames } from '../../core/solution.ts';
import type { Built, FileChange, SolutionOptions } from '../../core/solution.ts';
import { dumpYaml } from '../../core/yaml/dump.ts';
import { loadYaml } from '../../core/yaml/load.ts';
import { CHOICES_FILE, EXT, LOCALE_LCID, META_FILE, TABLES_DIR, localizeModel, tableFiles } from '../model.ts';
import { Builder } from './builder.ts';
import { byName, mergeSolutions, readSolution } from './read.ts';
import type { Solution } from './read.ts';

/** Lowercase names of a `--tables` filter, null without one. */
export const wantedTables = (value: string | undefined): Set<string> | null => {
  const names = splitNames(value);
  return names?.length ? new Set(names.map((n) => n.toLowerCase())) : null;
};

// ------------------------------------------------------------------------- //
// Files
// ------------------------------------------------------------------------- //
const dump = (doc: Value, header: string): string => header + dumpYaml(doc, { handwritten: true });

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

export function build(options: SolutionOptions, modelDir: string): Built {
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
  const wanted = wantedTables(options.only);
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
  return { changes, kept: builder.kept, skipped: builder.skipped };
}
