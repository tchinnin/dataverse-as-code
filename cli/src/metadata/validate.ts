/** Offline validation: structure (JSON Schema), then the rules of the platform and of the tool. */
import * as path from 'node:path';
import choicesSchema from '../../schemas/metadata/choices.schema.json' with { type: 'json' };
import metaSchema from '../../schemas/metadata/meta.schema.json' with { type: 'json' };
import relationshipsSchema from '../../schemas/metadata/relationships.schema.json' with { type: 'json' };
import tableSchema from '../../schemas/metadata/table.schema.json' with { type: 'json' };
import { isFile, listNames, isDir } from '../core/files.ts';
import { findModelDir, loadYamlFile, schemaOf, structural as checkStructure, textKeys } from '../core/model.ts';
import {
  PyError, elements, entries, get, greater, has, hashKey, isDict, isInt, item, lower, numericCompare, sortText,
  str, strip, truthy,
} from '../core/python.ts';
import type { Dict, Value } from '../core/python.ts';
import { Report } from '../core/report.ts';
import { CASCADE_ACTIONS, isParental } from './cascade.ts';
import { formulaOrder, formulaRefs } from './formula.ts';
import {
  CHOICES_FILE, CHOICE_TYPES, CUSTOM_OPTION_MIN, EXT, META_FILE, NUMERIC_TYPES, RELATIONSHIPS_FILE, STRING_TYPES, TABLES_DIR, baseText,
  effectiveType, isExisting, localized, lookupTargets, modelLanguages, modelLcid, prefixes, relatedTables, tableFiles,
} from './model.ts';

const SCHEMAS = {
  meta: schemaOf(metaSchema),
  choices: schemaOf(choicesSchema),
  relationships: schemaOf(relationshipsSchema),
  table: schemaOf(tableSchema),
};

/** Formula columns (Power Fx, SourceType 3): the column type is the formula's result type. */
const FORMULA_RESULT_TYPES = ['boolean', 'choice', 'date', 'datetime', 'decimal', 'integer', 'text'];
const FORMULA_FORBIDDEN = [
  'primary', 'default', 'required', 'required_level', 'format', 'target', 'cascade', 'max_size_kb', 'primary_image',
  'true_label', 'false_label', 'options',
];
const APPLICABLE: [string, readonly string[]][] = [
  ['max_length', [...STRING_TYPES, 'multiline']],
  ['min', NUMERIC_TYPES],
  ['max', NUMERIC_TYPES],
  ['precision', ['decimal', 'money']],
  ['behavior', ['datetime']],
  ['display', ['datetime']],
  ['format', ['autonumber']],
  ['precision_source', ['money']],
  ['true_label', ['boolean']],
  ['false_label', ['boolean']],
  ['primary_image', ['image']],
  ['max_size_kb', ['file', 'image']],
  ['default', ['boolean', 'choice']],
  ['choice', CHOICE_TYPES],
  ['options', CHOICE_TYPES],
  ['target', ['lookup']],
  ['cascade', ['lookup']],
];
/** Fields of the table itself, which an existing table doesn't let change. */
const OWNED_TABLE_ONLY = ['label', 'label_plural', 'description', 'ownership', 'table_type', 'auditing'];
const ON_DELETE_MIGRATION: Record<string, string> = {
  restrict: 'cascade: restrict', removelink: 'cascade: referential', cascade: 'cascade: {delete: all}',
};

function structural(report: Report, data: Value, schema: keyof typeof SCHEMAS, where: string): void {
  checkStructure(report, textKeys(data), SCHEMAS[schema], where);
}

const isPyError = (error: unknown, ...kinds: string[]): boolean => error instanceof PyError && kinds.includes(error.kind);

export function validateModel(modelDir: string): Report {
  const report = new Report();
  try {
    checkModel(modelDir, report);
  } catch (error) {
    // A value of the wrong type, already reported by the structural validation.
    if (!report.errors.length || !isPyError(error, 'AttributeError', 'KeyError', 'TypeError', 'ValueError')) throw error;
  }
  return report;
}

