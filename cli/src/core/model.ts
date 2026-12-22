/** What the models of every domain have in common: YAML files in a folder with a `_meta` file. */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ExitError } from './errors.ts';
import { isFile, readText, resolvePath, withParents } from './files.ts';
import { loads } from './json.ts';
import { printError, red } from './output.ts';
import { isDict, setItem, str } from './python.ts';
import type { Dict, Value } from './python.ts';
import type { Report } from './report.ts';
import { Schema } from './schema.ts';
import type { SchemaError } from './schema.ts';
import { loadYaml } from './yaml/load.ts';

export const loadYamlFile = (file: string): Value => loadYaml(readText(file), file);

/** The folder holding the _meta file, for a folder or a file in the model. */
export function findModelDir(start: string, metaFile: string): string | null {
  const resolved = resolvePath(start);
  const from = isFile(resolved) ? path.dirname(resolved) : resolved;
  return withParents(from).slice(0, 4).find((dir) => isFile(path.join(dir, metaFile))) ?? null;
}

/** A schema imported from its JSON file. */
export const schemaOf = (source: object): Schema => new Schema(loads(JSON.stringify(source)) as Dict);

/** YAML allows integer keys (LCIDs); JSON Schema only knows string keys. */
export function textKeys(v: Value): Value {
  if (Array.isArray(v)) return v.map(textKeys);
  if (!isDict(v)) return v;
  const out: Dict = new Map();
  for (const [k, x] of v) setItem(out, str(k), textKeys(x));
  return out;
}

/** `explain`: a clearer message for some errors, null for the others. */
export function structural(
  report: Report, data: Value, schema: Schema, where: string, explain: (error: SchemaError) => string | null = () => null,
): void {
  for (const error of schema.errors(data)) {
    report.error(where, `${explain(error) ?? error.message} (at ${error.path.join(' > ') || '(root)'})`);
  }
}

/** How to find, check and load the model of a domain. */
export interface ModelFormat<M> {
  metaFile: string;
  /** Every file of a model, `_meta` first. */
  files: (modelDir: string) => string[];
  validate: (modelDir: string) => Report;
  load: (modelDir: string) => M;
}

export interface ModelAt<M> {
  modelDir: string;
  model: M;
}

/** The valid model a path belongs to; the errors are printed and the command stops otherwise. */
export function validatedModel<M>(
  format: ModelFormat<M>, modelArg: string, hint = 'run validate and fix it first', mark = red,
): ModelAt<M> {
  const modelDir = findModelDir(modelArg, format.metaFile);
  if (modelDir === null) throw new ExitError(`ERROR: no ${format.metaFile} found at or above ${modelArg}`);
  const { errors } = format.validate(modelDir);
  if (errors.length) {
    for (const e of errors) printError(mark('  ✗ ') + e);
    throw new ExitError(`ERROR: the model is invalid (${errors.length} error(s)) — ${hint}`);
  }
  return { modelDir, model: format.load(modelDir) };
}

/** Name and content of the files that exist. */
export function hashFiles(files: readonly string[]): string {
  const hash = crypto.createHash('sha256');
  for (const file of files) if (isFile(file)) hash.update(path.basename(file)).update(fs.readFileSync(file));
  return hash.digest('hex');
}
