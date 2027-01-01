/** `deletion: solution`: what the environment holds, in the solution, that the model no longer declares.
 *
 * A component is deleted only when dvac could have written it itself: in the solution, not installed by a
 * managed solution, with the prefix of the publisher, of a type the format describes. Anything else is
 * kept, with the reason. A component that something else uses blocks the plan. */
import type { Api } from '../core/api.ts';
import { odataText } from '../core/api.ts';
import { ApiError } from '../core/errors.ts';
import { elements, equal, get, item, lower, sortText, str, truthy } from '../core/python.ts';
import type { Dict, Value } from '../core/python.ts';
import { COMPONENT, CUSTOM_OPTION_MIN, baseText, isExisting, modelLcid, prefixes, stateName } from './model.ts';
import type { Model } from './model.ts';
import type { ServerRelationship, ServerState, ServerTable } from './server.ts';

export type RemovalKind = 'n:n' | 'key' | 'option' | 'status' | 'target' | 'column' | 'table' | 'choice';

/** A component the model doesn't declare. */
export interface Removal {
  kind: RemovalKind;
  name: string;
  detail: string;
  table?: string;
  column?: string;
  choice?: string;
  target?: string;
  value?: Value;
  /** MetadataId, null for an option, which has none. */
  id: string | null;
  /** Relationships that go with a lookup. */
  relationships: string[];
  /** Why dvac keeps it. */
  kept: string | null;
  /** A key the model declares with other columns: deleted, then created again. */
  replaced?: boolean;
  /** What uses it and is not deleted by the same plan. */
  usedBy: string[];
  /** Rows, or rows that hold a value; null when it can't be counted, absent when there is nothing to lose. */
  rows?: number | null;
}

type RemovalApi = Pick<Api, 'get' | 'getOrNull' | 'query'>;

export const deletesFromSolution = (meta: Value): boolean => get(meta, 'deletion') === 'solution';

const NOT_IN_SOLUTION = 'not in the solution';
const MANAGED = 'installed by a managed solution';
/** The Web API counts up to this number. */
export const MAX_COUNT = 5000;

/** Whether the solution holds a relationship: itself, or with everything one of its tables holds. */
export const holdsRelationship = (server: ServerState, { id, tables }: ServerRelationship): boolean =>
  !id || server.components.has(id.toLowerCase()) || tables.some((name) => {
    const table = server.tables.get(name) ?? server.otherTables?.get(name);
    return !!table?.metadataId && server.wholeTables?.has(table.metadataId.toLowerCase()) === true;
  });

