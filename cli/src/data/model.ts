/** The rows of the data files: a base for every stage, and one overlay per stage. */
import * as path from 'node:path';
import { isStage } from '../core/env.ts';
import { ExitError } from '../core/errors.ts';
import { isDir, isFile, isInside, listFiles, listNames, resolvePath } from '../core/files.ts';
import { dumps } from '../core/json.ts';
import { loadYamlFile } from '../core/model.ts';
import { PyDate, PyDateTime, PyFloat, elements, entries, get, has, isDict, lower, sortText, str, toInt, truthy } from '../core/python.ts';
import type { Dict, Value } from '../core/python.ts';

export const EXT = '.dv.data.yaml';
/** Folder that holds the model, by convention. */
const DATA_DIR = 'data';
/** The delete_filter of a file that owns the whole table. */
export const FILTER_ALL = 'all';

/** Column → value. */
export type Row = Map<string, Value>;

/** `{ref: <table>, key | match: {column: value}}`: a row of another table. */
export interface Reference {
  table: string;
  /** `key`: an alternate key. `match`: a query that finds exactly one row. */
  by: 'key' | 'match';
  values: Row;
}

/** What the files of one stage say about a table. */
export interface TableSpec {
  table: string;
  /** Columns of the alternate key that identifies each row. */
  key: string[];
  deletion: string;
  delete_filter: string | null;
  bypass: string[];
  /** The files it comes from, relative to the data folder. */
  files: string[];
  /** By key token, in the order of the files. */
  rows: Map<string, Row>;
}

/** By table. */
export type Tables = Map<string, TableSpec>;

export interface Model {
  stage: string;
  tables: Tables;
}

/** YAML dates and date-times as ISO text, the format of the Web API. A time without a zone is UTC. */
function plain(value: Value): Value {
  if (isDict(value)) return new Map([...value].map(([k, v]) => [k, plain(v)]));
  if (Array.isArray(value)) return value.map(plain);
  if (value instanceof PyDate) return value.iso();
  if (value instanceof PyDateTime) {
    const { date, hour, minute, second, offset } = value;
    const utc = new Date(0);
    utc.setUTCFullYear(date.year, date.month - 1, date.day);
    utc.setUTCHours(hour, minute - (offset ?? 0), second);
    return utc.toISOString().replace(/\.\d+Z$/, 'Z');
  }
  return value;
}

export const loadData = (file: string): Value => plain(loadYamlFile(file));

const hasDataFile = (dir: string): boolean => listNames(dir, EXT).length > 0;

/** The data folder of a path: the folder itself, or the one of a file, above its stage folder. */
export function findDataRoot(start: string): string {
  const resolved = resolvePath(start);
  if (isDir(resolved)) return resolved;
  if (!isFile(resolved)) throw new ExitError(`ERROR: ${start} does not exist → give the data folder, or a file in it`);
  const folder = path.dirname(resolved);
  const parent = path.dirname(folder);
  return isStage(path.basename(folder)) && (path.basename(parent) === DATA_DIR || hasDataFile(parent)) ? parent : folder;
}

export const baseFiles = (root: string): string[] => listFiles(root, EXT).filter(isFile);

export const stagesOf = (root: string): string[] =>
  listNames(root).filter((name) => isStage(name) && hasDataFile(path.join(root, name)));

export const overlayFiles = (root: string, stage: string | null): string[] =>
  stage ? listFiles(path.join(root, stage), EXT) : [];

/** The table a file is named after. */
export const fileTable = (file: string): string => path.basename(file).slice(0, -EXT.length).toLowerCase();

/** Path of a file as it is shown: relative to the data folder. */
export function shownPath(file: string, root: string): string {
  const [real, folder] = [resolvePath(file), resolvePath(root)];
  return isInside(real, folder) ? path.relative(folder, real).replaceAll(path.sep, '/') : path.basename(file);
}

export const keyColumns = (value: Value): string[] =>
  (typeof value === 'string' && value ? [value] : elements(value)).map(lower);

export const lowerKeys = (values: Value): Row => new Map(entries(values).map(([k, v]) => [str(k).toLowerCase(), v]));

/** Alternate keys compare text without case; 5 and 5.0 are the same number. A reference compares what it asks. */
function tokenValue(v: Value): Value {
  if (isDict(v)) return new Map([...v].map(([k, held]) => [k, tokenValue(held)]));
  if (typeof v === 'string') return v.toLowerCase();
  return v instanceof PyFloat && Number.isInteger(v.value) ? toInt(v) : v;
}

