/** What the environment holds for the tables of a model: columns, keys, rows, references, and the
 * business logic that a bypass skips. */
import type { Api } from '../core/api.ts';
import { quote, odataText } from '../core/api.ts';
import { ApiError } from '../core/errors.ts';
import { compareText, elements, equal, get, isDict, item, lower, sortText, str, truthy } from '../core/python.ts';
import type { Dict, Value } from '../core/python.ts';
import { FILTER_ALL, keyToken, referenceId, referenceOf, references, sameColumns } from './model.ts';
import type { Model, Reference, Row, TableSpec } from './model.ts';
import { dateKey } from './values.ts';

/** Rows looked up in one request. */
const KEYS_PER_REQUEST = 20;
export const LOOKUP_TYPES = ['LookupType', 'CustomerType', 'OwnerType'];
const KEY_TYPES = ['StringType', 'IntegerType', 'BigIntType', 'PicklistType', 'DecimalType', 'DateTimeType', 'LookupType'];
export const BYPASS_PRIVILEGE = 'prvBypassCustomBusinessLogic';
const STEP_MESSAGES = ['Create', 'Update', 'Delete', 'SetState', 'SetStateDynamicEntity'];
const STEP_STAGES = new Map([['10', 'pre-validation'], ['20', 'pre-operation'], ['40', 'post-operation']]);
const DELETE_BEHAVIORS = ['Cascade', 'RemoveLink', 'Restrict'];
/** Formatted values and targets of the lookups. */
const ANNOTATIONS = { headers: { Prefer: 'odata.include-annotations="*"' } };

export interface Column {
  /** `AttributeTypeName`. */
  type: string;
  create: boolean;
  update: boolean;
}

export interface TableInfo {
  logical: string;
  /** Entity set. */
  set: string;
  /** Primary id column. */
  pk: string;
  columns: Map<string, Column>;
  keys: { name: string; columns: string[]; status: string }[];
  /** Navigation property of each lookup, by target table. */
  navigation: Map<string, Map<string, string>>;
}

/** `[statecode, default statuscode]`. */
type State = [Value, Value];
export interface States {
  active: State;
  inactive: State;
}

export type Cascade = { table: string; column: string; behavior: string };
/** The logic of a table that a bypass skips. */
export type BypassedLogic = {
  steps: { name: string; message: string; mode: string; stage: string }[];
  workflows: { name: string; mode: string }[];
  flows: string[];
};

export interface TableState {
  /** Why the table can't be managed; the rest is empty then. */
  error: string | null;
  /** Rows of the model that exist, by key token. */
  rows: Map<string, Dict>;
  /** Rows inside delete_filter, null when nothing is ever deleted. */
  filtered: Dict[] | null;
  states: States | null;
  cascade: Cascade[];
  bypass: BypassedLogic | null;
}

/** The row a reference finds; `id` is null when there is none. */
export type Resolved = { id: string | null } | { error: string };

export interface ServerState {
  tables: Map<string, TableState>;
  /** null: the table doesn't exist. */
  infos: Map<string, TableInfo | null>;
  /** By reference id. */
  references: Map<string, Resolved>;
  /** Whether the user may bypass custom logic, null when it can't be checked. */
  privilege: boolean | null;
}

export type ServerApi = Pick<Api, 'get' | 'getAll' | 'getOrNull' | 'query'>;

/** `v or {}` */
const orEmpty = (v: Value): Value => (truthy(v) ? v : new Map());
const rowsOf = (values: Value[]): Dict[] => values.filter(isDict);

