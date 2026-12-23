/** The rows of the model compared with those of the environment. */
import { equal, get, item, lower, sortText, str, truthy } from '../core/python.ts';
import type { Dict, Value } from '../core/python.ts';
import { formatValue, keyToken, referenceId, referenceLabel, referenceOf, references, rowLabel, usesKeyOf } from './model.ts';
import type { Model, Reference, Row, TableSpec, Tables } from './model.ts';
import { BYPASS_PRIVILEGE, isLookup, keyValues, serverKey, serverValue, skipsCustomLogic, typedToken } from './server.ts';
import type { BypassedLogic, Cascade, Column, ServerState, TableInfo, TableState } from './server.ts';
import { encode, isWritable, sameValue, valueError } from './values.ts';

/** `[on the server, in the model]` by column, as they are shown. */
type Changes = Record<string, [string, string]>;
type Target = { table: string; set: string; row: string };
type Written = Target & {
  body: Record<string, Value>;
  /** Navigation property → row this plan creates, set once every row exists. */
  links: Links;
};
/** A row that has no id yet: its entity set, and `<table>[<row>]`. */
type Links = Record<string, { set: string; row: string }>;

export type CreateRow = { op: 'create' } & Written & {
  /** Links of the key: the rows they point to are created before, and the row is never written without its key. */
  key_links?: Links;
  display: Record<string, string>;
};
export type UpdateRow = { op: 'update' } & Written & {
  id: string;
  changes: Changes;
  /** Navigation properties of the lookups to clear. */
  unset: string[];
};
export type ChangeState = { op: 'activate' | 'deactivate' } & Target & { id: string; body: Record<string, Value>; changes?: Changes };
export type DeleteRow = { op: 'delete' } & Target & { id: string; cascade: Cascade[] };
/** One step of a plan. The key order is the one of the plan file. */
export type Action = CreateRow | UpdateRow | ChangeState | DeleteRow;
export type Op = Action['op'];

export type Blocked = { table: string; row: string; field: string; reason: string };
export type Warning = { table: string; row: string; message: string };
export type Bypass = { table: string; modes: string[] } & Partial<BypassedLogic>;

export type DataDiff = { actions: Action[]; blocked: Blocked[]; warnings: Warning[]; bypass: Bypass[] };

/** Some tables refuse updates on inactive rows: activate first. Deletes last. */
export const PHASE: Record<Op, number> = { activate: 0, create: 1, update: 1, deactivate: 2, delete: 3 };
const OWNERS = ['systemuser', 'team'];
const FORMATTED = '@OData.Community.Display.V1.FormattedValue';
const TARGET = '@Microsoft.Dynamics.CRM.lookuplogicalname';

/** A value that can't be applied. */
class Refusal extends Error {}

/** Tables that the key of a table points to. */
const keyTargets = (spec: TableSpec): string[] =>
  sortText(new Set(references(spec).filter(([column]) => spec.key.includes(column)).map(([, { table }]) => table)));

/** Referenced tables first. In a cycle, only the keys decide: the other links are set after every create. */
export function tableOrder(tables: Tables): string[] {
  const order = new Set<string>();
  const entered = new Set<string>();
  const visit = (name: string): void => {
    const spec = tables.get(name);
    if (!spec || entered.has(name)) return;
    entered.add(name);
    for (const target of sortText(new Set(references(spec).map(([, { table }]) => table)))) visit(target);
    order.add(name);
  };
  for (const name of sortText(tables.keys())) visit(name);
  const placed = new Set<string>();
  const started = new Set<string>();
  const place = (name: string): void => {
    const spec = tables.get(name);
    if (!spec || started.has(name)) return;
    started.add(name);
    for (const target of keyTargets(spec)) place(target);
    placed.add(name);
  };
  for (const name of order) place(name);
  return [...placed];
}

/** What a reference writes. */
interface Binding {
  navigation: string;
  /** null: a row this plan creates. */
  id: string | null;
  set: string;
  /** `<table>[<row>]` of a row this plan creates. */
  row: string;
  shown: string;
}

/** Compares the rows of one table. */
class TableDiff {
  private readonly spec: TableSpec;
  private readonly info: TableInfo;
  private readonly model: Model;
  private readonly server: ServerState;
  /** Tables whose rows are created before the rows of this one. */
  private readonly before: readonly string[];
  readonly blocked: Blocked[] = [];

  constructor(spec: TableSpec, info: TableInfo, model: Model, server: ServerState, before: readonly string[]) {
    this.spec = spec;
    this.info = info;
    this.model = model;
    this.server = server;
    this.before = before;
  }