/** Everything the model could declare and doesn't, in the order of the deletes. */
export function undeclared(model: Model, server: ServerState): Removal[] {
  const found: Removal[] = [];
  const base = modelLcid(model.meta);
  const [prefix] = prefixes(model.meta);
  const has = (id: string | null | undefined): boolean => !!id && server.components.has(id.toLowerCase());
  const add = (r: Omit<Removal, 'relationships' | 'usedBy'> & { relationships?: string[] }): void => {
    found.push({ relationships: [], usedBy: [], ...r });
  };
  const reasonOf = (...reasons: [boolean | undefined, string][]): string | null => reasons.find(([is]) => is)?.[1] ?? null;

  const options = (
    owner: { name: string; fields: Pick<Removal, 'table' | 'column' | 'choice'> }, specs: Value, have: Dict, kept: string | null,
  ): void => {
    const declared = elements(specs).map((o) => item(o, 'value'));
    for (const [value, text] of have) {
      if (declared.some((d) => equal(d, value))) continue;
      add({ kind: 'option', name: `${owner.name}:${str(value)}`, ...owner.fields, value, detail: baseText(text, base), id: null, kept });
    }
  };

  const declaredRelationships = new Set([...model.relationships?.keys() ?? []].map(lower));
  const keptRelationships: ServerRelationship[] = [];
  for (const [name, relationship] of server.relationships) {
    if (declaredRelationships.has(name)) continue;
    const kept = reasonOf(
      [!name.startsWith(`${prefix}_`), 'without the publisher prefix'], [relationship.managed, MANAGED],
      [!holdsRelationship(server, relationship), NOT_IN_SOLUTION],
    );
    if (kept !== null) keptRelationships.push(relationship);
    add({ kind: 'n:n', name: relationship.name, detail: relationship.tables.join(' ↔ '), id: relationship.id ?? null, kept });
  }

  const modelTables = new Map(model.tables.map((t) => [lower(item(t, 'key')), t]));
  for (const [logical, table] of server.tables) {
    const spec = modelTables.get(logical);
    if (!spec) continue;
    const key = str(item(spec, 'key'));
    const whole = !!table.metadataId && server.wholeTables?.has(table.metadataId.toLowerCase());
    const inSolution = (id: string | null | undefined): boolean => whole || has(id);

    const keys = new Map(elements(get(spec, 'keys')).map((k) => [lower(item(k, 'schema_name')), k]));
    for (const [name, columns] of table.keys) {
      const declared = keys.get(name);
      const replaced = declared !== undefined;
      if (replaced && equal(columns, sortText(elements(item(declared, 'columns')).map(lower)))) continue;
      const info = table.keyInfo?.get(name);
      add({
        kind: 'key', name: declared ? str(item(declared, 'schema_name')) : name, table: key, detail: `(${columns.join(', ')})`, id: info?.id ?? null,
        kept: reasonOf(
          [!name.startsWith(`${prefix}_`), 'without the publisher prefix'], [info?.managed, MANAGED], [!inSolution(info?.id), NOT_IN_SOLUTION],
        ),
        ...(replaced ? { replaced } : {}),
      });
    }

    const reasons = elements(get(spec, 'status_reasons')).map((r) => Number(item(r, 'value')));
    for (const [value, { label, state, managed }] of table.statuses ?? []) {
      if (value < CUSTOM_OPTION_MIN || reasons.includes(value)) continue;
      add({
        kind: 'status', name: `statuscode:${value}`, table: key, value, detail: `${baseText(label, base)} (${str(stateName(state))})`, id: null,
        kept: reasonOf([managed, MANAGED], [table.managed && !isExisting(spec), MANAGED], [!inSolution(table.statusId), NOT_IN_SOLUTION]),
      });
    }

    for (const [name, spelling] of [...(get(spec, 'columns') as Dict | null) ?? []].map(([n]): [string, string] => [lower(n), str(n)])) {
      const column = table.columns.get(name);
      if (!column) continue;
      const declared = get(get(spec, 'columns'), spelling);
      const kept = reasonOf([table.managedColumns?.has(name), MANAGED], [!inSolution(textOf(get(column, 'metadata_id'))), NOT_IN_SOLUTION]);
      if (truthy(get(declared, 'options')) && truthy(get(column, 'options'))) {
        options({ name: spelling, fields: { table: key, column: spelling } }, get(declared, 'options'), get(column, 'options') as Dict, kept);
      }
      const ids = get(column, 'relationship_ids');
      const target = get(declared, 'target');
      if (!Array.isArray(target) && typeof target !== 'string') continue;
      const wanted = (Array.isArray(target) ? target : [target]).map((t) => lower(typeof t === 'string' ? t : item(t, 'table')));
      const all = truthy(ids) ? [...(ids as Dict)] : [];
      // Without a common target, the change is blocked: it is not a removal.
      if (!all.some(([t]) => wanted.includes(str(t)))) continue;
      for (const [t, id] of all) {
        if (wanted.includes(str(t))) continue;
        add({ kind: 'target', name: spelling, table: key, target: str(t), detail: `→ ${str(t)}`, id: textOf(id), kept });
      }
    }

    for (const { name, type, id, managed, problem, relationships } of table.unmanagedColumns) {
      add({
        kind: 'column', name, table: key, detail: type, id: id ?? null, relationships: relationships ?? [],
        kept: reasonOf([!!problem, problem ?? ''], [managed, MANAGED], [!inSolution(id), NOT_IN_SOLUTION]),
      });
    }
  }

  for (const logical of server.scopeTables) {
    if (modelTables.has(logical)) continue;
    const table = server.otherTables?.get(logical);
    add({
      kind: 'table', name: logical, detail: '', id: table?.metadataId ?? null,
      kept: table ? reasonOf([!has(table.metadataId), NOT_IN_SOLUTION], [table.managed, MANAGED]) ?? holdsUnknown(table, keptRelationships.filter((r) => r.tables.includes(logical))) : 'not read',
    });
  }

  const choices = new Map([...model.choices].map(([n, spec]) => [lower(n), [str(n), spec] as const]));
  for (const [name, have] of server.choices) {
    const kept = reasonOf([have.managed, MANAGED], [!has(have.metadataId), NOT_IN_SOLUTION]);
    const declared = choices.get(name);
    if (declared) options({ name: declared[0], fields: { choice: declared[0] } }, item(declared[1], 'options'), have.options, kept);
    else if (server.scopeChoices.includes(name)) add({ kind: 'choice', name, detail: `${have.options.size} options`, id: have.metadataId ?? null, kept });
  }
  return found;
}