function tableInfo(raw: Value): TableInfo {
  const navigation = new Map<string, Map<string, string>>();
  for (const relation of elements(get(raw, 'ManyToOneRelationships'))) {
    const column = str(item(relation, 'ReferencingAttribute'));
    const targets = navigation.get(column) ?? new Map<string, string>();
    navigation.set(column, targets.set(
      str(item(relation, 'ReferencedEntity')), str(item(relation, 'ReferencingEntityNavigationPropertyName')),
    ));
  }
  return {
    logical: str(item(raw, 'LogicalName')),
    set: str(item(raw, 'EntitySetName')),
    pk: str(item(raw, 'PrimaryIdAttribute')),
    columns: new Map(elements(get(raw, 'Attributes')).map((a) => {
      const type = get(orEmpty(get(a, 'AttributeTypeName')), 'Value');
      return [str(item(a, 'LogicalName')), {
        type: truthy(type) ? str(type) : '', create: truthy(get(a, 'IsValidForCreate')), update: truthy(get(a, 'IsValidForUpdate')),
      }];
    })),
    keys: elements(get(raw, 'Keys')).map((k) => ({
      name: str(item(k, 'LogicalName')), columns: elements(get(k, 'KeyAttributes')).map(lower), status: str(get(k, 'EntityKeyIndexStatus')),
    })),
    navigation,
  };
}

/** The definition of a table, read once. */
export async function readTable(api: ServerApi, table: string, known: ServerState['infos']): Promise<TableInfo | null> {
  const found = known.get(table);
  if (found !== undefined) return found;
  const raw = await api.getOrNull(
    `EntityDefinitions(LogicalName=${odataText(table)})?$select=LogicalName,EntitySetName,PrimaryIdAttribute` +
      '&$expand=Attributes($select=LogicalName,AttributeTypeName,IsValidForCreate,IsValidForUpdate),' +
      'Keys($select=LogicalName,KeyAttributes,EntityKeyIndexStatus),' +
      'ManyToOneRelationships($select=ReferencingAttribute,ReferencedEntity,ReferencingEntityNavigationPropertyName)',
  );
  const info = truthy(raw) ? tableInfo(raw) : null;
  known.set(table, info);
  return info;
}

const notFound = (columns: readonly string[], table: string): string => `column(s) ${columns.join(', ')} not found on ${table}`;
const missingColumns = (info: TableInfo, columns: readonly string[]): string[] => columns.filter((c) => !info.columns.has(c));

/** Why the columns can't address a row of the table by alternate key. */
function keyError(info: TableInfo, table: string, columns: readonly string[]): string | null {
  const missing = missingColumns(info, columns);
  if (missing.length) return notFound(missing, table);
  for (const column of columns) {
    const type = typeOf(info, column);
    if (!KEY_TYPES.includes(type)) {
      return `key column ${column} is a ${type} — key columns must be text, whole number, decimal, choice, date or lookup`;
    }
  }
  const key = info.keys.find((k) => sameColumns(k.columns, columns));
  if (!key) {
    return `no alternate key on ${table} with columns (${columns.join(', ')}) — create it first ` +
      '(dvac-metadata `keys`, or dataverse:dv-metadata)';
  }
  if (key.status !== 'Active') {
    return `alternate key ${key.name} on ${table} is ${key.status}, not Active — Dataverse builds the index ` +
      'asynchronously; Failed usually means duplicate values';
  }
  return null;
}

/** Why the table can't be managed as its files ask. */
export function tableError(info: TableInfo | null, spec: TableSpec): string | null {
  if (!info) return `table ${spec.table} not found in the environment`;
  const error = keyError(info, spec.table, spec.key);
  if (error) return error;
  return spec.deletion === 'deactivate' && !info.columns.has('statecode')
    ? 'deletion: deactivate needs a table with a statecode column — use none or delete'
    : null;
}

export const typeOf = (info: TableInfo, column: string): string => info.columns.get(column)?.type ?? '';
export const isLookup = (type: string): boolean => LOOKUP_TYPES.includes(type);

/** A lookup is selected and read as `_<column>_value`: its own name is an error. */
const fieldOf = (info: TableInfo, column: string): string => (isLookup(typeOf(info, column)) ? `_${column}_value` : column);
export const serverValue = (info: TableInfo, row: Dict, column: string): Value => get(row, fieldOf(info, column));
/** The key of a server row. */
export const serverKey = (info: TableInfo, row: Dict, columns: readonly string[]): Row =>
  new Map(columns.map((c) => [c, serverValue(info, row, c)]));

