/** The model compared with the state of the environment: actions, blocked changes, unmanaged components. */
import type { Json } from '../core/json.ts';
import type { PlanDiff } from '../core/plan.ts';
import {
  elements, equal, findKey, get, has, hashKey, isNumber, item, length, lower, sortText, sortValues, str,
  toNumber, truthy,
} from '../core/python.ts';
import type { Dict, Value } from '../core/python.ts';
import { CASCADE_ACTIONS, cascadeLabel, expandCascade } from './cascade.ts';
import { formulaOrder, normaliseFormula } from './formula.ts';
import {
  COMPONENT, CUSTOM_OPTION_MIN, LABEL_FIELDS, baseText, columnKind, desiredColumn, isExisting, labelChange, localized, lookupTargets,
  modelLcid, prefixes, primaryColumn, relatedTables, stateCode, stateName, usedLanguages,
} from './model.ts';
import type { Model } from './model.ts';
import { MAX_COUNT, holdsRelationship } from './removal.ts';
import type { Removal } from './removal.ts';
import type { ServerState, ServerStatus, ServerTable } from './server.ts';

/** Phase order of the actions of a plan. */
const PHASES = ['choice', 'option', 'table', 'status', 'column', 'lookup', 'target', 'n:n', 'formula', 'key'] as const;
export type Kind = (typeof PHASES)[number];
/** What is part of another component: to create one changes that component. */
const PART_OF: readonly Kind[] = ['option', 'status', 'target'];

/** Order of the deletes, after every other action. The keys go first: they free their columns. */
const DELETES: readonly Kind[] = ['n:n', 'target', 'option', 'status', 'column', 'table', 'choice'];
const phaseOf = ({ op, kind }: Pick<Action, 'op' | 'kind'>): number =>
  op !== 'delete' ? PHASES.indexOf(kind) : kind === 'key' ? -1 : PHASES.length + DELETES.indexOf(kind);

/** `[on the server, in the model]` by field. */
export type Changes = Record<string, [Json, Json]>;

/** One step of a plan. The key order is the one of the plan file. */
export type Action = {
  op: 'create' | 'update' | 'delete';
  kind: Kind;
  name: string;
  table?: string;
  detail?: string;
  choice?: string;
  /** Column that holds the option of a local Choice. */
  column?: string;
  /** Table a relationship of a polymorphic lookup points to. */
  target?: string;
  value?: Value;
  label?: Dict | null;
  color?: Value;
  /** `statecode` of a status reason. */
  state?: Value;
  relationship?: Value;
  changes?: Changes;
  type?: Value;
  /** What a delete is about: its MetadataId. */
  id?: string | null;
  /** The relationship to delete, which takes its lookup with it. */
  relationship_id?: string;
  /** The component exists but isn't in the solution: its component type. */
  solution_component?: number;
};

export type Blocked = { kind: string; name: string; field: string; server: Json; model: Json; reason: string };
export type Unmanaged = { kind: string; name: string; detail?: string; kept?: string };

export type Diff = PlanDiff<Action, Blocked, Unmanaged>;

/** Fields whose change cannot be applied in place. */
const IMMUTABLE_COLUMN: [string, string][] = [
  ['type', 'column type cannot be changed in place (needs a new column + data migration)'],
  ['result_type', 'the result type of a formula column cannot be changed in place'],
  ['choice', 'the Choice of a column cannot be changed in place'],
  ['max_size_kb', 'file/image max size cannot be changed after creation'],
];
const UPDATABLE_COLUMN = [
  'formula', 'label', 'description', 'required_level', 'auditing', 'searchable', 'max_length', 'min', 'max',
  'precision', 'precision_source', 'format', 'default', 'display', 'true_label', 'false_label', 'primary_image',
];

/** Equality of two field values; numbers are compared with a tolerance. */
export function same(a: Value, b: Value): boolean {
  if (isNumber(a) && isNumber(b) && typeof a !== 'boolean') {
    const [x, y] = [toNumber(a), toNumber(b)];
    return Math.abs(x - y) <= 1e-9 * Math.max(1, Math.abs(x), Math.abs(y));
  }
  return equal(a, b);
}

