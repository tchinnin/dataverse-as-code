import { json } from '../support.ts';
import { SAMPLES } from '../support.ts';
import { sortText, deepCopy, elements, entries, get, has, item, lower, str, truthy } from '../../src/core/python.ts';
import type { Dict, Value } from '../../src/core/python.ts';
import { desiredColumn, loadModel, relatedTables, stateCode } from '../../src/metadata/model.ts';
import type { Model } from '../../src/metadata/model.ts';
import type { ServerState, ServerTable } from '../../src/metadata/server.ts';

export const loadSamples = (): Model => loadModel(SAMPLES);

export function tableOf(model: Model, key = 'prfx_crm_Order'): Dict {
  const table = model.tables.find((t) => get(t, 'key') === key);
  if (!table) throw new Error(`no table ${key}`);
  return table;
}
export const columnsOf = (model: Model, key?: string): Dict => item(tableOf(model, key), 'columns') as Dict;
export const columnOf = (model: Model, name: string): Dict => item(columnsOf(model), name) as Dict;

export const label = (text: string, lcid = 1033): Dict => new Map([[lcid, text]]);

const optionState = (options: Value): { options: Dict; colors: Dict } => ({
  options: new Map(elements(options).map((o) => [item(o, 'value'), get(o, 'label')])),
  colors: new Map(elements(options).map((o) => [item(o, 'value'), get(o, 'color')])),
});

/** Server state identical to the model (what a read would return after an apply). */
export function mirrorServer(model: Model): ServerState {
  const state: ServerState = {
    components: new Set(), choices: new Map(), tables: new Map(), relationships: new Map(), scopeChoices: [], scopeTables: [],
  };
  for (const [key, spec] of model.relationships ?? []) {
    const name = str(key);
    state.components.add(`n-${name}`.toLowerCase());
    state.relationships.set(name.toLowerCase(), {
      name, id: `n-${name}`, tables: relatedTables(spec), intersect: lower(get(spec, 'intersect', name)), searchable: truthy(get(spec, 'searchable', true)),
    });
  }
  for (const [key, spec] of model.choices) {
    const name = str(key);
    state.components.add(`c-${name}`.toLowerCase());
    state.scopeChoices.push(name.toLowerCase());
    state.choices.set(name.toLowerCase(), {
      metadataId: `c-${name}`,
      label: get(spec, 'label'),
      description: get(spec, 'description', ''),
      ...optionState(get(spec, 'options')),
    });
  }
  for (const table of model.tables) {
    const key = str(item(table, 'key'));
    const columns = new Map<string, Dict>();
    let primary = '';
    for (const [name, spec] of entries(get(table, 'columns'))) {
      const have = new Map<Value, Value>([['description', ''], ['auditing', true], ['searchable', true]]);
      for (const [field, value] of desiredColumn(spec)) have.set(field, deepCopy(value));
      if (have.get('type') === 'lookup') {
        have.set('relationships', new Map([...item(have, 'targets') as Dict].map(([target]) => [target, `${key}_${str(name)}`])));
      }
      for (const [field, value] of Object.entries(optionState(get(spec, 'options')))) if (has(spec, 'options')) have.set(field, value);
      columns.set(lower(name), have);
      if (truthy(get(spec, 'primary'))) primary = lower(name);
    }
    state.components.add(`t-${key}`.toLowerCase());
    state.scopeTables.push(key.toLowerCase());
    state.tables.set(key.toLowerCase(), {
      metadataId: `t-${key}`,
      label: get(table, 'label'),
      label_plural: get(table, 'label_plural'),
      description: get(table, 'description', ''),
      ownership: str(get(table, 'ownership', 'user')),
      table_type: str(get(table, 'table_type', 'standard')),
      auditing: truthy(get(table, 'auditing')),
      primary,
      columns,
      unmanagedColumns: [],
      statuses: new Map(elements(get(table, 'status_reasons')).map((r) => [Number(item(r, 'value')), {
        label: get(r, 'label'), color: get(r, 'color'), state: stateCode(item(r, 'state')),
      }])),
      keys: new Map(
        elements(get(table, 'keys')).map((k) => [lower(item(k, 'schema_name')), sortText(elements(item(k, 'columns')).map(lower))]),
      ),
    });
  }
  return state;
}

export function serverTable(state: ServerState, name = 'prfx_crm_order'): ServerTable {
  const table = state.tables.get(name);
  if (!table) throw new Error(`no server table ${name}`);
  return table;
}
export function serverColumn(state: ServerState, name: string): Dict {
  const column = serverTable(state).columns.get(name);
  if (!column) throw new Error(`no server column ${name}`);
  return column;
}

/** A Web API that records the calls of an apply, and answers what the functions return. */
export function fakeApplyApi(answers: { get?: () => Dict; getOrNull?: () => Value } = {}) {
  const calls: { method: string; path: string; body?: Dict; headers?: Record<string, string> | undefined }[] = [];
  const waits: number[] = [];
  const record = (method: string, path: string, body?: unknown, options?: { headers?: Record<string, string> }): void => {
    calls.push({ method, path, body: json(body ?? {}), headers: options?.headers });
  };
  return {
    calls,
    waits,
    api: {
      get: () => Promise.resolve(answers.get?.() ?? new Map()),
      getOrNull: (path: string) => (record('GET', path), Promise.resolve(answers.getOrNull?.() ?? null)),
      request: (method: string, path: string, body?: unknown, options?: { headers?: Record<string, string> }) =>
        (record(method, path, body, options), Promise.resolve(new Map())),
      requestId: (method: string, path: string, body?: unknown, options?: { headers?: Record<string, string> }) =>
        (record(method, path, body, options), Promise.resolve('abc')),
      sleep: (seconds: number) => (waits.push(seconds), Promise.resolve()),
    },
  };
}