function checkModel(modelDir: string, report: Report): void {
  const meta = loadYamlFile(path.join(modelDir, META_FILE));
  if (!isDict(meta)) {
    report.error(META_FILE, 'root must be a YAML mapping');
    return;
  }
  structural(report, meta, 'meta', META_FILE);
  const [prefix, scope] = prefixes(meta);
  if (!prefix) return;
  if (!scope.startsWith(`${prefix}_`)) report.error(META_FILE, `publisher.scope must start with '${prefix}_'`);
  const base = modelLcid(meta);
  const languages = new Set(modelLanguages(meta));
  const ascending = (values: Iterable<number>): number[] => [...values].sort((a, b) => a - b);

  /** Base language required in a map; missing translations are collected (warning). */
  const checkLabel = (where: string, field: string, value: Value, missing: string[]): void => {
    if (value === null) return;
    let used: Set<number>;
    try {
      used = new Set([...(localized(value, base) ?? new Map()).keys()].map(Number));
    } catch (error) {
      if (isPyError(error, 'TypeError', 'ValueError')) return; // structural validation reports it
      throw error;
    }
    if (!used.has(base)) report.error(where, `'${field}' must include the base language ${base}`);
    for (const l of ascending(used)) {
      if (!languages.has(l)) report.warn(where, `'${field}' uses language ${l}, which is not in _meta languages`);
    }
    const absent = ascending(languages).filter((l) => !used.has(l));
    if (absent.length) missing.push(`${field} [${absent.join(', ')}]`);
  };
  const reportMissing = (where: string, missing: string[]): void => {
    if (missing.length) report.warn(where, `missing translations: ${missing.join('; ')}`);
  };

  /** Checks the values of a list of options, and gives them as keys. */
  const checkOptions = (where: string, options: readonly Value[], builtIn = false): Set<string> => {
    const values = new Set<string>();
    const labels = new Set<string>();
    for (const option of options) {
      const v = get(option, 'value');
      if (!isInt(v)) continue;
      if (values.has(hashKey(v))) report.error(where, `duplicate option value ${str(v)}`);
      values.add(hashKey(v));
      if (!builtIn && numericCompare(v, CUSTOM_OPTION_MIN) < 0) {
        report.warn(where, `option value ${str(v)} < ${CUSTOM_OPTION_MIN} — custom values start at ${CUSTOM_OPTION_MIN}`);
      }
      const label = baseText(get(option, 'label'), base);
      if (labels.has(label.toLowerCase())) report.warn(where, `duplicate option label '${label}'`);
      labels.add(label.toLowerCase());
    }
    return values;
  };

  for (const name of listNames(modelDir, EXT)) {
    if (![META_FILE, CHOICES_FILE, RELATIONSHIPS_FILE].includes(name)) {
      report.warn(name, `unexpected file — only ${META_FILE}, ${CHOICES_FILE}, ${RELATIONSHIPS_FILE} and ${TABLES_DIR}/*${EXT} are read`);
    }
  }

  // ── Choices ──────────────────────────────────────────────────────────────
  /** Option values (as keys) by lowercase Choice name. */
  const choiceValues = new Map<string, Set<string>>();
  const choicesFile = path.join(modelDir, CHOICES_FILE);
  if (isFile(choicesFile)) {
    let data = loadYamlFile(choicesFile);
    if (!isDict(data)) {
      report.error(CHOICES_FILE, 'root must be a YAML mapping');
      data = new Map();
    }
    structural(report, data, 'choices', CHOICES_FILE);
    for (const [key, value] of entries(get(data, 'choices'))) {
      const where = `${CHOICES_FILE}:${str(key)}`;
      const spec = truthy(value) ? value : new Map();
      const missing: string[] = [];
      checkLabel(where, 'label', get(spec, 'label'), missing);
      checkLabel(where, 'description', get(spec, 'description'), missing);
      const options = elements(get(spec, 'options'));
      for (const option of options) {
        checkLabel(where, `option ${str(get(option, 'value'))}`, get(option, 'label'), missing);
      }
      reportMissing(where, missing);
      const name = lower(key);
      if (choiceValues.has(name)) report.error(where, 'duplicate global Choice (names are case-insensitive)');
      if (!name.startsWith(`${prefix}_`)) {
        report.error(where, `global Choice must start with the publisher prefix '${prefix}_'`);
      }
      choiceValues.set(name, checkOptions(where, options));
    }
  }

  // ── Tables ───────────────────────────────────────────────────────────────
  const loaded: [string, Dict][] = [];
  const seenTables = new Set<string>();
  for (const file of tableFiles(modelDir)) {
    const name = path.basename(file);
    const where = `${TABLES_DIR}/${name}`;
    const data = loadYamlFile(file);
    if (!isDict(data)) {
      report.error(where, 'root must be a YAML mapping');
      continue;
    }
    structural(report, data, 'table', where);
    const key = truthy(get(data, 'key')) ? get(data, 'key') : '';
    const expected = name.slice(0, -EXT.length);
    if (key !== expected) report.error(where, `'key: ${str(key)}' must equal the file name ('${expected}${EXT}')`);
    if (seenTables.has(lower(key))) {
      report.error(where, `duplicate table '${str(key)}' (names are case-insensitive)`);
    }
    seenTables.add(lower(key));
    const owned = !key || lower(key).startsWith(`${prefix}_`);
    if (isExisting(data)) {
      if (owned) report.error(where, `'existing: true' is for a table without the publisher prefix '${prefix}_'`);
      for (const field of OWNED_TABLE_ONLY) {
        if (has(data, field)) report.error(where, `'${field}' does not apply to an existing table — dvac never changes the table itself`);
      }
      if (!['columns', 'keys', 'status_reasons'].some((field) => truthy(get(data, field)))) {
        report.error(where, 'an existing table needs at least one column, key or status reason to manage');
      }
    } else if (!owned) {
      report.error(
        where,
        `table must start with the publisher prefix '${prefix}_' — to manage your own columns on a table of Dataverse or of ` +
          "another publisher, add 'existing: true'",
      );
    }
    loaded.push([where, data]);
  }

  checkRelationships(modelDir, report, prefix, seenTables);

  for (const [where, table] of loaded) {
    const columns = entries(get(table, 'columns')).map(([n, c]): [Value, Value] => [n, truthy(c) ? c : new Map()]);
    const keys = elements(get(table, 'keys'));
    const missing: string[] = [];
    for (const f of ['label', 'label_plural', 'description']) checkLabel(where, f, get(table, f), missing);
    for (const [name, col] of columns) {
      for (const f of ['label', 'description', 'true_label', 'false_label']) {
        checkLabel(where, `${str(name)}.${f}`, get(col, f), missing);
      }
      for (const o of elements(get(col, 'options'))) {
        checkLabel(where, `${str(name)} option ${str(get(o, 'value'))}`, get(o, 'label'), missing);
      }
    }
    const reasons = elements(get(table, 'status_reasons'));
    for (const r of reasons) checkLabel(where, `status reason ${str(get(r, 'value'))}`, get(r, 'label'), missing);
    for (const k of keys) checkLabel(where, `${str(get(k, 'schema_name'))}.label`, get(k, 'label'), missing);
    reportMissing(where, missing);
    checkOptions(`${where}:status_reasons`, reasons, true);
    if (get(table, 'table_type') !== 'activity' && !isExisting(table)) {
      for (const r of reasons) {
        if (isInt(get(r, 'state')) && greater(get(r, 'state'), 1)) {
          report.error(`${where}:status_reasons`, `state ${str(get(r, 'state'))} does not exist — this table is active (0) or inactive (1)`);
        }
      }
    }
    const orgOwned = get(table, 'ownership') === 'org';
    if (orgOwned) {
      report.warn(where, 'ownership: org — requires explicit double confirmation from the user (irreversible)');
    }

    const primaries = columns.filter(([, col]) => truthy(get(col, 'primary')));
    if (isExisting(table)) {
      for (const [name] of primaries) report.error(`${where}:${str(name)}`, 'an existing table already has its primary column');
    } else if (primaries.length !== 1) {
      report.error(where, `exactly one column must have 'primary: true' (found ${primaries.length})`);
    }

    const names = new Set<string>();
    const allNames = (): Set<string> => new Set(columns.map(([n]) => lower(n)));
    const parentals: string[] = [];
    const primaryImages: string[] = [];
    for (const [cname, col] of columns) {
      const cw = `${where}:${str(cname)}`;
      const low = lower(cname);
      const type = truthy(get(col, 'type')) ? get(col, 'type') : '';
      const primary = truthy(get(col, 'primary'));
      if (names.has(low)) report.error(cw, 'duplicate column (names are case-insensitive)');
      names.add(low);
      if (!low.startsWith(`${prefix}_`)) {
        report.error(cw, `column must start with the publisher prefix '${prefix}_'`);
      }

      if (type === 'formula') {
        const result = get(col, 'result_type');
        const formula = get(col, 'formula');
        if (!strip(truthy(formula) ? str(formula) : '')) {
          report.error(cw, "a formula column needs a non-empty 'formula'");
        }
        if (!truthy(result)) report.error(cw, "a formula column needs 'result_type'");
        else if (!includes(FORMULA_RESULT_TYPES, result)) {
          report.error(
            cw,
            `result_type '${str(result)}' is not supported for a formula column (${sortText(FORMULA_RESULT_TYPES).join(', ')})`,
          );
        }
        for (const attribute of FORMULA_FORBIDDEN) {
          if (has(col, attribute)) {
            report.error(cw, `'${attribute}' does not apply to a formula column (Dataverse computes the value)`);
          }
        }
        for (const ref of new Set(formulaRefs(formula))) {
          const name = ref.toLowerCase();
          if (!name.startsWith(`${prefix}_`)) continue; // Power Fx function, operator keyword or system column
          if (name === low) report.error(cw, `the formula references its own column '${ref}'`);
          else if (!allNames().has(name)) {
            report.error(cw, `the formula references '${ref}', which is not a column of the table`);
          } else if (ref !== name) {
            report.error(cw, `the formula must use logical names (lowercase) — write '${name}'`);
          }
        }
      } else if (has(col, 'result_type') || has(col, 'formula')) {
        report.error(cw, "'result_type' and 'formula' apply only to type 'formula'");
      }
      const effective = truthy(effectiveType(col)) ? effectiveType(col) : '';
      for (const [attribute, types] of APPLICABLE) {
        if (has(col, attribute) && truthy(effective) && !includes(types, effective)) {
          report.error(cw, `'${attribute}' does not apply to type '${str(effective)}'`);
        }
      }
      if (get(col, 'required') !== null && truthy(get(col, 'required_level'))) {
        report.error(cw, "use either 'required' or 'required_level', not both");
      }
      if (primary && type !== 'text' && type !== 'autonumber') {
        report.error(cw, 'primary column must be of type text or autonumber');
      }
      if (primary && type === 'autonumber' && (truthy(get(col, 'required')) || get(col, 'required_level') === 'required')) {
        report.warn(cw, 'an AutoNumber primary column should be optional — the value is generated');
      }
      if (effective === 'text' && greater(get(col, 'max_length', 0), 4000)) {
        report.error(cw, 'text max_length cannot exceed 4000 — use multiline');
      }
      if (type === 'money') {
        if (has(col, 'precision') && get(col, 'precision_source', 'currency') !== 'fixed') {
          report.error(cw, "'precision' is ignored unless 'precision_source: fixed'");
        }
        if (greater(get(col, 'precision', 0), 4)) report.error(cw, 'money precision cannot exceed 4');
      }
      if (truthy(get(col, 'primary_image'))) primaryImages.push(str(cname));
      if (type === 'datetime' && get(col, 'behavior') === 'dateonly') {
        report.warn(cw, 'datetime with behavior dateonly — use type: date');
      }

      if (includes(CHOICE_TYPES, effective)) {
        const choice = get(col, 'choice');
        const ref = truthy(choice) ? lower(choice) : '';
        const local = has(col, 'options');
        const values = local ? checkOptions(cw, elements(get(col, 'options'))) : choiceValues.get(ref);
        if (local === has(col, 'choice') && type !== 'formula') {
          report.error(cw, `a ${str(type)} column takes either 'choice' (a global Choice) or 'options' (a local one)`);
        }
        if (local && has(col, 'default') && !values?.has(hashKey(get(col, 'default')))) {
          report.error(cw, `default ${str(get(col, 'default'))} is not one of its options`);
        }
        if (ref && !values) report.error(cw, `'choice: ${str(choice)}' is not defined in ${CHOICES_FILE}`);
        else if (ref && has(col, 'default') && !values?.has(hashKey(get(col, 'default')))) {
          report.error(cw, `default ${str(get(col, 'default'))} is not an option of ${str(choice)}`);
        }
      }
      if (has(col, 'on_delete')) {
        const old = str(get(col, 'on_delete')).toLowerCase();
        const hint = Object.hasOwn(ON_DELETE_MIGRATION, old) ? ON_DELETE_MIGRATION[old] : undefined;
        report.error(cw, `'on_delete' was replaced by 'cascade' — use '${hint ?? 'cascade: <preset or mapping>'}'`);
      }
      if (type === 'lookup') {
        const target = get(col, 'target');
        const listed = (Array.isArray(target) ? target : [target])
          .map((t) => (isDict(t) ? get(t, 'table') : t)).filter((t): t is string => typeof t === 'string');
        if (new Set(listed.map(lower)).size !== listed.length) report.error(cw, 'the same target is listed twice');
        for (const [name, cascade] of tryTargets(col)) {
          const at = listed.length > 1 ? `${str(cname)} → ${name}` : str(cname);
          if (isParental(cascade)) {
            parentals.push(at);
            if (item(cascade, 'delete') === 'all') {
              report.warn(cw, 'cascade delete wipes child rows — requires explicit confirmation from the user');
            }
          }
          if (orgOwned && CASCADE_ACTIONS.some((a) => ['active', 'userowned'].includes(str(item(cascade, a))))) {
            report.warn(cw, 'cascade active/userowned depends on child row ownership — no effect on an org-owned table');
          }
        }
        for (const name of listed) {
          if (lower(name).startsWith(`${prefix}_`) && !seenTables.has(lower(name))) {
            report.error(cw, `'target: ${name}' is not a table of the model`);
          }
        }
      }
    }

    try {
      formulaOrder(get(table, 'columns'));
    } catch (error) {
      if (!isPyError(error, 'ValueError')) throw error;
      report.error(where, `formula columns depend on each other in a cycle: ${(error as Error).message}`);
    }

    if (primaryImages.length > 1) {
      report.error(where, `a table can have only one primary image — found ${primaryImages.join(', ')}`);
    }
    if (parentals.length > 1) {
      report.error(
        where,
        'a table can have only one parental relationship (any action cascading all/active/userowned) — found ' +
          parentals.join(', '),
      );
    }

    for (const [i, k] of keys.entries()) {
      for (const column of elements(get(k, 'columns'))) {
        if (!names.has(lower(column))) {
          report.error(`${where}:keys[${i}]`, `key column '${str(column)}' is not a column of the table`);
        }
      }
    }
  }
}