export function createDetail(spec: Value): string {
  const type = item(spec, 'type');
  if (type === 'lookup') {
    const target = item(spec, 'target');
    if (typeof target === 'string') return `→ ${target} (cascade ${cascadeLabel(expandCascade(item(spec, 'cascade')))})`;
    return [...lookupTargets(spec)].map(([name, cascade]) => targetDetail(name, cascade)).join(', ');
  }
  if (has(spec, 'options')) return `${str(type)} (local, ${elements(item(spec, 'options')).length} options)`;
  if (type === 'formula') {
    const formula = normaliseFormula(item(spec, 'formula'));
    const short = length(formula) <= 60 ? formula : `${Array.from(formula).slice(0, 57).join('')}...`;
    return `${str(item(spec, 'result_type'))} = ${short}`;
  }
  return str(type);
}

const targetDetail = (name: string, cascade: Dict): string => `→ ${name} (cascade ${cascadeLabel(cascade)})`;
const keyDetail = (key: Value): string => `(${elements(item(key, 'columns')).map(str).join(', ')})`;

/** Label fields declared in the model that differ from the server. */
function labelChanges(server: { [field: string]: unknown }, spec: Value, fields: readonly string[], base: number): Changes {
  const changes: Changes = {};
  for (const field of fields) {
    if (!has(spec, field)) continue;
    const change = labelChange(server[field] as Value, get(spec, field), base);
    if (change) changes[field] = change;
  }
  return changes;
}

const any = (changes: Changes): boolean => Object.keys(changes).length > 0;

export function diff(model: Model, server: ServerState): Diff {
  const out: Diff = { actions: [], blocked: [], unmanaged: [] };
  const base = modelLcid(model.meta);
  const outsideSolution = (component: { metadataId?: string }): boolean =>
    !!component.metadataId && !server.components.has(component.metadataId.toLowerCase());

  // ── Global Choices ───────────────────────────────────────────────────────
  for (const [key, spec] of model.choices) {
    const name = str(key);
    const have = server.choices.get(name.toLowerCase());
    if (have === undefined) {
      out.actions.push({ op: 'create', kind: 'choice', name, detail: `${elements(item(spec, 'options')).length} options` });
      continue;
    }
    const changes = labelChanges({ ...have }, spec, ['label', 'description'], base);
    if (any(changes)) out.actions.push({ op: 'update', kind: 'choice', name, changes });
    if (outsideSolution(have)) {
      out.actions.push({
        op: 'update', kind: 'choice', name, changes: { solution: ['absent', 'present'] }, solution_component: 9,
      });
    }
    diffOptions(out, { name, fields: { choice: name } }, elements(item(spec, 'options')), have, base);
  }
  const choiceNames = new Set([...model.choices.keys()].map(lower));
  for (const name of server.scopeChoices) if (!choiceNames.has(name)) out.unmanaged.push({ kind: 'choice', name });

  // ── Tables, columns, lookups, keys ───────────────────────────────────────
  const tableNames = new Set<string>();
  for (const table of model.tables) {
    const key = str(item(table, 'key'));
    tableNames.add(key.toLowerCase());
    const have = server.tables.get(key.toLowerCase());
    if (have === undefined) {
      if (isExisting(table)) {
        out.blocked.push({
          kind: 'table', name: key, field: 'existing', server: 'absent', model: 'present',
          reason: 'the table does not exist in this environment, and dvac only creates tables of the publisher',
        });
      } else createTable(out, key, table, base);
      continue;
    }
    if (!isExisting(table)) diffTable(out, key, table, have, base);
    if (outsideSolution(have)) {
      out.actions.push({
        op: 'update', kind: 'table', name: key, changes: { solution: ['absent', 'present'] }, solution_component: 1,
      });
    }
    const columns = get(table, 'columns');
    const inSolution = (id: Value): boolean => !truthy(id) || server.components.has(lower(id)) ||
      server.wholeTables?.has((have.metadataId ?? '').toLowerCase()) === true || outsideSolution(have) && !isExisting(table);
    for (const name of formulaOrder(columns)) {
      const spec = item(columns, name);
      diffColumn(out, key, name, spec, have, base);
      const column = have.columns.get(name.toLowerCase());
      if (column && !inSolution(get(column, 'metadata_id'))) {
        out.actions.push({
          op: 'update', kind: columnKind(spec), name, table: key, changes: { solution: ['absent', 'present'] }, solution_component: 2,
        });
      }
    }
    diffStatuses(out, key, table, have, base);
    for (const { name, type } of have.unmanagedColumns) {
      out.unmanaged.push({ kind: 'column', name: `${key}.${name}`, detail: type });
    }
    diffKeys(out, key, table, have);
  }
  for (const name of server.scopeTables) if (!tableNames.has(name)) out.unmanaged.push({ kind: 'table', name });

  diffRelationships(out, model, server, tableNames);

  // A component a managed solution installed changes in its source environment: here the change
  // would only add an unmanaged layer over it. Adding it to the solution, or a column to it, is fine.
  const existingTables = new Set(model.tables.filter(isExisting).map((t) => lower(item(t, 'key'))));
  const managed = (a: Action): boolean => {
    if (a.kind === 'n:n') return server.relationships.get(a.name.toLowerCase())?.managed === true;
    if (a.kind === 'choice') return server.choices.get(a.name.toLowerCase())?.managed === true;
    if (a.kind === 'option' && a.choice !== undefined) return server.choices.get(a.choice.toLowerCase())?.managed === true;
    const table = server.tables.get((a.table ?? a.name).toLowerCase());
    if (a.kind === 'table') return table?.managed === true;
    if (a.kind === 'status') {
      const status = table?.statuses?.get(Number(a.value));
      return status ? status.managed === true : table?.managed === true && !existingTables.has((a.table ?? '').toLowerCase());
    }
    return table?.managedColumns?.has((a.column ?? a.name).toLowerCase()) === true;
  };
  const refused = out.actions.filter((a) => a.solution_component === undefined && (a.op === 'update' || PART_OF.includes(a.kind)) && managed(a));
  out.actions = out.actions.filter((a) => !refused.includes(a));
  for (const a of refused) {
    out.blocked.push({
      kind: a.kind, name: a.table === undefined ? a.name : `${a.table}.${a.name}`, field: 'managed', server: 'managed', model: 'changed',
      reason: 'installed by a managed solution: change it in its source environment, not here',
    });
  }

  if (server.removals) remove(out, server.removals);
  // Stable: keeps the model order within a phase.
  out.actions.sort((a, b) => phaseOf(a) - phaseOf(b));
  return out;
}

