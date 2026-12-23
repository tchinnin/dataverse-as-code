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
import { CHOICES_FILE, EXT, LOCALE_LCID, META_FILE, RELATIONSHIPS_FILE, TABLES_DIR, isExisting, localizeModel, tableFiles } from '../model.ts';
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

export const NOT_PREFIXED = 'not prefixed with the publisher prefix';
export const NO_METADATA = 'the solution holds no metadata for it (forms or views only)';
export const NOTHING_OWNED = 'table of Dataverse or of another publisher, without any column, key or status reason of yours';

/** An existing table without anything the model could manage. */
export const holdsNothing = (doc: Dict): boolean =>
  isExisting(doc) && !['columns', 'keys', 'status_reasons'].some((field) => truthy(get(doc, field)));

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
  const relationshipsFile = path.join(modelDir, RELATIONSHIPS_FILE);
  const relationshipsDoc = isFile(relationshipsFile) ? loadYamlFile(relationshipsFile) : null;
  const existingRelationships = entries(truthy(relationshipsDoc) ? get(relationshipsDoc, 'relationships') : null);
  const existingTables = new Map<string, { file: string; doc: Dict }>();
  for (const file of tableFiles(modelDir)) {
    const doc = loadYamlFile(file);
    if (isDict(doc) && truthy(get(doc, 'key'))) existingTables.set(lower(get(doc, 'key')), { file, doc });
  }

  const merged = mergeSolutions(solutions);
  const builder = new Builder(meta, {
    tables: new Map([...existingTables].map(([k, { doc }]) => [k, doc])),
    choices: new Map(existingChoices.map(([k, v]) => [lower(k), v])),
    relationships: new Map(existingRelationships.map(([k, v]) => [lower(k), v])),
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
    if (!builder.owned(name)) builder.skipped.push([`choice ${name}`, NOT_PREFIXED]);
    else {
      const existingName = existingChoices.find(([k]) => lower(k) === name.toLowerCase())?.[0] ?? name;
      choices.set(existingName, builder.choice(name, spec));
    }
  }
  if (choices.size && wanted === null) {
    const doc = dict({ choices: builder.ordered(choices, new Map(existingChoices), 'choices', 'choice') });
    changes.push(fileChange(choicesFile, doc, meta, 'choices.schema.json', [choicesFile]));
  }

  // Many-to-many relationships: only those owned by the publisher.
  const relationships: Dict = new Map();
  for (const [name, found] of wanted === null ? byName(merged.manyToMany) : []) {
    if (!builder.owned(name)) builder.skipped.push([`relationship ${name}`, NOT_PREFIXED]);
    else {
      const existingName = existingRelationships.find(([k]) => lower(k) === name.toLowerCase())?.[0] ?? name;
      relationships.set(existingName, builder.relationship(name, found, modelKeys));
    }
  }
  if (relationships.size || (existingRelationships.length && wanted === null)) {
    const doc = dict({ relationships: builder.ordered(relationships, new Map(existingRelationships), 'relationships', 'relationship') });
    changes.push(fileChange(relationshipsFile, doc, meta, 'relationships.schema.json', [relationshipsFile]));
  }

  // Tables.
  for (const [key] of byName(new Map(merged.noMetadata.map((n) => [n, null])))) {
    if (isWanted(key)) {
      builder.skipped.push([`table ${key}`, NO_METADATA]);
    }
  }
  for (const [key, raw] of byName(merged.tables)) {
    if (!isWanted(key)) continue;
    const doc = builder.table(key, raw, merged, modelKeys);
    if (holdsNothing(doc)) {
      builder.skipped.push([`table ${key}`, NOTHING_OWNED]);
      continue;
    }
    const file = existingTables.get(key.toLowerCase())?.file ?? path.join(modelDir, TABLES_DIR, `${key}${EXT}`);
    changes.push(fileChange(file, doc, meta, 'table.schema.json', tableFiles(modelDir)));
  }
  const inSolution = new Set([...merged.tables.keys()].map((k) => k.toLowerCase()));
  for (const [key, { doc }] of sortBy(existingTables, ([k]) => k)) {
    if (!inSolution.has(key) && isWanted(key)) {
      builder.kept.push([`table ${str(item(doc, 'key'))}`, 'not in the solution — file left as is']);
    }
  }
  for (const { table, where, what } of merged.outOfModel) {
    if (table === null ? wanted === null : isWanted(table)) builder.skipped.push([where, what]);
  }
  return { changes, kept: builder.kept, skipped: builder.skipped };
}
