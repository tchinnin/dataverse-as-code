/** What `compare` finds between the model files and the solutions, field by field, as plan does
 * with the server. */
import { plainPath } from '../../core/files.ts';
import { equal, get, repr, sortText, str, truthy } from '../../core/python.ts';
import type { Value } from '../../core/python.ts';
import { Report } from '../../core/report.ts';
import { SolutionError } from '../../core/solution.ts';
import type { Comparison } from '../../core/solution.ts';
import { OPTIONAL_PARAM_FIELDS, OPTIONAL_STEP_FIELDS, PARAM_SECTIONS, desiredApis, desiredSteps } from '../model.ts';
import type { CustomApi } from '../model.ts';
import { validateUnit } from '../validate.ts';
import { readSolutions } from './read.ts';
import { existingUnits, resolve } from './resolve.ts';
import type { ExistingUnit, SolutionUnit } from './resolve.ts';

const STEP_FIELDS = ['plugin', 'message', 'table', 'stage', 'mode', 'rank', 'filtering_attributes', ...OPTIONAL_STEP_FIELDS] as const;
const IMAGE_FIELDS = ['alias', 'type', 'attributes', 'message_property'] as const;
const API_FIELDS = [
  'binding', 'bound_table', 'is_function', 'allowed_steps', 'workflow_enabled', 'display_name', 'is_private', 'name', 'description',
  'execute_privilege', 'plugin',
] as const;
const PARAM_FIELDS = ['type', 'table', 'optional', ...OPTIONAL_PARAM_FIELDS] as const;

type Fields<F extends string> = { readonly [field in F]?: Value };

class Comparer {
  readonly result: Comparison = { onlySolution: [], onlyModel: [], differs: [], undeclared: [], skipped: [] };
  /** Lowercase `step …` and `custom api …` that could not be resolved. */
  private readonly unresolved: ReadonlySet<string>;

  constructor(skipped: readonly (readonly [string, string])[]) {
    this.result.skipped = skipped.map(([where, why]) => `${where}: ${why}`);
    this.unresolved = new Set(skipped.map(([where]) => where.toLowerCase()));
  }

  private fields<F extends string>(where: string, want: Fields<F>, have: Fields<F>, fields: readonly F[]): void {
    for (const field of fields) {
      const [model, solution] = [want[field], have[field] ?? null];
      if (model === undefined || equal(model, solution)) continue;
      // Dataverse doesn't tell messages apart by case.
      if (field === 'message' && str(model).toLowerCase() === str(solution).toLowerCase()) continue;
      this.result.differs.push(`${where}.${field}: model=${repr(model)}  solution=${repr(solution)}`);
    }
  }

  unit({ data, kind, name }: ExistingUnit, unit: SolutionUnit): void {
    if (unit.kind !== kind) this.result.differs.push(`${name}.kind: model=${repr(kind)}  solution=${repr(unit.kind)}`);
    this.steps(name, data, unit);
    this.apis(data, unit);
  }

  private steps(unitName: string, data: Value, unit: SolutionUnit): void {
    const { onlySolution, onlyModel, undeclared } = this.result;
    const wanted = new Map(desiredSteps(data).map((s) => [s.name.toLowerCase(), s]));
    for (const [key, want] of wanted) {
      const have = unit.steps.get(key);
      const where = `${unitName} / step ${want.name}`;
      if (!have) {
        if (!this.unresolved.has(`step ${key}`)) onlyModel.push(`step ${want.name} (${unitName})`);
        continue;
      }
      this.fields(where, want, have, STEP_FIELDS);
      for (const field of OPTIONAL_STEP_FIELDS) {
        if (want[field] !== undefined || !truthy(have[field]) || (field === 'async_auto_delete' && have.mode !== 'async')) continue;
        undeclared.push(`${where}.${field} = ${repr(have[field])}`);
      }
      for (const [imageKey, image] of want.images) {
        const existing = have.images.get(imageKey);
        if (existing) this.fields(`${where} / image ${image.name}`, image, existing, IMAGE_FIELDS);
        else onlyModel.push(`image ${image.name} of step ${want.name}`);
      }
      for (const imageKey of sortText([...have.images.keys()].filter((k) => !want.images.has(k)))) {
        onlySolution.push(`image ${have.images.get(imageKey)?.name ?? ''} of step ${want.name}`);
      }
    }
    for (const key of sortText([...unit.steps.keys()].filter((k) => !wanted.has(k)))) {
      const step = unit.steps.get(key);
      if (step) onlySolution.push(`step ${step.name} (${unitName}: ${step.message}${step.table ? ` of ${step.table}` : ''}, ${str(step.stage)})`);
    }
  }

  private apis(data: Value, unit: SolutionUnit): void {
    const { onlySolution, onlyModel, undeclared } = this.result;
    const inSolution = new Map([...unit.apis].map(([name, api]) => [name.toLowerCase(), api]));
    const wanted = desiredApis(data);
    for (const [key, want] of wanted) {
      const have = inSolution.get(key);
      const where = `custom API ${want.uniquename}`;
      if (!have) {
        if (!this.unresolved.has(`custom api ${key}`)) onlyModel.push(where);
        continue;
      }
      // The solution may hold only the export key of the class.
      this.fields(where, want, have, truthy(have.plugin) ? API_FIELDS : API_FIELDS.filter((f) => f !== 'plugin'));
      for (const field of ['description', 'execute_privilege'] as const) {
        if (want[field] === undefined && truthy(have[field])) undeclared.push(`${where}.${field} = ${repr(have[field])}`);
      }
      for (const section of PARAM_SECTIONS) this.params(section, want, have);
    }
    for (const key of sortText([...inSolution.keys()].filter((k) => !wanted.has(k)))) {
      onlySolution.push(`custom API ${inSolution.get(key)?.uniquename ?? ''}`);
    }
  }

  private params(section: 'request' | 'response', want: CustomApi, have: CustomApi): void {
    for (const [key, param] of want[section]) {
      const existing = have[section].get(key);
      if (existing) this.fields(`custom API ${want.uniquename}.${section}.${param.uniquename}`, param, existing, PARAM_FIELDS);
      else this.result.onlyModel.push(`${section} ${want.uniquename}.${param.uniquename}`);
    }
    for (const key of sortText([...have[section].keys()].filter((k) => !want[section].has(k)))) {
      this.result.onlySolution.push(`${section} ${want.uniquename}.${have[section].get(key)?.uniquename ?? ''}`);
    }
  }
}

export function compare(solutions: readonly string[], root: string): Comparison {
  const read = readSolutions(solutions.map(plainPath));
  const existing = existingUnits(root, solutions);
  for (const { file } of existing.values()) {
    const { errors } = validated(file);
    if (errors.length) throw new SolutionError(`${file} is invalid (${errors[0] ?? ''}) — run validate with dvac-plugins`);
  }
  const { units, skipped } = resolve(read, existing);
  const comparer = new Comparer(skipped);
  for (const key of sortText(new Set([...units.keys(), ...existing.keys()]))) {
    const [unit, model] = [units.get(key), existing.get(key)];
    if (unit && model) comparer.unit(model, unit);
    else if (unit) {
      comparer.result.onlySolution.push(`${unit.kind} ${unit.name} (${unit.steps.size} step(s), ${unit.apis.size} custom API(s))`);
    } else if (model) comparer.result.onlyModel.push(`${model.kind} ${str(get(get(model.data, model.kind), 'name'))}`);
  }
  return comparer.result;
}

function validated(file: string): Report {
  const report = new Report();
  validateUnit(file, report);
  return report;
}
