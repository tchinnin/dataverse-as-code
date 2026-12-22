/** What `import` writes: the model files aligned on the solutions, never reduced. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { filesBelow, plainPath, writeNativeText } from '../../core/files.ts';
import { deepCopy, elements, entries, equal, get, has, item, lower, sortBy, sortText, str, truthy } from '../../core/python.ts';
import type { Dict, Value } from '../../core/python.ts';
import { Report } from '../../core/report.ts';
import { SolutionError, headerOf } from '../../core/solution.ts';
import type { Built, FileChange } from '../../core/solution.ts';
import { dumpYaml } from '../../core/yaml/dump.ts';
import { loadYaml } from '../../core/yaml/load.ts';
import { SCHEMA_LINE, exportDocument } from '../export.ts';
import { EXT, PARAM_SECTIONS, isSkippedFolder, stepName } from '../model.ts';
import { validatePath } from '../validate.ts';
import { readSolutions } from './read.ts';
import { existingUnits, resolve } from './resolve.ts';
import type { ExistingUnit, SolutionUnit } from './resolve.ts';

const HEADER = `${SCHEMA_LINE}# Imported from the unpacked solution — review it, then run validate and plan.\n`;

/** Values the format applies when a field is left out. */
const DEFAULTS: readonly [string, Value][] = [
  ['mode', 'sync'], ['rank', 1], ['enabled', true], ['is_function', false], ['allowed_steps', 'none'], ['optional', false],
];
const COLUMN_LISTS = ['attributes', 'filtering_attributes'];

/** An object of the solution, by field. */
type Raw = Readonly<Record<string, unknown>>;

/**
 * Aligns a new mapping on the existing one where they mean the same: the fields the file declares
 * with their default value (the export leaves defaults out), the defaults it leaves out (the
 * export writes some), the column lists in another order. Then follows its key order.
 */
function restore(old: Value, spec: Dict, raw: Raw | undefined, fields: readonly string[]): void {
  for (const field of fields) {
    const value = (raw?.[field] ?? null) as Value;
    if (has(old, field) && !has(spec, field) && value !== null && value !== '') spec.set(field, value);
  }
  for (const [field, value] of DEFAULTS) {
    if (has(spec, field) && !has(old, field) && equal(get(spec, field), value)) spec.delete(field);
  }
  for (const field of COLUMN_LISTS) {
    const [before, after] = [get(old, field), get(spec, field)];
    if (Array.isArray(before) && Array.isArray(after) && equal(sortText(before.map(lower)), sortText(after.map(str)))) spec.set(field, before);
  }
  const entriesNow = new Map(spec);
  spec.clear();
  for (const key of [...entries(old).map(([k]) => k), ...entriesNow.keys()]) {
    if (entriesNow.has(key)) spec.set(key, entriesNow.get(key) ?? null);
  }
}

/** The mappings of a list or a mapping, by lowercase name. */
const byStepName = (steps: Value): Map<string, Value> => new Map(elements(steps).map((s) => [stepName(s).toLowerCase(), s]));
const byKey = (v: Value): Map<string, Value> => new Map(entries(v).map(([k, spec]) => [lower(k), truthy(spec) ? spec : new Map()]));

function alignStep(spec: Dict, old: Value, unit: SolutionUnit): void {
  const raw = unit.steps.get(stepName(spec).toLowerCase());
  const images = new Map(elements(get(old, 'images')).map((i) => [lower(item(i, 'name')), i]));
  for (const image of elements(get(spec, 'images')) as Dict[]) {
    const key = lower(get(image, 'name'));
    const before = images.get(key);
    if (before !== undefined) restore(before, image, raw?.images.get(key), ['alias', 'attributes', 'message_property']);
  }
  restore(old, spec, raw, [
    'name', 'rank', 'mode', 'async_auto_delete', 'enabled', 'configuration', 'description', 'filtering_attributes',
  ]);
}

function alignApi(name: string, spec: Dict, old: Value, unit: SolutionUnit): void {
  const raw = unit.apis.get(name);
  for (const section of PARAM_SECTIONS) {
    const before = byKey(get(old, section));
    for (const [param, value] of entries(get(spec, section))) {
      const key = lower(param);
      const known = before.get(key);
      if (known !== undefined) restore(known, value as Dict, raw?.[section].get(key), ['display_name', 'description', 'optional', 'table']);
    }
  }
  restore(old, spec, raw, [
    'name', 'description', 'workflow_enabled', 'is_private', 'execute_privilege', 'plugin', 'is_function', 'allowed_steps',
  ]);
}

