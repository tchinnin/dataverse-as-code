/** The metadata model: `*.dv.metadata.yaml` files, their vocabulary and their languages. */
import * as path from 'node:path';
import { isDir, isFile, listFiles, readText, resolvePath, withParents } from '../core/files.ts';
import {
  elements, entries, equal, get, has, isDict, item, lower, setItem, str, toInt, truthy,
} from '../core/python.ts';
import type { Dict, Value } from '../core/python.ts';
import { loadYaml } from '../core/yaml/load.ts';
import { expandCascade } from './cascade.ts';
import { normaliseFormula } from './formula.ts';

export const EXT = '.dv.metadata.yaml';
export const META_FILE = `_meta${EXT}`;
export const CHOICES_FILE = `choices${EXT}`;
export const TABLES_DIR = 'tables';
export const PLAN_DIR = '.dv-metadata';

export const LOCALE_LCID: Record<string, number> = { en: 1033, fr: 1036, es: 3082, de: 1031, it: 1040, pt: 2070, nl: 1043 };
/** Labels of a boolean column by base language: [true, false]. */
export const BOOL_LABELS: Record<number, [string, string]> = {
  1033: ['Yes', 'No'], 1036: ['Oui', 'Non'], 3082: ['Sí', 'No'], 1031: ['Ja', 'Nein'], 1040: ['Sì', 'No'],
  2070: ['Sim', 'Não'], 1043: ['Ja', 'Nee'],
};

export const STRING_TYPES = ['text', 'email', 'url', 'phone', 'autonumber'];
export const NUMERIC_TYPES = ['integer', 'decimal', 'money'];
export const CHOICE_TYPES = ['choice', 'multichoice'];
/** Localizable fields: a string (base language) or a map {LCID: text}. */
export const LABEL_FIELDS = ['label', 'label_plural', 'description', 'true_label', 'false_label'];
/** Kind of a computed column by SourceType. */
export const SOURCE_NAMES: Record<number, string> = { 1: 'calculated', 2: 'rollup', 3: 'formula' };

export interface Model {
  meta: Value;
  choices: Dict;
  tables: Dict[];
}

export const loadYamlFile = (file: string): Value => loadYaml(readText(file), file);

/** The folder holding _meta.dv.metadata.yaml, for a folder or a file in the model. */
export function findModelDir(start: string): string | null {
  const resolved = resolvePath(start);
  const from = isFile(resolved) ? path.dirname(resolved) : resolved;
  return withParents(from).slice(0, 4).find((dir) => isFile(path.join(dir, META_FILE))) ?? null;
}

export const tableFiles = (modelDir: string): string[] => listFiles(path.join(modelDir, TABLES_DIR), EXT);

export function loadModel(modelDir: string): Model {
  const loaded = loadYamlFile(path.join(modelDir, META_FILE));
  const meta = truthy(loaded) ? loaded : new Map();
  let choices: Dict = new Map();
  const choicesFile = path.join(modelDir, CHOICES_FILE);
  if (isFile(choicesFile)) {
    const data = loadYamlFile(choicesFile);
    const value = truthy(data) ? get(data, 'choices') : null;
    if (truthy(value)) choices = value as Dict;
  }
  const tables = tableFiles(modelDir).map(loadYamlFile).filter(isDict);
  localizeModel(meta, choices, tables);
  return { meta, choices, tables };
}

export const modelExists = (modelDir: string): boolean => isDir(modelDir) && isFile(path.join(modelDir, META_FILE));

/** Publisher prefix, and the schema-name prefix that scopes '? unmanaged' reporting. */
export function prefixes(meta: Value): [string, string] {
  const publisher = get(meta, 'publisher');
  const text = (key: string): string => {
    const value = truthy(publisher) ? get(publisher, key) : null;
    return truthy(value) ? lower(value) : '';
  };
  const prefix = text('prefix');
  return [prefix, text('scope') || `${prefix}_`];
}

export const solutionName = (meta: Value): string => str(item(item(meta, 'publisher'), 'solution'));

// ------------------------------------------------------------------------- //
// Languages
// ------------------------------------------------------------------------- //
export function modelLcid(meta: Value): number {
  const locale = get(meta, 'locale');
  const code = truthy(locale) ? lower(locale) : 'en';
  return (Object.hasOwn(LOCALE_LCID, code) ? LOCALE_LCID[code] : undefined) ?? 1033;
}

/** Base LCID first, then the extra languages declared in _meta. */
export function modelLanguages(meta: Value): number[] {
  const base = modelLcid(meta);
  return [base, ...elements(get(meta, 'languages')).map((l) => Number(toInt(l))).filter((l) => l !== base)];
}

/** Localizable value → {LCID: text}. A plain string is the base language. */
export function localized(value: Value | undefined, base: number): Dict | null {
  if (value === null || value === undefined) return null;
  if (!isDict(value)) return new Map([[base, str(value)]]);
  const out: Dict = new Map();
  for (const [k, v] of value) setItem(out, toInt(k), str(v));
  return out;
}