const textOf = (v: Value): string | null => (typeof v === 'string' ? v : null);

/** What the format can't describe in a table: to delete the table would delete it too. */
function holdsUnknown(table: ServerTable, relationships: readonly ServerRelationship[]): string | null {
  if (!['standard', 'activity', 'elastic'].includes(table.table_type)) return `dvac can't describe a ${table.table_type} table`;
  const held = [
    ...table.unmanagedColumns.filter((c) => c.problem ?? c.managed).map((c) => `column ${c.name} (${c.problem ?? MANAGED})`),
    ...relationships.map((r) => `relationship ${r.name} (${r.tables.join(' ↔ ')})`),
  ];
  return held.length ? `it holds what dvac doesn't manage: ${held.join(', ')}` : null;
}

// ------------------------------------------------------------------------- //
// What uses a component, and what is lost with it
// ------------------------------------------------------------------------- //
const TYPE_OF: Partial<Record<RemovalKind, number>> = {
  'n:n': COMPONENT.relationship, key: COMPONENT.key, target: COMPONENT.relationship, column: COMPONENT.column, table: COMPONENT.table, choice: COMPONENT.choice,
};
/** `dependencytype` of what disappears with the component. */
const INTERNAL = 1;

/** How to name what uses a component. */
const NAMED: Record<number, [what: string, set: string]> = {
  24: ['form', 'systemforms'], 60: ['form', 'systemforms'], 26: ['view', 'savedqueries'], 59: ['chart', 'savedqueryvisualizations'],
  29: ['process or flow', 'workflows'], 92: ['plug-in step', 'sdkmessageprocessingsteps'], 80: ['app', 'appmodules'],
  300: ['canvas app', 'canvasapps'],
};
const KINDS: Record<number, string> = {
  1: 'table', 2: 'column', 3: 'relationship', 9: 'Choice', 10: 'relationship', 14: 'key', 44: 'duplicate detection rule', 46: 'mapping',
  47: 'column mapping', 61: 'web resource', 70: 'column security profile', 71: 'column permission',
};

async function nameOf(api: RemovalApi, type: number, id: string, known: ReadonlyMap<string, string>): Promise<string> {
  const component = known.get(id);
  if (component !== undefined) return component;
  const [what, set] = NAMED[type] ?? [];
  if (what === undefined || set === undefined) return `${KINDS[type] ?? `component of type ${type}`} ${id}`;
  try {
    const row = await api.getOrNull(`${set}(${id})?$select=name`);
    if (row !== null) return `${what} "${str(get(row, 'name'))}"`;
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
  }
  return `${what} ${id}`;
}

/** Names of the columns and tables that were read, by id. */
function knownNames(server: ServerState): Map<string, string> {
  const names = new Map<string, string>();
  for (const [logical, table] of [...server.tables, ...server.otherTables ?? []]) {
    if (table.metadataId) names.set(table.metadataId.toLowerCase(), `table ${logical}`);
    for (const [column, have] of table.columns) names.set(str(get(have, 'metadata_id')).toLowerCase(), `column ${logical}.${column}`);
    for (const { name, id } of table.unmanagedColumns) if (id) names.set(id.toLowerCase(), `column ${logical}.${name}`);
  }
  return names;
}

/** Formula columns of the model: they are updated before the deletes, and the model is valid without what is deleted. */
function modelFormulas(server: ServerState): Set<string> {
  return new Set([...server.tables.values()].flatMap((t) => [...t.columns.values()])
    .filter((c) => get(c, 'type') === 'formula').map((c) => str(get(c, 'metadata_id')).toLowerCase()));
}