  /** What has to be written for a row, null when the environment already holds it. */
  row(row: Row, existing: Dict | undefined): CreateRow | UpdateRow | null {
    const written: Written = {
      table: this.info.logical, set: this.info.set, row: rowLabel(row, this.spec.key), body: {}, links: {},
    };
    const display: Record<string, string> = {};
    const keyLinks: Links = {};
    const changes: Changes = {};
    const unset: string[] = [];
    for (const [name, value] of row) {
      try {
        const column = this.info.columns.get(name);
        if (!column) throw new Refusal(`column not found on ${this.info.logical}`);
        const change = this.change(name, column, value, existing);
        if (!change) continue;
        if (existing) changes[name] = [change.before, change.after];
        if (change.unset !== undefined) {
          unset.push(change.unset);
          continue;
        }
        display[name] = change.after;
        Object.assign(written.body, change.body);
        Object.assign(this.spec.key.includes(name) ? keyLinks : written.links, change.links);
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        this.blocked.push({ table: this.info.logical, row: written.row, field: name, reason: error.message });
      }
    }
    if (!existing) return { op: 'create', ...written, ...(Object.keys(keyLinks).length ? { key_links: keyLinks } : {}), display };
    if (!Object.keys(changes).length) return null;
    return { op: 'update', ...written, id: str(item(existing, this.info.pk)), changes, unset };
  }

  /** What a value changes in a column, null when nothing. */
  private change(
    name: string, column: Column, value: Value, existing: Dict | undefined,
  ): { before: string; after: string; body?: Record<string, Value>; links?: Links; unset?: string } | null {
    const { type } = column;
    const reference = referenceOf(value);
    const held = existing ? serverValue(this.info, existing, name) : null;
    const checkAllowed = (): void => {
      if (!(existing ? column.update : column.create)) {
        throw new Refusal(`${name} is not valid for ${existing ? 'update' : 'create'}`);
      }
    };
    /** The lookup as Dataverse shows it. */
    const heldName = (id: Value): string => {
      const shown = existing ? get(existing, `_${name}_value${FORMATTED}`) : null;
      return truthy(shown) ? str(shown) : formatValue(id);
    };
    if (reference) {
      if (!isLookup(type)) throw new Refusal(`a reference needs a lookup column — ${name} is a ${type}`);
      const { navigation, id, set, row, shown } = this.bind(name, type, reference);
      const heldId = truthy(held) ? lower(held) : null;
      if (existing && id !== null && lower(id) === heldId) return null;
      checkAllowed();
      const change = { before: heldName(heldId), after: shown };
      if (id !== null) return { ...change, body: { [`${navigation}@odata.bind`]: `/${set}(${id})` } };
      if (this.spec.key.includes(name) && !this.before.includes(reference.table)) {
        throw new Refusal(`${shown} must exist before this row, whose key points to it — create it with a first plan, without this row`);
      }
      return { ...change, links: { [navigation]: { set, row } } };
    }
    if (isLookup(type)) {
      if (value !== null) throw new Refusal(`${name} is a lookup — it takes a reference {ref: <table>, key: {…}} or null`);
      if (!existing || held === null) return null;
      checkAllowed();
      return { before: heldName(held), after: 'null', unset: this.navigationToClear(name, type, existing) };
    }
    if (!isWritable(type)) throw new Refusal(`${name} is a ${type || 'virtual'} column — not supported by this tool`);
    const error = valueError(value, type);
    if (error) throw new Refusal(`${name} ${error}`);
    if (existing && sameValue(value, held, type)) return null;
    checkAllowed();
    if (!existing && value === null) return null;
    return { before: formatValue(held), after: formatValue(value), body: { [name]: encode(value, type) } };
  }

  private bind(name: string, type: string, reference: Reference): Binding {
    const { table, by, values } = reference;
    let navigation: string | undefined = name;
    if (type === 'OwnerType') {
      if (!OWNERS.includes(table)) throw new Refusal(`${name} references systemuser or team, not ${table}`);
    } else {
      const targets = this.info.navigation.get(name) ?? new Map<string, string>();
      navigation = targets.get(table);
      if (navigation === undefined) {
        throw new Refusal(`${name} cannot reference ${table} (targets: ${sortText(targets.keys()).join(', ') || 'none'})`);
      }
    }
    const found = this.server.references.get(referenceId(reference)) ?? { error: 'reference not resolved' };
    if ('error' in found) throw new Refusal(found.error);
    const shown = referenceLabel(reference);
    const target = this.server.infos.get(table);
    if (target && found.id !== null) return { navigation, id: found.id, set: target.set, row: '', shown };
    const spec = this.model.tables.get(table);
    const created = by === 'key' && spec && usesKeyOf(reference, spec) ? spec.rows.get(keyToken(values, spec.key)) : undefined;
    if (target && spec && created) {
      return {
        navigation, id: null, set: target.set, row: `${table}[${rowLabel(created, spec.key)}]`, shown: `${shown} (created by this plan)`,
      };
    }
    throw new Refusal(`referenced row ${shown} not found`);
  }