/** Many-to-many relationships. */
function diffRelationships(out: Diff, model: Model, server: ServerState, tables: ReadonlySet<string>): void {
  const [prefix, scope] = prefixes(model.meta);
  const declared = new Set<string>();
  for (const [key, spec] of model.relationships ?? []) {
    const name = str(key);
    declared.add(name.toLowerCase());
    const have = server.relationships.get(name.toLowerCase());
    if (have === undefined) {
      out.actions.push({ op: 'create', kind: 'n:n', name, detail: elements(item(spec, 'tables')).map(str).join(' ↔ ') });
      continue;
    }
    const fixed: [field: string, server: string, model: string][] = [
      ['tables', sortText(have.tables).join(', '), sortText(relatedTables(spec)).join(', ')],
      ['intersect', have.intersect, has(spec, 'intersect') ? lower(get(spec, 'intersect')) : have.intersect],
    ];
    for (const [field, before, after] of fixed) {
      if (before === after) continue;
      out.blocked.push({
        kind: 'n:n', name, field, server: before, model: after,
        reason: `the ${field === 'tables' ? 'tables' : 'hidden table'} of a many-to-many relationship cannot be changed (needs a relationship with another name)`,
      });
    }
    const searchable = get(spec, 'searchable');
    if (searchable !== null && have.searchable !== null && searchable !== have.searchable) {
      out.actions.push({ op: 'update', kind: 'n:n', name, changes: { searchable: [have.searchable, searchable] } });
    }
    if (!holdsRelationship(server, have)) {
      out.actions.push({
        op: 'update', kind: 'n:n', name, changes: { solution: ['absent', 'present'] }, solution_component: COMPONENT.relationship,
      });
    }
  }
  for (const [name, { name: shown, managed, tables: related }] of server.relationships) {
    if (declared.has(name)) continue;
    // Those another product installed are not the project's.
    if (managed && !name.startsWith(`${prefix}_`)) continue;
    if (name.startsWith(scope) || related.some((t) => tables.has(t))) out.unmanaged.push({ kind: 'n:n', name: shown, detail: related.join(' ↔ ') });
  }
}

