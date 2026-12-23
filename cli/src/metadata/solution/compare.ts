/** `compare`: what differs between the model and unpacked solutions. Writes nothing. */
import type { Json } from '../../core/json.ts';
import {
  deepCopy, elements, entries, get, has, isDict, isInt, item, lower, repr, setItem, sortText, str, truthy,
} from '../../core/python.ts';
import type { Dict, Value } from '../../core/python.ts';
import type { Comparison, SolutionOptions } from '../../core/solution.ts';
import { CASCADE_ACTIONS, cascadeLabel } from '../cascade.ts';
import { diff } from '../diff.ts';
import { desiredColumn, isExisting, loadModel, localizeModel, localized, modelLcid, primaryColumn, relatedTables, stateCode } from '../model.ts';
import type { Model } from '../model.ts';
import { emptyState } from '../server.ts';
import type { ServerTable } from '../server.ts';
import { Builder } from './builder.ts';
import { NOTHING_OWNED, NOT_PREFIXED, NO_METADATA, holdsNothing, wantedTables } from './import.ts';
import { byName, mergeSolutions, readSolution } from './read.ts';

/** Readable value: a label in one language is shown as its text. */
function show(v: Json, base: number): string {
  const value = v as Value;
  if (isDict(value)) {
    const keys = [...value.keys()];
    if (keys.length && keys.every(isInt)) return repr(keys.length === 1 && keys[0] === base ? item(value, base) : value);
    const isCascade = keys.length === CASCADE_ACTIONS.length && CASCADE_ACTIONS.every((a) => value.has(a));
    return isCascade ? cascadeLabel(value) : repr(value);
  }
  return typeof value === 'string' ? repr(value) : str(value);
}

const skippedName = (where: string): string => where.replace(/^(?:table|choice|relationship) /, '').toLowerCase();

/** Labels and colors by value, as a plan reads them on the server. */
function optionState(list: Value, base: number): { options: Dict; colors: Dict } {
  const out = { options: new Map() as Dict, colors: new Map() as Dict };
  for (const o of elements(list)) {
    setItem(out.options, item(o, 'value'), localized(item(o, 'label'), base));
    setItem(out.colors, item(o, 'value'), get(o, 'color'));
  }
  return out;
}

function columnState(col: Value, base: number): Dict {
  const state = desiredColumn(col);
  if (has(col, 'options')) for (const [field, value] of Object.entries(optionState(item(col, 'options'), base))) state.set(field, value);
  return state;
}

function localizedCopy(meta: Value, doc: Dict): Dict {
  const copy = deepCopy(doc);
  localizeModel(meta, new Map(), [copy]);
  return copy;
}

