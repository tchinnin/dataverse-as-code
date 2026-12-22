/** `compare`: what differs between the model and unpacked solutions. Writes nothing. */
import * as path from 'node:path';
import { isFile, plainPath } from '../../core/files.ts';
import type { Json } from '../../core/json.ts';
import { bold, green, grey, print, printStatus, red, yellow } from '../../core/output.ts';
import {
  deepCopy, elements, entries, get, has, isDict, isInt, item, lower, repr, setItem, sortText, str, truthy,
} from '../../core/python.ts';
import type { Dict, Value } from '../../core/python.ts';
import { CASCADE_ACTIONS, cascadeLabel } from '../cascade.ts';
import { diff } from '../diff.ts';
import { META_FILE, desiredColumn, loadModel, localizeModel, localized, modelLcid, primaryColumn } from '../model.ts';
import type { Model } from '../model.ts';
import { emptyState } from '../server.ts';
import type { ServerTable } from '../server.ts';
import { validateModel } from '../validate.ts';
import { Builder } from './builder.ts';
import { importCommand, wantedTables } from './import.ts';
import type { SolutionOptions } from './import.ts';
import { SolutionError, byName, mergeSolutions, readSolution } from './read.ts';

interface Comparison {
  onlySolution: string[];
  onlyModel: string[];
  differs: string[];
  /** Informational: values of the solution the model doesn't declare. */
  undeclared: string[];
  /** Informational: components the format cannot describe. */
  skipped: string[];
}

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

const skippedName = (where: string): string => where.replace(/^(?:table|choice) /, '').toLowerCase();

function localizedCopy(meta: Value, doc: Dict): Dict {
  const copy = deepCopy(doc);
  localizeModel(meta, new Map(), [copy]);
  return copy;
}

/** The solutions play the server of a plan: a difference means here what it means in a plan. */
function compare(options: SolutionOptions, modelDir: string): Comparison {
  if (!isFile(path.join(modelDir, META_FILE))) {
    throw new SolutionError(`no ${META_FILE} in ${modelDir} — there is no model to compare (run import)`);
  }
  const { errors } = validateModel(modelDir);
  if (errors.length) {
    throw new SolutionError(
      `the model is invalid (${errors.length} error(s): ${errors[0] ?? ''}) — run validate with dvac-metadata`,
    );
  }
  const model = loadModel(modelDir);
  const { meta } = model;
  const base = modelLcid(meta);
  const merged = mergeSolutions(options.solutions.map(readSolution));
  const wanted = wantedTables(options.tables);
  if (wanted !== null) {
    model.choices = new Map();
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
    if (!full.owned(name)) continue;
    const doc = full.choice(name, spec);
    const low = name.toLowerCase();
    const description = localized(get(doc, 'description'), base) ?? new Map();
    const options: Dict = new Map();
    for (const o of elements(item(doc, 'options'))) setItem(options, item(o, 'value'), localized(item(o, 'label'), base));
    state.scopeChoices.push(low);
    state.choices.set(low, { label: localized(item(doc, 'label'), base), description, options });
    const declared = [...model.choices].find(([n]) => lower(n) === low)?.[1];
    if (declared !== undefined && has(mini.choice(name, spec), 'description') && !has(declared, 'description')) {
      undeclared.push(`choice ${name}.description = ${show(description, base)}`);
    }
  }

  for (const [key, raw] of byName(merged.tables)) {
    const low = key.toLowerCase();
    if (!full.owned(key)) {
      full.skipped.push([`table ${key}`, 'not prefixed with the publisher prefix (standard table)']);
      continue;
    }
    if (wanted !== null && !wanted.has(low)) continue;
    const doc = localizedCopy(meta, full.table(key, raw, merged, modelKeys));
    const minimal = localizedCopy(meta, mini.table(key, raw, merged, modelKeys));
    const modelTable = modelTables.get(low);
    const modelColumns = new Map(entries(get(modelTable ?? new Map(), 'columns')).map(([c, spec]) => [lower(c), spec]));
    const columns = entries(get(doc, 'columns'));
    const primary = columns.find(([, spec]) => truthy(get(spec, 'primary')))?.[0];
    const table: ServerTable = {
      label: item(doc, 'label'),
      label_plural: get(doc, 'label_plural', new Map()),
      description: get(doc, 'description', new Map()),
      ownership: str(item(doc, 'ownership')),
      table_type: str(item(doc, 'table_type')),
      auditing: truthy(item(doc, 'auditing')),
      primary: primary !== undefined ? lower(primary) : modelTable ? primaryColumn(get(modelTable, 'columns')).toLowerCase() : '',
      columns: new Map(),
      unmanagedColumns: [],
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
      table.columns.set(lower(name), desiredColumn(col));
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
  for (const b of blocked) differ(`${b.name}.${b.field}`, b.server, b.model);
  const onlySolution = unmanaged
    .filter((u) => u.kind !== 'table' || !skipped.has(u.name))
    .map((u) => `${u.kind} ${u.name}${u.detail ? ` (${u.detail})` : ''}`);
  return { onlySolution, onlyModel, differs };
}

function printComparison(c: Comparison): void {
  const section = (title: string, mark: string, items: readonly string[], colour: (text: string) => string): void => {
    if (!items.length) return;
    print(bold(`${title}:`));
    for (const line of items) print(colour(`  ${mark} ${line}`));
    print();
  };
  section('Only in the solution', '+', c.onlySolution, green);
  section('Only in the model', '-', c.onlyModel, red);
  section('Differs', '~', c.differs, yellow);
  section('In the solution, not declared in the model (informational)', '·', c.undeclared, grey);
  section('In the solution, not describable by the format (informational)', '!', c.skipped, grey);
}

export function compareSolutions(options: SolutionOptions): number {
  let comparison: Comparison;
  try {
    comparison = compare(options, plainPath(options.model));
  } catch (error) {
    if (!(error instanceof SolutionError)) throw error;
    printStatus('error', { reason: error.message, fix: 'fix what the reason names, then run compare again' });
    return 1;
  }
  printComparison(comparison);
  const drift = comparison.onlySolution.length + comparison.onlyModel.length + comparison.differs.length;
  if (!drift) {
    print(green('The model and the solution describe the same metadata.'));
    printStatus('in-sync');
    return 0;
  }
  printStatus('drift', {
    reason: `${drift} difference(s) between the model and the solution`,
    fix:
      'to align the model on the solution, review the import below; to align the solution on the model, plan and ' +
      'apply with dvac-metadata, then export and unpack again (dataverse:dv-solution) — never edit the unpacked solution',
    next: importCommand(options, false),
  });
  return options.detailedExitCode ? 2 : 0;
}