/** What holds a list of options: a global Choice, or the column of a local one. */
interface OptionOwner {
  name: string;
  fields: Pick<Action, 'choice' | 'table' | 'column'>;
}

/** Changes of the label and of the color of an option, or of a status reason. */
function optionChanges(spec: Value, label: Value, color: Value | undefined, base: number): Changes {
  const changes: Changes = {};
  const change = labelChange(label, item(spec, 'label'), base);
  if (change) changes.label = change;
  const wanted = get(spec, 'color');
  if (truthy(wanted) && color !== undefined && str(color).toLowerCase() !== str(wanted).toLowerCase()) changes.color = [color, wanted];
  return changes;
}

const colorOf = (spec: Value): Pick<Action, 'color'> => (truthy(get(spec, 'color')) ? { color: get(spec, 'color') } : {});

function diffOptions(
  out: Diff, { name, fields }: OptionOwner, specs: readonly Value[], have: { options: Dict; colors?: Dict }, base: number,
): void {
  const declared = new Set<string>();
  for (const option of specs) {
    const value = item(option, 'value');
    const label = item(option, 'label');
    declared.add(hashKey(value));
    const common = { kind: 'option', name: `${name}:${str(value)}`, ...fields, value } as const;
    if (findKey(have.options, value) === undefined) {
      out.actions.push({ op: 'create', ...common, label: localized(label, base), ...colorOf(option), detail: `"${baseText(label, base)}"` });
      continue;
    }
    const changes = optionChanges(option, get(have.options, value), have.colors && get(have.colors, value), base);
    if (any(changes)) out.actions.push({ op: 'update', ...common, changes });
  }
  for (const value of sortValues([...have.options.keys()].filter((v) => !declared.has(hashKey(v))))) {
    out.unmanaged.push({
      kind: 'option', name: `${fields.table === undefined ? '' : `${fields.table}.`}${name}:${str(value)}`,
      detail: baseText(get(have.options, value), base),
    });
  }
}

const statusName = (value: Value): string => `statuscode:${str(value)}`;

function diffStatuses(out: Diff, table: string, model: Dict, have: Pick<ServerTable, 'statuses'>, base: number): void {
  const declared = new Set<number>();
  for (const reason of elements(get(model, 'status_reasons'))) {
    const value = item(reason, 'value');
    const label = item(reason, 'label');
    const state = stateCode(item(reason, 'state'));
    declared.add(Number(value));
    const common = { kind: 'status', name: statusName(value), table, value } as const;
    const block = (field: string, server: Json, wanted: Json, why: string): void => {
      out.blocked.push({ kind: 'status', name: `${table}.${statusName(value)}`, field, server, model: wanted, reason: why });
    };
    const found = have.statuses?.get(Number(value));
    if (found === undefined) {
      if (Number(value) < CUSTOM_OPTION_MIN) {
        block('value', 'absent', value, `Dataverse has no such built-in status reason; custom values start at ${CUSTOM_OPTION_MIN}`);
        continue;
      }
      out.actions.push({
        op: 'create', ...common, label: localized(label, base), ...colorOf(reason), state,
        detail: `"${baseText(label, base)}" (${str(stateName(state))})`,
      });
      continue;
    }
    if (!equal(found.state, state)) {
      block('state', stateName(found.state), stateName(state), 'a status reason cannot move to another status');
      continue;
    }
    const changes = optionChanges(reason, found.label, found.color, base);
    if (any(changes)) out.actions.push({ op: 'update', ...common, changes });
  }
  for (const [value, { label, state }] of have.statuses ?? []) {
    if (declared.has(value) || value < CUSTOM_OPTION_MIN) continue;
    out.unmanaged.push({ kind: 'status', name: `${table}.${statusName(value)}`, detail: `${baseText(label, base)} (${str(stateName(state))})` });
  }
}