/** Many-to-many relationships: names, and tables of the model. */
function checkRelationships(modelDir: string, report: Report, prefix: string, tables: ReadonlySet<string>): void {
  const file = path.join(modelDir, RELATIONSHIPS_FILE);
  if (!isFile(file)) return;
  const data = loadYamlFile(file);
  if (!isDict(data)) {
    report.error(RELATIONSHIPS_FILE, 'root must be a YAML mapping');
    return;
  }
  structural(report, data, 'relationships', RELATIONSHIPS_FILE);
  const seen = new Set<string>();
  for (const [key, spec] of entries(get(data, 'relationships'))) {
    const where = `${RELATIONSHIPS_FILE}:${str(key)}`;
    if (seen.has(lower(key))) report.error(where, 'duplicate relationship (names are case-insensitive)');
    seen.add(lower(key));
    for (const name of [key, get(truthy(spec) ? spec : new Map(), 'intersect')]) {
      if (truthy(name) && !lower(name).startsWith(`${prefix}_`)) {
        report.error(where, `'${str(name)}' must start with the publisher prefix '${prefix}_'`);
      }
    }
    for (const table of new Set(relatedTables(truthy(spec) ? spec : new Map()))) {
      if (table.startsWith(`${prefix}_`) && !tables.has(table)) report.error(where, `'${table}' is not a table of the model`);
    }
  }
}

