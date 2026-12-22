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
  LABEL_FIELDS, baseText, columnKind, desiredColumn, labelChange, localized, modelLcid, primaryColumn, usedLanguages,
} from './model.ts';
import type { Model } from './model.ts';
import type { ServerState, ServerTable } from './server.ts';

/** Phase order of the actions of a plan. */
const PHASES = ['choice', 'option', 'table', 'column', 'lookup', 'formula', 'key'] as const;
export type Kind = (typeof PHASES)[number];

/** `[on the server, in the model]` by field. */
export type Changes = Record<string, [Json, Json]>;

/** One step of a plan. The key order is the one of the plan file. */
export type Action = {
  op: 'create' | 'update';
  kind: Kind;
  name: string;
  table?: string;
  detail?: string;
  choice?: string;
  value?: Value;
  label?: Dict | null;
  relationship?: Value;
  changes?: Changes;
  type?: Value;
  /** The component exists but isn't in the solution: its component type. */
  solution_component?: number;
};

export type Blocked = { kind: string; name: string; field: string; server: Json; model: Json; reason: string };
export type Unmanaged = { kind: string; name: string; detail?: string };

export type Diff = PlanDiff<Action, Blocked, Unmanaged>;

/** Fields whose change cannot be applied in place. */
const IMMUTABLE_COLUMN: [string, string][] = [
  ['type', 'column type cannot be changed in place (needs a new column + data migration)'],
  ['result_type', 'the result type of a formula column cannot be changed in place'],
  ['choice', 'the global Choice bound to a column cannot be changed in place'],
  ['target', 'a lookup target cannot be changed in place'],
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
    return `→ ${str(item(spec, 'target'))} (cascade ${cascadeLabel(expandCascade(item(spec, 'cascade')))})`;
  }
  if (type === 'formula') {
    const formula = normaliseFormula(item(spec, 'formula'));
    const short = length(formula) <= 60 ? formula : `${Array.from(formula).slice(0, 57).join('')}...`;
    return `${str(item(spec, 'result_type'))} = ${short}`;
  }
  return str(type);
}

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
    const declared = new Set<string>();
    for (const option of elements(item(spec, 'options'))) {
      const value = item(option, 'value');
      const label = item(option, 'label');
      declared.add(hashKey(value));
      const optionName = `${name}:${str(value)}`;
      if (findKey(have.options, value) === undefined) {
        out.actions.push({
          op: 'create', kind: 'option', name: optionName, choice: name, value, label: localized(label, base),
          detail: `"${baseText(label, base)}"`,
        });
        continue;
      }
      const change = labelChange(get(have.options, value), label, base);
      if (change) {
        out.actions.push({ op: 'update', kind: 'option', name: optionName, choice: name, value, changes: { label: change } });
      }
    }
    for (const value of sortValues([...have.options.keys()].filter((v) => !declared.has(hashKey(v))))) {
      out.unmanaged.push({ kind: 'option', name: `${name}:${str(value)}`, detail: baseText(get(have.options, value), base) });
    }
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
      createTable(out, key, table);
      continue;
    }
    diffTable(out, key, table, have, base);
    if (outsideSolution(have)) {
      out.actions.push({
        op: 'update', kind: 'table', name: key, changes: { solution: ['absent', 'present'] }, solution_component: 1,
      });
    }
    const columns = get(table, 'columns');
    for (const name of formulaOrder(columns)) diffColumn(out, key, name, item(columns, name), have, base);
    for (const { name, type } of have.unmanagedColumns) {
      out.unmanaged.push({ kind: 'column', name: `${key}.${name}`, detail: type });
    }
    diffKeys(out, key, table, have);
  }
  for (const name of server.scopeTables) if (!tableNames.has(name)) out.unmanaged.push({ kind: 'table', name });

  // A component a managed solution installed changes in its source environment: here the change
  // would only add an unmanaged layer over it. Adding it to the solution, or a column to it, is fine.
  const managed = (a: Action): boolean => {
    if (a.kind === 'choice') return server.choices.get(a.name.toLowerCase())?.managed === true;
    if (a.kind === 'option') return server.choices.get((a.choice ?? '').toLowerCase())?.managed === true;
    const table = server.tables.get((a.table ?? a.name).toLowerCase());
    if (a.kind === 'table') return table?.managed === true;
    return a.table !== undefined && table?.managedColumns?.has(a.name.toLowerCase()) === true;
  };
  const refused = out.actions.filter((a) => a.solution_component === undefined && (a.op === 'update' || a.kind === 'option') && managed(a));
  out.actions = out.actions.filter((a) => !refused.includes(a));
  for (const a of refused) {
    out.blocked.push({
      kind: a.kind, name: a.table === undefined ? a.name : `${a.table}.${a.name}`, field: 'managed', server: 'managed', model: 'changed',
      reason: 'installed by a managed solution: change it in its source environment, not here',
    });
  }

  // Stable: keeps the model order within a phase.
  out.actions.sort((a, b) => PHASES.indexOf(a.kind) - PHASES.indexOf(b.kind));
  return out;
}

function createTable(out: Diff, key: string, table: Dict): void {
  const columns = get(table, 'columns');
  const primary = primaryColumn(columns);
  const type = str(item(item(columns, primary), 'type'));
  out.actions.push({ op: 'create', kind: 'table', name: key, detail: `primary ${primary}: ${type}` });
  for (const name of formulaOrder(columns)) {
    if (name === primary) continue;
    const spec = item(columns, name);
    out.actions.push({ op: 'create', kind: columnKind(spec), name, table: key, detail: createDetail(spec) });
  }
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
  if (blocked) return;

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
  if (kind !== 'lookup') return;
  const current = truthy(get(have, 'cascade')) ? get(have, 'cascade') : new Map();
  const wanted = item(want, 'cascade');
  const cascade: Changes = {};
  for (const action of CASCADE_ACTIONS) {
    const [before, after] = [get(current, action), item(wanted, action)];
    if (!equal(before, after)) cascade[`cascade.${action}`] = [before, after];
  }
  if (any(cascade)) {
    out.actions.push({
      op: 'update', kind: 'lookup', name, table, relationship: get(have, 'relationship'), changes: cascade,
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

/** Changes the user must confirm twice: permanent ownership, cascade deletes. */
export function doubleConfirmation(actions: readonly Action[], model: Model): string[] {
  const tables = new Map(model.tables.map((t) => [lower(item(t, 'key')), t]));
  const out: string[] = [];
  for (const a of actions) {
    if (a.kind === 'table' && a.op === 'create' && get(tables.get(a.name.toLowerCase()), 'ownership') === 'org') {
      out.push(`create organization-owned table ${a.name} (ownership is permanent)`);
    }
    if (a.kind === 'lookup' && (a.op === 'create' || (a.changes && 'cascade.delete' in a.changes))) {
      const table = a.table ?? '';
      const spec = item(item(tables.get(table.toLowerCase()), 'columns'), a.name);
      if (item(expandCascade(get(spec, 'cascade', 'referential')), 'delete') === 'all') {
        out.push(`lookup ${table}.${a.name} deletes child rows with the parent (cascade delete)`);
      }
    }
  }
  return out;
}