/** The status reasons Dataverse gives a new table. Their labels depend on the environment. */
const builtInStatuses = (): Map<number, ServerStatus> =>
  new Map([[1, { label: new Map(), state: 0 }], [2, { label: new Map(), state: 1 }]]);

function createTable(out: Diff, key: string, table: Dict, base: number): void {
  const columns = get(table, 'columns');
  const primary = primaryColumn(columns);
  const type = str(item(item(columns, primary), 'type'));
  out.actions.push({ op: 'create', kind: 'table', name: key, detail: `primary ${primary}: ${type}` });
  for (const name of formulaOrder(columns)) {
    if (name === primary) continue;
    const spec = item(columns, name);
    out.actions.push({ op: 'create', kind: columnKind(spec), name, table: key, detail: createDetail(spec) });
  }
  diffStatuses(out, key, table, { statuses: builtInStatuses() }, base);
  for (const k of elements(get(table, 'keys'))) createKey(out, key, k);
}

function createKey(out: Diff, table: string, key: Value): void {
  out.actions.push({ op: 'create', kind: 'key', name: str(item(key, 'schema_name')), table, detail: keyDetail(key) });
}

function diffTable(out: Diff, key: string, table: Dict, have: ServerTable, base: number): void {
  const block = (field: string, server: Json, model: Json, reason: string): void => {
    out.blocked.push({ kind: 'table', name: key, field, server, model, reason });
  };
  for (const [field, fallback] of [['ownership', 'user'], ['table_type', 'standard']] as const) {
    const want = get(table, field, fallback);
    if (have[field] !== want) block(field, have[field], want, `table ${field} cannot be changed after creation`);
  }
  const primary = primaryColumn(get(table, 'columns')).toLowerCase();
  if (have.primary !== primary) block('primary', have.primary, primary, 'the primary name column cannot be changed');
  const changes = labelChanges({ ...have }, table, ['label', 'label_plural', 'description'], base);
  const audited = truthy(get(table, 'auditing'));
  if (have.auditing !== null && have.auditing !== audited) changes.auditing = [have.auditing, audited];
  if (any(changes)) out.actions.push({ op: 'update', kind: 'table', name: key, changes });
}

function diffColumn(out: Diff, table: string, name: string, spec: Value, server: ServerTable, base: number): void {
  const want = desiredColumn(spec);
  const have = server.columns.get(name.toLowerCase());
  const kind = columnKind(spec);
  if (have === undefined) {
    out.actions.push({ op: 'create', kind, name, table, detail: createDetail(spec) });
    return;
  }
  const block = (field: string, reason: string): void => {
    out.blocked.push({
      kind, name: `${table}.${name}`, field, server: get(have, field), model: get(want, field), reason,
    });
  };
  const retyped = !equal(get(have, 'type'), get(want, 'type'));
  let blocked = false;
  for (const [field, reason] of IMMUTABLE_COLUMN) {
    if (field === 'result_type' && retyped) continue; // the type change is already blocked
    if (has(want, field) && !same(get(have, field), get(want, field))) {
      block(field, reason);
      blocked = true;
    }
  }
  if (has(want, 'targets')) blocked = !diffTargets(out, table, name, item(want, 'targets') as Dict, have) || blocked;
  if (blocked) return;
  if (has(spec, 'options')) {
    const server = { options: item(have, 'options') as Dict, colors: get(have, 'colors') as Dict };
    diffOptions(out, { name, fields: { table, column: name } }, elements(item(spec, 'options')), server, base);
  }

  const changes: Changes = {};
  if (has(want, 'behavior') && get(have, 'behavior') !== get(want, 'behavior')) {
    if (get(have, 'behavior') === 'userlocal') changes.behavior = [get(have, 'behavior'), get(want, 'behavior')];
    else block('behavior', 'DateTime behavior can only change once, from userlocal');
  }
  for (const field of UPDATABLE_COLUMN) {
    if (!has(want, field) || (field === 'required_level' && get(have, field) === 'system')) continue;
    if (LABEL_FIELDS.includes(field)) {
      const change = labelChange(get(have, field), get(want, field), base);
      if (change) changes[field] = change;
    } else if (!same(get(have, field), get(want, field))) changes[field] = [get(have, field), get(want, field)];
  }
  if (any(changes)) {
    out.actions.push({
      op: 'update', kind: kind === 'formula' ? 'formula' : 'column', name, table, changes,
      type: get(want, 'result_type', get(want, 'type')),
    });
  }
}