/** Identity of a row: equal keys give equal texts. */
export const keyToken = (values: Row, columns: readonly string[]): string =>
  dumps(columns.map((c) => tokenValue(values.get(c) ?? null)), { sortKeys: true });

export const formatValue = (v: Value): string => (typeof v === 'string' ? `"${v}"` : dumps(v));

export const rowLabel = (values: Row, columns: readonly string[]): string =>
  columns.map((c) => {
    const value = values.get(c) ?? null;
    const reference = referenceOf(value);
    return `${c}=${reference ? referenceLabel(reference) : formatValue(value)}`;
  }).join(', ');

interface Source {
  file: string;
  data: Value;
}

/** Base file + stage overlay. Overlay rows replace the values of the base row with the same key,
 * column by column; the others are added. */
function mergeTable(base: Source | undefined, overlay: Source | undefined, root: string): TableSpec {
  const none: Dict = new Map();
  const [b, o] = [base?.data ?? none, overlay?.data ?? none];
  const setting = (name: string): Value => (truthy(get(o, name)) ? get(o, name) : get(b, name));
  const table = truthy(get(b, 'table')) ? get(b, 'table') : get(o, 'table');
  const baseKey = keyColumns(get(b, 'key'));
  const filter = get(o, 'delete_filter', get(b, 'delete_filter'));
  const deletion = setting('deletion');
  const spec: TableSpec = {
    table: truthy(table) ? lower(table) : '',
    key: baseKey.length ? baseKey : keyColumns(get(o, 'key')),
    deletion: truthy(deletion) ? str(deletion) : 'none',
    delete_filter: truthy(filter) ? str(filter) : null,
    bypass: elements(get(o, 'bypass', get(b, 'bypass'))).map(str),
    files: [base, overlay].flatMap((source) => (source ? [shownPath(source.file, root)] : [])),
    rows: new Map(),
  };
  for (const data of [b, o]) {
    for (const given of elements(get(data, 'rows'))) {
      if (!isDict(given)) continue;
      const row = lowerKeys(given);
      const token = keyToken(row, spec.key);
      spec.rows.set(token, new Map([...(spec.rows.get(token) ?? []), ...row]));
    }
  }
  return spec;
}

/** The tables of one stage: every base file merged with the overlay of the stage. */
export function compose(root: string, stage: string | null): Tables {
  const read = (files: string[]): Map<string, Source> => new Map(files.map((file) => {
    const data = loadData(file);
    return [fileTable(file), { file, data: truthy(data) ? data : new Map() }];
  }));
  const [bases, overlays] = [read(baseFiles(root)), read(overlayFiles(root, stage))];
  const names = sortText(new Set([...bases.keys(), ...overlays.keys()]));
  return new Map(names.map((name) => [name, mergeTable(bases.get(name), overlays.get(name), root)]));
}

/** The reference a value holds, null for any other value. */
export function referenceOf(value: Value): Reference | null {
  if (!isDict(value) || !has(value, 'ref')) return null;
  const by = has(value, 'key') ? 'key' : 'match';
  return { table: lower(get(value, 'ref')), by, values: lowerKeys(get(value, by)) };
}

/** Every reference of a table, with its column. */
export const references = (spec: TableSpec): [string, Reference][] =>
  [...spec.rows.values()].flatMap((row) => [...row].flatMap(([column, value]): [string, Reference][] => {
    const reference = referenceOf(value);
    return reference ? [[column, reference]] : [];
  }));

/** Identity of a reference: the same row, asked in the same way. */
export const referenceId = ({ table, by, values }: Reference): string =>
  dumps(new Map<Value, Value>([['ref', table], [by, new Map(values)]]), { sortKeys: true });

export const sameColumns = (a: readonly string[], b: readonly string[]): boolean => sortText(a).join() === sortText(b).join();

/** Whether a reference gives the key of the table it names. */
export const usesKeyOf = (reference: Reference, spec: TableSpec): boolean =>
  reference.by === 'key' && reference.values.size > 0 &&
  sameColumns([...reference.values.keys()], spec.key);

export const referenceLabel = ({ table, values }: Reference): string => `${table}[${rowLabel(values, [...values.keys()])}]`;
