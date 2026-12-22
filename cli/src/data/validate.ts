/** Offline validation: structure (JSON Schema), then keys, overlays, deletions and references. */
import dataSchema from '../../schemas/data/data.schema.json' with { type: 'json' };
import { isDir } from '../core/files.ts';
import { schemaOf, structural, textKeys } from '../core/model.ts';
import { elements, get, isDict, lower, repr } from '../core/python.ts';
import type { Dict } from '../core/python.ts';
import { Report } from '../core/report.ts';
import { YamlError } from '../core/yaml/nodes.ts';
import {
  EXT, FILTER_ALL, baseFiles, compose, fileTable, findDataRoot, keyColumns, keyToken, loadData, lowerKeys, overlayFiles,
  references, rowLabel, shownPath, stagesOf, usesKeyOf,
} from './model.ts';

const SCHEMA = schemaOf(dataSchema);

/** A file with the right structure. */
interface Checked {
  /** null: the base file. */
  stage: string | null;
  table: string;
  where: string;
  data: Dict;
}

function checkRows(report: Report, data: Dict, key: readonly string[], where: string): void {
  const table = lower(get(data, 'table'));
  const seen = new Map<string, number>();
  for (const [i, given] of elements(get(data, 'rows')).entries()) {
    const at = `${where}:rows[${i}]`;
    const row = lowerKeys(given);
    const missing = key.filter((c) => (row.get(c) ?? null) === null);
    if (missing.length) report.error(at, `every row sets the key column(s) — missing ${missing.join(', ')}`);
    for (const column of key) {
      const value = row.get(column);
      if (value instanceof Map || Array.isArray(value)) report.error(at, `key column ${column} takes a plain value`);
    }
    if (row.has('statecode')) {
      report.error(at, 'statecode is not set in rows — deletion: deactivate manages the row state');
    }
    if (table && row.has(`${table}id`)) {
      report.error(at, `${table}id is the primary GUID — rows never carry it, the alternate key identifies the row`);
    }
    if (missing.length) continue;
    const token = keyToken(row, key);
    const first = seen.get(token);
    if (first === undefined) seen.set(token, i);
    else report.error(at, `duplicate key ${rowLabel(row, key)} (also rows[${first}])`);
  }
}

function readFile(report: Report, stage: string | null, file: string, root: string): Checked | null {
  const where = shownPath(file, root);
  let data;
  try {
    data = loadData(file);
  } catch (error) {
    if (!(error instanceof YamlError)) throw error;
    report.error(where, `invalid YAML: ${error.message}`);
    return null;
  }
  if (!isDict(data)) {
    report.error(where, 'root must be a YAML mapping');
    return null;
  }
  const before = report.errors.length;
  structural(report, textKeys(data), SCHEMA, where);
  if (report.errors.length > before) return null;
  const table = lower(get(data, 'table'));
  if (table !== fileTable(file)) {
    report.error(where, `the file name must be ${table}${EXT} (one file per table, named after its logical name)`);
  }
  if (stage === null && !keyColumns(get(data, 'key')).length) {
    report.error(where, 'key is required in a base file — the alternate key columns that identify each row');
  }
  return { stage, table: fileTable(file), where, data };
}

function checkFile(report: Report, { stage, where, data }: Checked, base: Checked | undefined): void {
  let key = keyColumns(get(data, 'key'));
  if (stage !== null && !base && !key.length) report.error(where, 'an overlay without a base file declares key');
  if (base) {
    const baseKey = keyColumns(get(base.data, 'key'));
    if (key.length && key.join() !== baseKey.join()) {
      report.error(where, `key ${repr(key)} differs from the base file ${repr(baseKey)} — a table has one key in every stage`);
    }
    if (!key.length) key = baseKey;
  }
  checkRows(report, data, key, where);
}

/** What only shows once the files of a stage are merged. */
function checkStage(report: Report, root: string, stage: string | null): void {
  const tables = compose(root, stage);
  const warn = (where: string, message: string): void => {
    // The base files are checked again with every stage.
    if (!report.warnings.includes(`[${where}] ${message}`)) report.warn(where, message);
  };
  for (const spec of tables.values()) {
    const where = spec.files.at(-1) ?? '';
    if (spec.deletion !== 'none' && !spec.delete_filter) {
      report.error(where, `deletion: ${spec.deletion} needs delete_filter — an OData filter of the rows this ` +
        `file owns, or '${FILTER_ALL}' for the whole table`);
    }
    if (spec.deletion === 'none' && spec.delete_filter) warn(where, 'delete_filter is ignored with deletion: none');
    for (const [column, reference] of references(spec)) {
      const target = tables.get(reference.table);
      if (!target || !usesKeyOf(reference, target) || target.rows.has(keyToken(reference.values, target.key))) continue;
      warn(where, `${column} references ${reference.table}[${rowLabel(reference.values, target.key)}], which is not in ` +
        `the model${stage ? ` for stage ${stage}` : ''} — it must already exist on the server`);
    }
  }
}

/** Validates the base files and one stage, or every stage. */
export function validateRoot(root: string, stage: string | null = null): Report {
  const report = new Report();
  if (!isDir(root)) {
    report.error(root, 'not a folder');
    return report;
  }
  const stages = stage ? [stage] : stagesOf(root);
  const files = [null, ...stages].flatMap((s) => (s === null ? baseFiles(root) : overlayFiles(root, s)).map((file) => ({ s, file })));
  const checked = files.map(({ s, file }) => readFile(report, s, file, root)).filter((c) => c !== null);
  for (const c of checked) {
    checkFile(report, c, c.stage === null ? undefined : checked.find((b) => b.stage === null && b.table === c.table));
  }
  if (!report.errors.length) for (const s of [null, ...stages]) checkStage(report, root, s);
  return report;
}

export const validatePath = (file: string, stage: string | null = null): Report => validateRoot(findDataRoot(file), stage);