/** Whether the targets of a lookup can become those of the model. */
function diffTargets(out: Diff, table: string, name: string, want: Dict, column: Dict): boolean {
  if (get(column, 'type') !== 'lookup') return true; // the type change is already blocked
  const have = item(column, 'targets') as Dict;
  const listed = (targets: Dict): string => sortText([...targets.keys()].map(str)).join(',');
  const names = get(column, 'relationships');
  const added = [...want.keys()].filter((t) => !have.has(t));
  const block = (reason: string): false => {
    out.blocked.push({ kind: 'lookup', name: `${table}.${name}`, field: 'target', server: listed(have), model: listed(want), reason });
    return false;
  };
  if (added.length === want.size) return block('a lookup target cannot be changed in place');
  if (added.length && have.size === 1) return block('only a lookup created with several targets can get another one, and Dataverse does not say how this one was created (needs a new column + data migration)');
  for (const [target, cascade] of want) {
    const current = get(have, target);
    if (current === null) {
      out.actions.push({ op: 'create', kind: 'target', name, table, target: str(target), detail: `cascade ${cascadeLabel(cascade as Dict)}` });
      continue;
    }
    const changes: Changes = {};
    for (const action of CASCADE_ACTIONS) {
      const [before, after] = [get(current, action), item(cascade, action)];
      if (!equal(before, after)) changes[`cascade.${action}`] = [before, after];
    }
    if (!any(changes)) continue;
    out.actions.push({
      op: 'update', kind: 'lookup', name, table, relationship: truthy(names) ? get(names, target) : null, changes,
      ...(have.size > 1 ? { target: str(target) } : {}),
    });
  }
  for (const target of sortText([...have.keys()].map(str))) {
    if (!want.has(target)) out.unmanaged.push({ kind: 'target', name: `${table}.${name}`, detail: `→ ${target}` });
  }
  return true;
}

/** Turns what is only on the server into deletes, unless it is kept or used. */
function remove(out: Diff, removals: readonly Removal[]): void {
  for (const r of removals) {
    const name = `${r.table === undefined ? '' : `${r.table}.`}${r.name}`;
    const reported = out.unmanaged.findIndex((u) => u.kind === r.kind && u.name === name && (r.kind !== 'target' || u.detail === r.detail));
    if (r.kept !== null) {
      const found = out.unmanaged[reported];
      if (found) found.kept = r.kept;
      continue;
    }
    if (reported >= 0) out.unmanaged.splice(reported, 1);
    if (r.replaced) {
      out.blocked = out.blocked.filter((b) => b.kind !== 'key' || b.name !== name);
      out.actions.push({ op: 'create', kind: 'key', name: r.name, ...(r.table === undefined ? {} : { table: r.table }), detail: 'with its new columns' });
    }
    if (r.usedBy.length) {
      out.blocked.push({
        kind: r.kind, name: r.target === undefined ? name : `${name} → ${r.target}`, field: 'deletion', server: 'used', model: 'absent',
        reason: `still used by ${r.usedBy.join(', ')} — dvac never changes these: remove the component from them first, or declare it again`,
      });
      continue;
    }
    const { table, column, choice, target, value, relationships } = r;
    const [relationship] = relationships;
    const lost = r.rows === undefined ? '' : r.rows === null ? 'rows not counted' : r.rows ? 'holds data' : 'empty';
    out.actions.push({
      op: 'delete', kind: r.kind, name: r.name,
      ...Object.fromEntries(Object.entries({ table, column, choice, target, value }).filter(([, v]) => v !== undefined)),
      detail: [r.target === undefined ? r.detail : '', lost].filter(Boolean).join(', '), id: r.id,
      ...(relationships.length === 1 && relationship !== undefined ? { relationship_id: relationship } : {}),
    });
  }
}