/** Base-language text of a localizable value (for naming rules and display). */
export function baseText(value: Value | undefined, base: number): string {
  const texts = localized(value, base) ?? new Map<number, string>();
  return str(texts.get(base) || (texts.values().next().value ?? ''));
}

/** [before, after] restricted to the declared languages that differ, or null. */
export function labelChange(have: Value | undefined, want: Value | undefined, base: number): [Dict, Dict] | null {
  const before = localized(have, base) ?? new Map<number, string>();
  const diff: Dict = new Map([...(localized(want, base) ?? new Map<number, string>())].filter(([l, t]) => !equal(get(before, l), t)));
  if (!diff.size) return null;
  return [new Map([...diff.keys()].map((l) => [l, get(before, l)])), diff];
}

/** Every mapping of a model that holds localizable fields. */
function* labelled(choices: Dict, tables: readonly Dict[]): Generator<Value> {
  for (const spec of choices.values()) {
    yield spec;
    yield* elements(get(spec, 'options'));
  }
  for (const t of tables) {
    yield t;
    for (const [, col] of entries(get(t, 'columns'))) if (truthy(col)) yield col;
    yield* elements(get(t, 'keys'));
  }
}

/** Normalises every localizable field of a loaded model to {LCID: text}, in place. */
export function localizeModel(meta: Value, choices: Dict, tables: readonly Dict[]): void {
  const base = modelLcid(meta);
  for (const d of labelled(choices, tables)) {
    for (const f of LABEL_FIELDS) {
      if (has(d, f) && get(d, f) !== null) (d as Dict).set(f, localized(get(d, f), base));
    }
  }
}

/** Every LCID the model writes: base, declared languages, and keys used in labels. */
export function usedLanguages(model: Model): Set<number> {
  const languages = new Set(modelLanguages(model.meta));
  for (const d of labelled(model.choices, model.tables)) {
    for (const f of LABEL_FIELDS) {
      const value = get(d, f);
      if (isDict(value)) for (const l of value.keys()) languages.add(l as number);
    }
  }
  return languages;
}

// ------------------------------------------------------------------------- //
// Columns
// ------------------------------------------------------------------------- //
/** The type whose attributes and payload apply: result_type for a formula column. */
export const effectiveType = (col: Value): Value => get(col, get(col, 'type') === 'formula' ? 'result_type' : 'type');

export function requiredLevel(col: Value): Value {
  const level = get(col, 'required_level');
  return truthy(level) ? level : truthy(get(col, 'required')) ? 'required' : 'none';
}

const FORMULA_FIELDS = ['description', 'auditing', 'searchable', 'max_length', 'min', 'max', 'precision'];
const COLUMN_FIELDS = [
  'description', 'auditing', 'searchable', 'max_length', 'min', 'max', 'precision', 'precision_source', 'format',
  'default', 'max_size_kb', 'true_label', 'false_label', 'primary_image',
];

/** Model column → the fields this tool manages for it. */
export function desiredColumn(col: Value): Dict {
  const out: Dict = new Map();
  const copy = (fields: readonly string[]): void => {
    for (const f of fields) if (has(col, f)) out.set(f, get(col, f));
  };
  const declared = item(col, 'type');
  const isFormula = declared === 'formula';
  let type = isFormula ? item(col, 'result_type') : declared;
  if (type === 'datetime' && get(col, 'behavior') === 'dateonly') type = 'date';
  if (isFormula) {
    // Dataverse computes the value: no requirement level, no default.
    out.set('type', 'formula').set('result_type', type).set('formula', normaliseFormula(item(col, 'formula')));
    out.set('label', item(col, 'label'));
    copy(FORMULA_FIELDS);
  } else {
    out.set('type', type).set('label', item(col, 'label')).set('required_level', requiredLevel(col));
    copy(COLUMN_FIELDS);
  }
  if (type === 'datetime') copy(['behavior', 'display']);
  if (isFormula ? type === 'choice' : CHOICE_TYPES.includes(str(type))) out.set('choice', lower(item(col, 'choice')));
  if (!isFormula && type === 'lookup') {
    out.set('target', lower(item(col, 'target')));
    out.set('cascade', expandCascade(item(col, 'cascade')));
  }
  return out;
}

export type ColumnKind = 'lookup' | 'formula' | 'column';
export function columnKind(col: Value): ColumnKind {
  const type = item(col, 'type');
  return type === 'lookup' || type === 'formula' ? type : 'column';
}

/** Schema Name of the primary column of a valid table. */
export function primaryColumn(columns: Value): string {
  for (const [name, col] of entries(columns)) if (truthy(col) && truthy(get(col, 'primary'))) return str(name);
  throw new Error('no primary column');
}