async function count(api: RemovalApi, table: Pick<ServerTable, 'set' | 'pk'>, filter: string): Promise<number | null> {
  try {
    const answer = await api.get(`${api.query(table.set ?? '', { select: table.pk ?? '', filter, top: '1' })}&$count=true`);
    const found = get(answer, '@odata.count');
    return typeof found === 'number' ? found : null;
  } catch (error) {
    if (error instanceof ApiError) return null;
    throw error;
  }
}

/** Links of a many-to-many relationship: the rows of its hidden table. */
async function countLinks(api: RemovalApi, intersect: string): Promise<number | null> {
  const row = await api.getOrNull(`EntityDefinitions(LogicalName=${odataText(intersect)})?$select=EntitySetName,PrimaryIdAttribute`);
  return row === null ? null : count(api, { set: str(get(row, 'EntitySetName')), pk: str(get(row, 'PrimaryIdAttribute')) }, '');
}

function columnFilter({ name, detail }: Removal): string {
  return `${detail === 'lookup' ? `_${name}_value` : name} ne null`;
}

/** Reads what uses each component that would be deleted, and counts the rows lost. Orders the deletes. */
export async function readRemovals(api: RemovalApi, model: Model, server: ServerState): Promise<Removal[]> {
  const found = undeclared(model, server);
  const going = found.filter((r) => r.kept === null);
  const owners = new Map<string, Removal>();
  for (const r of going) {
    // A table takes its columns, its lookups and its keys with it. Dataverse doesn't say which table a relationship belongs to.
    const table = r.kind === 'table' ? server.otherTables?.get(r.name) : undefined;
    const held = table ? [...table.unmanagedColumns.flatMap((c) => [c.id, ...c.relationships ?? []]), ...[...table.keyInfo?.values() ?? []].map((k) => k.id)] : [];
    for (const id of [r.id, ...r.relationships, ...held]) if (id && !owners.has(id.toLowerCase())) owners.set(id.toLowerCase(), r);
  }
  const names = knownNames(server);
  const formulas = modelFormulas(server);
  /** Deletes that must come first. */
  const before = new Map<Removal, Set<Removal>>();

  for (const r of going) {
    const type = TYPE_OF[r.kind];
    if (type === undefined || r.id === null) continue;
    const first = new Set<Removal>();
    before.set(r, first);
    const used = new Set<string>();
    const asked: [string, number][] = [[r.id, type], ...r.relationships.map((id): [string, number] => [id, COMPONENT.relationship])];
    for (const [id, componentType] of asked) {
      const answer = await api.get(`RetrieveDependenciesForDelete(ObjectId=${id},ComponentType=${componentType})`);
      for (const d of elements(get(answer, 'value'))) {
        if (equal(get(d, 'dependencytype'), INTERNAL)) continue;
        const user = lower(item(d, 'dependentcomponentobjectid'));
        const parent = str(get(d, 'dependentcomponentparentid') ?? '').toLowerCase();
        const owner = owners.get(user) ?? owners.get(parent);
        if (owner) {
          if (owner !== r) first.add(owner);
        } else if (!formulas.has(user)) used.add(await nameOf(api, Number(get(d, 'dependentcomponenttype')), user, names));
      }
    }
    r.usedBy = sortText(used);
    if (r.kind === 'n:n') r.rows = await countLinks(api, server.relationships.get(r.name.toLowerCase())?.intersect ?? '');
    const table = server.tables.get((r.table ?? '').toLowerCase()) ?? server.otherTables?.get(r.name);
    if (!table) continue;
    if (r.kind === 'table') r.rows = await count(api, table, '');
    else if (r.kind === 'column' && r.detail !== 'formula') r.rows = await count(api, table, columnFilter(r));
  }

  // What uses a component is deleted before it.
  const ordered: Removal[] = [];
  const state = new Map<Removal, 'visiting' | 'done'>();
  const visit = (r: Removal): void => {
    if (state.has(r)) {
      if (state.get(r) === 'visiting') r.usedBy = [...r.usedBy, 'another component this plan deletes, which it uses too: delete the column that links them first'];
      return;
    }
    state.set(r, 'visiting');
    for (const other of before.get(r) ?? []) visit(other);
    state.set(r, 'done');
    ordered.push(r);
  };
  for (const r of found) visit(r);
  return ordered;
}