/** Identity of a row once the column types are known, for a row of the model or `serverKey`. */
export const typedToken = (info: TableInfo, values: Row, columns: readonly string[]): string =>
  keyToken(new Map(columns.map((c) => {
    const value = values.get(c) ?? null;
    return [c, typeOf(info, c) === 'DateTimeType' ? dateKey(value) : value];
  })), columns);

/** The values of a key once its references are found, null when one of them finds no row. */
export function keyValues(values: Row, columns: readonly string[], found: ServerState['references']): Row | null {
  const known: Row = new Map();
  for (const column of columns) {
    const value = values.get(column) ?? null;
    const reference = referenceOf(value);
    const target = reference ? found.get(referenceId(reference)) : { id: value };
    if (!target || 'error' in target || (reference && target.id === null)) return null;
    known.set(column, target.id);
  }
  return known;
}

function literal(value: Value, type: string): string {
  if (typeof value === 'boolean') return String(value);
  return typeof value === 'string' && !isLookup(type) && type !== 'DateTimeType' ? `'${value.replaceAll("'", "''")}'` : str(value);
}

/** `col='a',col2=2`: the address of a row by alternate key. */
export const keyAddress = (info: TableInfo, values: Row): string =>
  [...values].map(([column, value]) => `${column}=${quote(literal(value, typeOf(info, column)), "'")}`).join(',');

const equalities = (info: TableInfo, values: Iterable<[string, Value]>): string =>
  Array.from(values, ([column, value]) => `${fieldOf(info, column)} eq ${literal(value, typeOf(info, column))}`).join(' and ');

/** The rows of the model that exist, and the rows inside delete_filter. */
async function readRows(
  api: ServerApi, info: TableInfo, spec: TableSpec, found: ServerState['references'],
): Promise<Pick<TableState, 'rows' | 'filtered'>> {
  const state = info.columns.has('statecode') ? ['statecode'] : [];
  const read = async (columns: readonly string[], filter: string): Promise<Dict[]> => {
    const select = [info.pk, ...columns, ...state].join(',');
    return rowsOf(await api.getAll(api.query(info.set, { select, filter }), ANNOTATIONS));
  };
  const managed = sortText(new Set([...spec.key, ...[...spec.rows.values()].flatMap((row) => [...row.keys()])]))
    .filter((c) => info.columns.has(c) && c !== info.pk).map((c) => fieldOf(info, c));
  const rows = new Map<string, Dict>();
  // A row whose key points to a row that doesn't exist can't exist either.
  const wanted = [...spec.rows.values()].map((row) => keyValues(row, spec.key, found)).filter((row) => row !== null);
  for (let i = 0; i < wanted.length; i += KEYS_PER_REQUEST) {
    const filter = wanted.slice(i, i + KEYS_PER_REQUEST)
      .map((row) => `(${equalities(info, row)})`).join(' or ');
    for (const row of await read(managed, filter)) rows.set(typedToken(info, serverKey(info, row, spec.key), spec.key), row);
  }
  if (spec.deletion === 'none') return { rows, filtered: null };
  return { rows, filtered: await read(spec.key.map((c) => fieldOf(info, c)), spec.delete_filter === FILTER_ALL ? '' : spec.delete_filter ?? '') };
}

async function readStates(api: ServerApi, table: string): Promise<States | null> {
  const raw = await api.get(
    `EntityDefinitions(LogicalName=${odataText(table)})/Attributes(LogicalName='statecode')` +
      '/Microsoft.Dynamics.CRM.StateAttributeMetadata?$select=LogicalName&$expand=OptionSet',
  );
  const options = elements(get(orEmpty(get(raw, 'OptionSet')), 'Options'))
    .map((o): State => [item(o, 'Value'), get(o, 'DefaultStatus')])
    .sort(([a], [b]) => Number(a) - Number(b));
  const [active] = options;
  if (!active) return null;
  return { active, inactive: options.find(([value]) => !equal(value, active[0])) ?? active };
}