/** The aligned document of a unit. */
function document(unit: SolutionUnit, old: Value, kept: Built['kept']): Dict {
  const { kind, name, solution } = unit;
  const publisher = truthy(get(old, 'publisher'))
    ? get(old, 'publisher') : new Map<Value, Value>([['prefix', solution.prefix], ['solution', solution.uniqueName]]);
  const doc = exportDocument({
    kind, name, id: null, solution: item(publisher, 'solution'), prefix: item(publisher, 'prefix'), steps: unit.steps, apis: unit.apis,
  });
  doc.set('publisher', deepCopy(publisher));
  if (truthy(get(old, kind))) {
    for (const [field, value] of entries(get(old, kind))) if (field !== 'name') (get(doc, kind) as Dict).set(field, value);
  }
  const where = `${kind} ${name}`;

  // The order of the file, then the new entries.
  const oldSteps = byStepName(get(old, 'steps'));
  const newSteps = elements(get(doc, 'steps')) as Dict[];
  for (const spec of newSteps) {
    const before = oldSteps.get(stepName(spec).toLowerCase());
    if (truthy(before)) alignStep(spec, before ?? null, unit);
  }
  const pending = byStepName(newSteps);
  const steps: Value[] = [];
  for (const step of elements(get(old, 'steps'))) {
    const key = stepName(step).toLowerCase();
    const aligned = pending.get(key);
    steps.push(aligned ?? step);
    if (aligned === undefined) kept.push([where, `step ${stepName(step)} (not in the solution)`]);
    pending.delete(key);
  }
  steps.push(...newSteps.filter((s) => pending.has(stepName(s).toLowerCase())));
  if (steps.length) doc.set('steps', steps);

  const oldApis = byKey(get(old, 'custom_apis'));
  const newApis = entries(get(doc, 'custom_apis'));
  for (const [api, spec] of newApis) {
    const before = oldApis.get(lower(api));
    if (truthy(before)) alignApi(str(api), spec as Dict, before ?? null, unit);
  }
  const apis: Dict = new Map();
  for (const [api, spec] of entries(get(old, 'custom_apis'))) {
    const match = newApis.find(([k]) => lower(k) === lower(api));
    if (match) apis.set(...match);
    else {
      apis.set(api, spec);
      kept.push([where, `custom API ${str(api)} (not in the solution)`]);
    }
  }
  for (const [api, spec] of newApis) if (!apis.has(api)) apis.set(api, spec);
  if (apis.size) doc.set('custom_apis', apis);
  return new Map(['version', 'publisher', kind, 'steps', 'custom_apis'].filter((k) => doc.has(k)).map((k) => [k, get(doc, k)]));
}

/** A new file goes next to the project's .csproj — the only location rule of the format. */
function newFile(unit: SolutionUnit, root: string, projectsDir: string | undefined): string {
  const prefix = `${unit.solution.prefix}_`;
  const project = unit.kind === 'package' && unit.name.toLowerCase().startsWith(prefix) ? unit.name.slice(prefix.length) : unit.name;
  const name = `${project}${EXT}`;
  if (projectsDir) return path.join(path.isAbsolute(projectsDir) ? projectsDir : path.join(root, projectsDir), project, name);
  const wanted = `${project}.csproj`.toLowerCase();
  const [found, ...others] = filesBelow(root, (file) => file.toLowerCase() === wanted, (dir) => isSkippedFolder(dir.toLowerCase()));
  if (found !== undefined && !others.length) return path.join(path.dirname(found), name);
  throw new SolutionError(
    `${found === undefined ? 'no' : others.length + 1} ${project}.csproj below ${root} → pass --projects-dir <folder> to create ` +
      `the file in <folder>/${project}/, or create the plug-in project first`,
  );
}

const fileText = (header: string, doc: Dict): string => header + dumpYaml(doc, { handwritten: true });

function changeOf(unit: SolutionUnit, old: ExistingUnit | undefined, place: () => string, kept: Built['kept']): FileChange {
  const doc = document(unit, old?.data ?? new Map(), kept);
  if (!old) return { file: place(), before: null, after: fileText(HEADER, doc) };
  const { file, text } = old;
  return { file, before: text, after: equal(loadYaml(text), doc) ? text : fileText(headerOf(text), doc) };
}

export function build(solutions: readonly string[], root: string, projectsDir: string | undefined): Built {
  const read = readSolutions(solutions.map(plainPath));
  const existing = existingUnits(root, solutions);
  const { units, skipped } = resolve(read, existing);
  if (!units.size) throw new SolutionError('no plug-in package or assembly in the solution(s)');
  const kept: Built['kept'] = [];
  const changes = sortBy(units, ([key]) => key)
    .map(([key, unit]) => changeOf(unit, existing.get(key), () => newFile(unit, root, projectsDir), kept));
  for (const [key, { name }] of sortBy(existing, ([k]) => k)) {
    if (!units.has(key)) kept.push([name, 'not in the solution — file left as is']);
  }
  return { changes, kept, skipped };
}

/** Validates the files in a scratch folder, without their sources nor their build output: validate
 * and plan check them. */
export function validateResult(changes: readonly FileChange[]): Report {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dvac-'));
  try {
    for (const [i, { file, after }] of changes.entries()) writeNativeText(path.join(scratch, String(i), path.basename(file)), after);
    const { errors, warnings } = validatePath(scratch);
    const report = new Report();
    report.errors.push(...errors);
    report.warnings.push(...warnings.filter((w) => !w.includes('no build output')));
    return report;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