/** The solutions play the server of a plan: a difference means here what it means in a plan. */
export function compare(options: SolutionOptions, modelDir: string): Comparison {
  const model = loadModel(modelDir);
  const { meta } = model;
  const base = modelLcid(meta);
  const merged = mergeSolutions(options.solutions.map(readSolution));
  const wanted = wantedTables(options.only);
  if (wanted !== null) {
    model.choices = new Map();
    model.relationships = new Map();
    model.tables = model.tables.filter((t) => wanted.has(lower(item(t, 'key'))));
  }
  const modelTables = new Map(model.tables.map((t) => [lower(item(t, 'key')), t]));

  const full = new Builder(meta, undefined, true); // every value of the solution
  const mini = new Builder(meta); // what an import would declare
  const modelKeys = new Map([...merged.tables.keys()].filter((k) => full.owned(k)).map((k) => [k.toLowerCase(), k]));
  for (const [k, t] of modelTables) modelKeys.set(k, str(item(t, 'key')));
  const state = emptyState();
  const undeclared: string[] = [];

  for (const [name, spec] of wanted === null ? byName(merged.choices) : []) {
    if (!full.owned(name)) {
      full.skipped.push([`choice ${name}`, NOT_PREFIXED]);
      continue;
    }
    const doc = full.choice(name, spec);
    const low = name.toLowerCase();
    const description = localized(get(doc, 'description'), base) ?? new Map();
    state.scopeChoices.push(low);
    state.choices.set(low, { label: localized(item(doc, 'label'), base), description, ...optionState(item(doc, 'options'), base) });
    const declared = [...model.choices].find(([n]) => lower(n) === low)?.[1];
    if (declared !== undefined && has(mini.choice(name, spec), 'description') && !has(declared, 'description')) {
      undeclared.push(`choice ${name}.description = ${show(description, base)}`);
    }
  }

  for (const [key, raw] of byName(merged.tables)) {
    const low = key.toLowerCase();
    if (wanted !== null && !wanted.has(low)) continue;
    const doc = localizedCopy(meta, full.table(key, raw, merged, modelKeys));
    if (holdsNothing(doc)) {
      full.skipped.push([`table ${key}`, NOTHING_OWNED]);
      continue;
    }
    const minimal = localizedCopy(meta, mini.table(key, raw, merged, modelKeys));
    const modelTable = modelTables.get(low);
    const modelColumns = new Map(entries(get(modelTable ?? new Map(), 'columns')).map(([c, spec]) => [lower(c), spec]));
    const columns = entries(get(doc, 'columns'));
    const primary = columns.find(([, spec]) => truthy(get(spec, 'primary')))?.[0];
    const table: ServerTable = {
      label: get(doc, 'label'),
      label_plural: get(doc, 'label_plural', new Map()),
      description: get(doc, 'description', new Map()),
      ownership: str(get(doc, 'ownership')),
      table_type: str(get(doc, 'table_type')),
      auditing: truthy(get(doc, 'auditing')),
      primary: primary !== undefined ? lower(primary) : modelTable && !isExisting(modelTable) ? primaryColumn(get(modelTable, 'columns')).toLowerCase() : '',
      columns: new Map(),
      unmanagedColumns: [],
      statuses: new Map(elements(get(doc, 'status_reasons')).map((r) => [Number(item(r, 'value')), {
        label: localized(item(r, 'label'), base), color: get(r, 'color'), state: stateCode(item(r, 'state')),
      }])),
      keys: new Map(
        elements(get(doc, 'keys')).map((k) => [lower(item(k, 'schema_name')), sortText(elements(item(k, 'columns')).map(lower))]),
      ),
    };
    for (const [name, col] of columns) {
      const modelColumn = modelColumns.get(lower(name));
      if (modelColumn === undefined) {
        table.unmanagedColumns.push({ name: str(name), type: str(get(col, 'result_type', item(col, 'type'))) });
        continue;
      }
      table.columns.set(lower(name), columnState(col, base));
      const want = desiredColumn(modelColumn);
      for (const [field, value] of desiredColumn(item(item(minimal, 'columns'), name))) {
        if (!has(want, field)) undeclared.push(`${key}.${str(name)}.${str(field)} = ${show(value, base)}`);
      }
    }
    if (modelTable) {
      for (const field of ['label_plural', 'description']) {
        if (has(minimal, field) && !has(modelTable, field)) {
          undeclared.push(`${key}.${field} = ${show(get(minimal, field), base)}`);
        }
      }
    }
    state.tables.set(low, table);
    state.scopeTables.push(low);
  }
  for (const [name, found] of wanted === null ? byName(merged.manyToMany) : []) {
    if (!full.owned(name)) {
      full.skipped.push([`relationship ${name}`, NOT_PREFIXED]);
      continue;
    }
    const doc = full.relationship(name, found, modelKeys);
    const intersect = truthy(get(doc, 'intersect')) ? lower(get(doc, 'intersect')) : name.toLowerCase();
    const searchable = get(doc, 'searchable');
    state.relationships.set(name.toLowerCase(), {
      name, tables: relatedTables(doc), intersect, searchable: searchable === null ? null : truthy(searchable),
    });
    const declared = [...model.relationships ?? []].find(([n]) => lower(n) === name.toLowerCase())?.[1];
    if (declared === undefined) continue;
    if (searchable === false && !has(declared, 'searchable')) undeclared.push(`relationship ${name}.searchable = False`);
    if (intersect !== name.toLowerCase() && !has(declared, 'intersect')) undeclared.push(`relationship ${name}.intersect = ${show(intersect, base)}`);
  }
  for (const name of merged.noMetadata) {
    if (wanted === null || wanted.has(name.toLowerCase())) full.skipped.push([`table ${name}`, NO_METADATA]);
  }
  for (const { table, where, what } of merged.outOfModel) {
    if (table === null ? wanted === null : !wanted || wanted.has(table)) full.skipped.push([where, what]);
  }
  const skipped = full.skipped.map(([where, why]) => `${where}: ${why}`);
  return { ...differences(model, state, new Set(full.skipped.map(([where]) => skippedName(where))), base), undeclared, skipped };
}

function differences(
  model: Model, state: ReturnType<typeof emptyState>, skipped: ReadonlySet<string>, base: number,
): Pick<Comparison, 'onlySolution' | 'onlyModel' | 'differs'> {
  const { actions, blocked, unmanaged } = diff(model, state);
  const onlyModel: string[] = [];
  const differs: string[] = [];
  const created = new Set(actions.filter((a) => a.op === 'create' && a.kind === 'table').map((a) => a.name.toLowerCase()));
  const differ = (where: string, have: Json, want: Json): void => {
    differs.push(`${where}: model=${show(want, base)}  solution=${show(have, base)}`);
  };
  for (const a of actions) {
    const name = a.table ? `${a.table}.${a.name}` : a.name;
    if (a.op === 'update') {
      for (const [field, [have, want]] of Object.entries(a.changes ?? {})) differ(`${name}.${field}`, have, want);
    } else if (!created.has((a.table ?? '').toLowerCase()) && !skipped.has(name.toLowerCase())) {
      // Not inside a table only in the model, nor a component the format cannot read.
      onlyModel.push(`${a.kind} ${name}`);
    }
  }
  for (const b of blocked.filter((found) => found.field === 'existing')) onlyModel.push(`${b.kind} ${b.name}`);
  for (const b of blocked.filter((found) => found.field !== 'existing')) differ(`${b.name}.${b.field}`, b.server, b.model);
  const onlySolution = unmanaged
    .filter((u) => u.kind !== 'table' || !skipped.has(u.name))
    .map((u) => `${u.kind} ${u.name}${u.detail ? ` (${u.detail})` : ''}`);
  return { onlySolution, onlyModel, differs };
}