/** Custom relationships through which a delete reaches the rows of other tables. */
async function deleteCascades(api: ServerApi, table: string): Promise<Cascade[]> {
  const relations = await api.getAll(
    `EntityDefinitions(LogicalName=${odataText(table)})/OneToManyRelationships` +
      '?$select=ReferencingEntity,ReferencingAttribute,CascadeConfiguration,IsCustomRelationship',
  );
  return relations.flatMap((relation): Cascade[] => {
    const behavior = get(orEmpty(get(relation, 'CascadeConfiguration')), 'Delete');
    if (!truthy(get(relation, 'IsCustomRelationship')) || typeof behavior !== 'string' || !DELETE_BEHAVIORS.includes(behavior)) return [];
    return [{
      table: str(item(relation, 'ReferencingEntity')), column: str(item(relation, 'ReferencingAttribute')), behavior: behavior.toLowerCase(),
    }];
  }).sort((a, b) => compareText(a.table, b.table) || compareText(a.column, b.column));
}

/** Custom steps, classic workflows and flows of the table that the bypass skips. */
async function bypassedLogic(api: ServerApi, table: string, modes: readonly string[]): Promise<BypassedLogic> {
  const logic: BypassedLogic = { steps: [], workflows: [], flows: [] };
  if (modes.includes('sync') || modes.includes('async')) {
    const steps = await api.getAll(
      'sdkmessageprocessingsteps?$select=name,mode,stage' +
        '&$filter=statecode eq 0 and customizationlevel eq 1' +
        ` and sdkmessagefilterid/primaryobjecttypecode eq ${odataText(table)}` +
        '&$expand=sdkmessageid($select=name)',
    );
    logic.steps = steps.map((s) => ({
      name: str(item(s, 'name')),
      message: str(get(orEmpty(get(s, 'sdkmessageid')), 'name')),
      mode: equal(get(s, 'mode'), 1) ? 'async' : 'sync',
      stage: STEP_STAGES.get(str(get(s, 'stage'))) ?? str(get(s, 'stage')),
    })).filter((s) => STEP_MESSAGES.includes(s.message) && modes.includes(s.mode))
      .sort((a, b) => compareText(a.mode, b.mode) || compareText(a.message, b.message) || compareText(a.name, b.name));
    const workflows = await api.getAll(
      `workflows?$select=name,mode&$filter=primaryentity eq ${odataText(table)} and category eq 0 and type eq 1 and statecode eq 1`,
    );
    logic.workflows = workflows
      .map((w) => ({ name: str(item(w, 'name')), mode: equal(get(w, 'mode'), 1) ? 'sync' : 'async' }))
      .filter((w) => modes.includes(w.mode))
      .sort((a, b) => compareText(a.mode, b.mode) || compareText(a.name, b.name));
  }
  if (modes.includes('flows')) {
    try {
      const triggers = await api.getAll(`callbackregistrations?$select=name&$filter=entityname eq ${odataText(table)}`);
      logic.flows = sortText(new Set(triggers.map((t) => (truthy(get(t, 'name')) ? str(get(t, 'name')) : '?'))));
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      logic.flows = [`(could not list the flow triggers: ${error.detail})`];
    }
  }
  return logic;
}

/** Whether a bypass skips custom plug-ins and workflows, which needs a privilege. */
export const skipsCustomLogic = ({ bypass }: Pick<TableSpec, 'bypass'>): boolean =>
  bypass.includes('sync') || bypass.includes('async');

export async function hasBypassPrivilege(api: Pick<Api, 'get'>, userId: string): Promise<boolean | null> {
  try {
    const answer = await api.get(
      `systemusers(${userId})/Microsoft.Dynamics.CRM.RetrieveUserPrivilegeByPrivilegeName(PrivilegeName=${odataText(BYPASS_PRIVILEGE)})`,
    );
    return truthy(get(answer, 'RolePrivileges'));
  } catch (error) {
    if (error instanceof ApiError) return null;
    throw error;
  }
}