function diffKeys(out: Diff, table: string, model: Dict, server: ServerTable): void {
  const declared = new Set<string>();
  for (const key of elements(get(model, 'keys'))) {
    const name = str(item(key, 'schema_name'));
    declared.add(name.toLowerCase());
    const have = server.keys.get(name.toLowerCase());
    const want = sortText(elements(item(key, 'columns')).map(lower));
    if (have === undefined) createKey(out, table, key);
    else if (!equal(have, want)) {
      out.blocked.push({
        kind: 'key', name: `${table}.${name}`, field: 'columns', server: have, model: want,
        reason: 'alternate key columns cannot be changed in place',
      });
    }
  }
  for (const name of sortText(server.keys.keys())) {
    if (declared.has(name)) continue;
    out.unmanaged.push({ kind: 'key', name: `${table}.${name}`, detail: `(${(server.keys.get(name) ?? []).join(', ')})` });
  }
}

/** Labels in a language the environment doesn't have are rejected: blocked before apply. */
export function languageBlocks(model: Model, provisioned: ReadonlySet<number>): Blocked[] {
  return [...usedLanguages(model)]
    .filter((l) => !provisioned.has(l))
    .sort((a, b) => a - b)
    .map((l) => ({
      kind: 'language', name: String(l), field: 'provisioned', server: 'absent', model: 'used',
      reason: 'language not provisioned in the environment — an admin must enable it first',
    }));
}

const RELEASED = 'the rows that hold it keep a number without a label';

/** What a delete loses. */
function deletion(a: Action, removals: readonly Removal[]): string {
  const name = `${a.table === undefined ? '' : `${a.table}.`}${a.name}${a.target === undefined ? '' : ` → ${a.target}`}`;
  const rows = removals.find((r) => r.kind === a.kind && r.name === a.name && r.table === a.table && r.target === a.target)?.rows;
  const counted = rows == null ? 'an unknown number of' : rows >= MAX_COUNT ? `${MAX_COUNT} or more` : String(rows);
  switch (a.kind) {
    case 'table': return `delete table ${name}, with ${counted} row(s), its forms and its views`;
    case 'column': return `delete column ${name}${rows === undefined ? '' : `, with the value of ${counted} row(s)`}`;
    case 'n:n': return `delete many-to-many relationship ${name}, with ${counted} link(s) between rows`;
    case 'target': return `delete target ${name}: the rows that point to this table lose the link`;
    case 'option': case 'status': return `delete ${a.kind === 'status' ? 'status reason' : 'option'} ${name}: ${RELEASED}`;
    case 'key': return `delete key ${name}: nothing prevents duplicates any more, and what finds rows by this key fails`;
    default: return `delete ${a.kind} ${name}`;
  }
}

/** Changes the user must confirm twice: deletes, permanent ownership, cascade deletes. */
export function doubleConfirmation(actions: readonly Action[], model: Model, removals: readonly Removal[] = []): string[] {
  const tables = new Map(model.tables.map((t) => [lower(item(t, 'key')), t]));
  const out: string[] = [];
  for (const a of actions) {
    if (a.op === 'delete') {
      out.push(deletion(a, removals));
      continue;
    }
    if (a.kind === 'table' && a.op === 'create' && get(tables.get(a.name.toLowerCase()), 'ownership') === 'org') {
      out.push(`create organization-owned table ${a.name} (ownership is permanent)`);
    }
    if (a.kind === 'target' || (a.kind === 'lookup' && (a.op === 'create' || (a.changes && 'cascade.delete' in a.changes)))) {
      const table = a.table ?? '';
      const targets = lookupTargets(item(item(tables.get(table.toLowerCase()), 'columns'), a.name));
      for (const [target, cascade] of targets) {
        if (a.target !== undefined && a.target !== target) continue;
        if (item(cascade, 'delete') !== 'all') continue;
        const name = `${table}.${a.name}${targets.size > 1 ? ` → ${target}` : ''}`;
        out.push(`lookup ${name} deletes child rows with the parent (cascade delete)`);
      }
    }
  }
  return out;
}