const includes = (names: readonly string[], v: Value): boolean => {
  hashKey(v);
  return typeof v === 'string' && names.includes(v);
};

function tryTargets(col: Value): Map<string, Dict> {
  try {
    return lookupTargets(col);
  } catch (error) {
    // Structural validation reports it.
    if (isPyError(error, 'AttributeError', 'KeyError', 'TypeError', 'ValueError')) return new Map();
    throw error;
  }
}

/** Validates the model a path belongs to, or the file alone when it has no _meta file above it. */
export function validatePath(file: string): Report {
  const modelDir = findModelDir(file, META_FILE);
  if (modelDir !== null) return validateModel(modelDir);
  const report = new Report();
  const name = path.basename(file);
  if (isDir(file)) {
    report.error(name, `no ${META_FILE} in this folder — give the folder of the model, or one of its files`);
    return report;
  }
  const data = loadYamlFile(file);
  if (!isDict(data)) {
    report.error(name, 'root must be a YAML mapping');
    return report;
  }
  if (has(data, 'choices')) structural(report, data, 'choices', name);
  else if (has(data, 'relationships')) structural(report, data, 'relationships', name);
  else if (has(data, 'key')) structural(report, data, 'table', name);
  else if (has(data, 'publisher')) structural(report, data, 'meta', name);
  else report.error(name, 'unrecognised file (not _meta, choices, relationships nor table)');
  report.warn(name, `no ${META_FILE} found above this file — cross-file checks skipped`);
  return report;
}