/** Why a lookup, or another column, can't take the value of a reference. */
function nestedError(info: TableInfo, column: string, value: Value): string | null {
  const reference = referenceOf(value);
  const lookup = isLookup(typeOf(info, column));
  if (!reference) return lookup ? `${column} of ${info.logical} is a lookup — it takes a reference {ref: <table>, key: {…}}` : null;
  if (!lookup) return `${column} of ${info.logical} is a ${typeOf(info, column)} — it takes a plain value, not a reference`;
  const targets = info.navigation.get(column);
  return targets && !targets.has(reference.table) ? `${column} of ${info.logical} cannot reference ${reference.table}` : null;
}

/** Finds the row of a reference, once. The references inside its values are found first. */
async function resolve(api: ServerApi, reference: Reference, server: ServerState): Promise<Resolved> {
  const id = referenceId(reference);
  const found = server.references.get(id) ?? await find(api, reference, server);
  server.references.set(id, found);
  return found;
}

async function find(api: ServerApi, { table, by, values: given }: Reference, server: ServerState): Promise<Resolved> {
  const target = await readTable(api, table, server.infos);
  if (!target) return { error: `table ${table} not found in the environment` };
  const columns = [...given.keys()];
  const missing = missingColumns(target, columns);
  const error = by === 'key' ? keyError(target, table, columns) : missing.length ? notFound(missing, table) : null;
  if (error) return { error };
  const nested: Reference[] = [];
  for (const [column, value] of given) {
    const wrong = nestedError(target, column, value);
    if (wrong !== null) return { error: wrong };
    const reference = referenceOf(value);
    if (!reference) continue;
    nested.push(reference);
    const found = await resolve(api, reference, server);
    if ('error' in found) return found;
  }
  const values = keyValues(given, columns, server.references);
  if (by === 'key') {
    if (!values) return { id: null };
    if (nested.length) {
      const [row] = await api.getAll(api.query(target.set, { select: target.pk, filter: equalities(target, values), top: '2' }));
      return { id: row === undefined ? null : str(item(row, target.pk)) };
    }
    const row = await api.getOrNull(`${target.set}(${keyAddress(target, values)})?$select=${target.pk}`);
    return { id: truthy(row) ? str(item(row, target.pk)) : null };
  }
  const query = values && api.query(target.set, { select: target.pk, filter: equalities(target, values), top: '2' });
  const [row, other] = query ? await api.getAll(query, ANNOTATIONS) : [];
  if (row === undefined || other !== undefined) {
    return { error: `match on ${table} found ${row === undefined ? 'no row' : 'several rows'} — it must find exactly one` };
  }
  return { id: str(item(row, target.pk)) };
}

export async function readServer(api: ServerApi, model: Model, userId: string): Promise<ServerState> {
  const server: ServerState = { tables: new Map(), infos: new Map(), references: new Map(), privilege: true };
  for (const [name, spec] of model.tables) {
    const table: TableState = { error: null, rows: new Map(), filtered: null, states: null, cascade: [], bypass: null };
    server.tables.set(name, table);
    const info = await readTable(api, name, server.infos);
    table.error = tableError(info, spec);
    if (table.error !== null || !info) continue;
    for (const row of spec.rows.values()) {
      for (const column of spec.key) {
        const reference = referenceOf(row.get(column) ?? null);
        if (reference) await resolve(api, reference, server);
      }
    }
    try {
      Object.assign(table, await readRows(api, info, spec, server.references));
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 400) throw error;
      table.error = `Dataverse rejected the query (check delete_filter and column names): ${error.detail}`;
      continue;
    }
    if (spec.deletion === 'deactivate') table.states = await readStates(api, name);
    if (spec.deletion === 'delete') table.cascade = await deleteCascades(api, name);
    if (spec.bypass.length) table.bypass = await bypassedLogic(api, name, spec.bypass);
    for (const [, reference] of references(spec)) await resolve(api, reference, server);
  }
  if ([...model.tables.values()].some(skipsCustomLogic)) server.privilege = await hasBypassPrivilege(api, userId);
  return server;
}