  private navigationToClear(name: string, type: string, existing: Dict): string {
    if (type === 'OwnerType') throw new Refusal(`${name} cannot be cleared — every row has an owner`);
    const targets = this.info.navigation.get(name) ?? new Map<string, string>();
    const [only, other] = targets.values();
    const navigation = targets.get(str(get(existing, `_${name}_value${TARGET}`))) ?? (other === undefined ? only : undefined);
    if (navigation === undefined) throw new Refusal(`cannot tell which relationship of ${name} to clear`);
    return navigation;
  }
}

/** Rows inside delete_filter that are not in the files. */
function removals(spec: TableSpec, info: TableInfo, { filtered, states, cascade }: TableState, kept: Set<string>): Action[] {
  return (filtered ?? []).flatMap((existing): Action[] => {
    const id = str(item(existing, info.pk));
    if (kept.has(id)) return [];
    // A lookup shows the name of its row.
    const shown = new Map([...serverKey(info, existing, spec.key)].map(([c, v]) => [c, get(existing, `_${c}_value${FORMATTED}`) ?? v]));
    const target = { table: info.logical, set: info.set, row: rowLabel(shown, spec.key), id };
    if (spec.deletion !== 'deactivate') return [{ op: 'delete', ...target, cascade }];
    if (!states || !equal(get(existing, 'statecode'), states.active[0])) return [];
    return [{ op: 'deactivate', ...target, body: { statecode: states.inactive[0], statuscode: states.inactive[1] } }];
  });
}

export function diff(model: Model, server: ServerState): DataDiff {
  const result: DataDiff = { actions: [], blocked: [], warnings: [], bypass: [] };
  const order = tableOrder(model.tables);
  for (const name of order) {
    const [spec, table, info] = [model.tables.get(name), server.tables.get(name), server.infos.get(name)];
    if (!spec || !table) continue;
    if (table.error !== null || !info) {
      result.blocked.push({ table: name, row: '', field: 'table', reason: table.error ?? 'table not read' });
      continue;
    }
    const actions: Action[] = [];
    const rows = new TableDiff(spec, info, model, server, order.slice(0, order.indexOf(name)));
    const owned = table.filtered && new Set(table.filtered.map((r) => str(item(r, info.pk))));
    const kept = new Set<string>();
    /** Label of each row by its key on the server: two references can find the same row. */
    const labels = new Map<string, string>();
    for (const row of spec.rows.values()) {
      const values = keyValues(row, spec.key, server.references);
      const token = values && typedToken(info, values, spec.key);
      const twin = token === null ? undefined : labels.get(token);
      if (token !== null) labels.set(token, twin ?? rowLabel(row, spec.key));
      if (twin !== undefined) {
        result.blocked.push({ table: name, row: rowLabel(row, spec.key), field: spec.key.join(', '), reason: `the same row as ${twin}` });
        continue;
      }
      const existing = token === null ? undefined : table.rows.get(token);
      if (existing) {
        const id = str(item(existing, info.pk));
        const label = rowLabel(row, spec.key);
        kept.add(id);
        if (owned && !owned.has(id)) {
          const verb = spec.deletion === 'deactivate' ? 'deactivate' : 'delete';
          result.warnings.push({
            table: name, row: label, message: `outside delete_filter — removing it from the file later will not ${verb} it`,
          });
        }
        const active = table.states?.active;
        if (active && !equal(get(existing, 'statecode'), active[0])) {
          actions.push({
            op: 'activate', table: name, set: info.set, row: label, id, body: { statecode: active[0], statuscode: active[1] },
            changes: { statecode: [formatValue(get(existing, 'statecode')), formatValue(active[0])] },
          });
        }
      }
      const action = rows.row(row, existing);
      if (action) actions.push(action);
    }
    actions.push(...removals(spec, info, table, kept));
    result.actions.push(...actions);
    result.blocked.push(...rows.blocked);
    if (!spec.bypass.length || !actions.length) continue;
    result.bypass.push({ table: name, modes: spec.bypass, ...table.bypass });
    if (!skipsCustomLogic(spec)) continue;
    if (server.privilege === false) {
      result.blocked.push({
        table: name, row: '', field: 'bypass',
        reason: `the az user lacks ${BYPASS_PRIVILEGE} — an admin must grant it, or remove sync/async from bypass`,
      });
    } else if (server.privilege === null) {
      result.warnings.push({ table: name, row: '', message: `could not check ${BYPASS_PRIVILEGE} — apply fails if the az user lacks it` });
    }
  }
  // Within a phase: referenced tables first, except for deletes.
  const rank = ({ op, table }: Action): number => order.indexOf(table) * (op === 'delete' ? -1 : 1);
  result.actions.sort((a, b) => PHASE[a.op] - PHASE[b.op] || rank(a) - rank(b));
  return result;
}

/** What the user must confirm twice: deactivations and deletes. */
export const doubleConfirmation = (actions: readonly Action[]): string[] =>
  actions.filter(({ op }) => op === 'deactivate' || op === 'delete').map((a) => `${a.op} ${a.table}[${a.row}]`);
