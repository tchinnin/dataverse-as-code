/**
 * Gives every step and Custom API of the solutions its class and its package or assembly.
 *
 * A solution identifies the types of a package by an export key, not by class name. The class
 * comes from the name of the step when it follows the format of the Plugin Registration Tool, from
 * another step of the same type, or from the existing file.
 */
import * as path from 'node:path';
import { readText } from '../../core/files.ts';
import { loadYamlFile } from '../../core/model.ts';
import { elements, entries, get, has, hashKey, isDict, lower, str, truthy } from '../../core/python.ts';
import type { Dict, Value } from '../../core/python.ts';
import { solutionFolderOf } from '../../core/solution.ts';
import type { FullApi, FullStep } from '../export.ts';
import { findFiles, stepName, unitKind } from '../model.ts';
import type { UnitKind } from '../model.ts';
import { scanSources } from '../sources.ts';
import type { Solution, SolutionApi, SolutionStep, TypeName } from './read.ts';

/** `<class>: <message> of <table>` */
const TOOL_NAME = /^([A-Za-z_][\p{L}\p{N}_.]*): ([A-Za-z_][\p{L}\p{N}_]*)(?: of ([\p{L}\p{N}_]+))?\n?$/u;
/** Ids of platform messages, identical in every environment. */
const KNOWN_MESSAGES = new Map([
  ['9ebdbb1b-ea3e-db11-86a7-000a3a5473e8', 'Create'],
  ['20bebb1b-ea3e-db11-86a7-000a3a5473e8', 'Update'],
  ['a1bdbb1b-ea3e-db11-86a7-000a3a5473e8', 'Delete'],
]);

/** A model file. */
export interface ExistingUnit {
  file: string;
  text: string;
  data: Dict;
  kind: UnitKind;
  name: string;
  /** The classes its project declares or that it names. */
  classes: ReadonlySet<string>;
}

/** The model files below a folder, by lowercase name; those inside a solution are ignored. */
export function existingUnits(root: string, solutions: readonly string[]): Map<string, ExistingUnit> {
  const out = new Map<string, ExistingUnit>();
  for (const file of findFiles(root)) {
    if (solutionFolderOf(file, solutions) !== undefined) continue;
    const data = loadYamlFile(file);
    if (!isDict(data) || !(has(data, 'package') || has(data, 'assembly'))) continue;
    const kind = unitKind(data);
    const spec = get(data, kind);
    const name = truthy(spec) ? get(spec, 'name') : null;
    if (!truthy(name)) continue;
    const named = [...elements(get(data, 'steps')), ...entries(get(data, 'custom_apis')).map(([, api]) => (truthy(api) ? api : new Map()))]
      .map((v) => get(v, 'plugin')).filter(truthy);
    out.set(lower(name), {
      file, text: readText(file), data, kind, name: str(name),
      classes: new Set([...scanSources(path.dirname(file)).keys(), ...named].map(hashKey)),
    });
  }
  return out;
}

/** A package or assembly of the solutions, with what was resolved. */
export interface SolutionUnit {
  kind: UnitKind;
  name: string;
  solution: Solution;
  steps: Map<string, FullStep>;
  apis: Map<string, FullApi>;
}

export interface Resolved {
  units: Map<string, SolutionUnit>;
  /** `[where, why]`: what could not be given to a unit, or not completely. */
  skipped: [string, string][];
}

const toolName = (name: string): { plugin: string; message: string } | null => {
  const [, plugin, message] = TOOL_NAME.exec(name) ?? [];
  return plugin !== undefined && message !== undefined ? { plugin, message } : null;
};

/** Export key → class, learned from the steps whose name gives the class. */
function classByExportKey(steps: readonly SolutionStep[]): Map<string, string> {
  const found = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const { name, exportKey } of steps) {
    const plugin = toolName(name)?.plugin;
    if (!exportKey || plugin === undefined) continue;
    if ((found.get(exportKey) ?? plugin) !== plugin) ambiguous.add(exportKey);
    else found.set(exportKey, plugin);
  }
  for (const key of ambiguous) found.delete(key);
  return found;
}

const firstTruthy = (...values: (Value | undefined)[]): Value => values.find((v) => truthy(v)) ?? null;

class Resolver {
  readonly units = new Map<string, SolutionUnit>();
  readonly skipped: [string, string][] = [];
  private readonly existing: ReadonlyMap<string, ExistingUnit>;
  private readonly types: Map<string, TypeName>;
  private readonly classes: Map<string, string>;

  constructor(solutions: readonly Solution[], existing: ReadonlyMap<string, ExistingUnit>) {
    this.existing = existing;
    for (const solution of solutions) {
      for (const [key, unit] of solution.units) {
        if (!this.units.has(key)) this.units.set(key, { ...unit, solution, steps: new Map(), apis: new Map() });
      }
    }
    this.types = new Map(solutions.flatMap((s) => [...s.types]));
    this.classes = classByExportKey(solutions.flatMap((s) => s.steps));
  }

  /** The unit a class or a Custom API belongs to, or null when it cannot be told. */
  private unitFor(
    { plugin, assembly, api, exportKey }: { plugin: Value; assembly: string | null; api?: string; exportKey: string | null },
  ): SolutionUnit | null {
    const named = assembly ? this.units.get(assembly.toLowerCase()) : undefined;
    if (named) return named;
    const all = [...this.units.values()];
    if (all.length === 1) return all[0] ?? null;
    // Only the types of a package are identified by an export key.
    const packages = all.filter((u) => u.kind === 'package');
    if (exportKey && packages.length === 1) return packages[0] ?? null;
    const owners = [...this.existing].filter(([key, { data, classes }]) =>
      this.units.has(key) &&
      ((truthy(plugin) && classes.has(hashKey(plugin))) ||
        (api !== undefined && entries(get(data, 'custom_apis')).map(([name]) => lower(name)).includes(api))));
    return owners.length === 1 ? this.units.get(owners[0]?.[0] ?? '') ?? null : null;
  }

  private existingStep(name: string): Value {
    for (const { data } of this.existing.values()) {
      for (const step of elements(get(data, 'steps'))) if (stepName(step).toLowerCase() === name.toLowerCase()) return step;
    }
    return new Map();
  }

  step({ messageId, exportKey, typeId, type, ...step }: SolutionStep): void {
    const where = `step ${step.name}`;
    const fromName = toolName(step.name);
    const known = this.existingStep(step.name);
    const typed = typeId ? this.types.get(typeId) : undefined;
    const plugin = firstTruthy(type?.name, typed?.name, fromName?.plugin, exportKey ? this.classes.get(exportKey) : null, get(known, 'plugin'));
    const message = firstTruthy(fromName?.message, KNOWN_MESSAGES.get(messageId), get(known, 'message'));
    if (!truthy(plugin) || !truthy(message)) {
      this.skipped.push([
        where,
        "plug-in class or message unknown — the name does not follow '<class>: <message> of <table>' and no other source names it",
      ]);
      return;
    }
    const unit = this.unitFor({ plugin, assembly: (type?.assembly || typed?.assembly) ?? null, exportKey });
    if (!unit) {
      this.skipped.push([
        where,
        `cannot tell which package or assembly holds '${str(plugin)}' — describe the step in its file once, then import again`,
      ]);
      return;
    }
    unit.steps.set(step.name.toLowerCase(), { ...step, plugin, message: str(message), enabled: get(known, 'enabled', true) });
  }

  customApi({ exportKey, typeId, ...api }: SolutionApi): void {
    const where = `custom API ${api.uniquename}`;
    const key = api.uniquename.toLowerCase();
    const typed = typeId ? this.types.get(typeId) : undefined;
    const known = [...this.existing.values()].flatMap(({ data }) => entries(get(data, 'custom_apis')))
      .find(([name]) => lower(name) === key)?.[1] ?? null;
    const plugin = firstTruthy(typed?.name, exportKey ? this.classes.get(exportKey) : null, truthy(known) ? get(known, 'plugin') : null);
    if (!truthy(plugin) && (exportKey ?? typeId)) {
      this.skipped.push([where, 'plug-in class unknown (export key only) — set custom_apis.<name>.plugin in the file']);
    }
    const unit = this.unitFor({ plugin, assembly: typed?.assembly ?? null, api: key, exportKey });
    if (unit) unit.apis.set(api.uniquename, { ...api, plugin });
    else this.skipped.push([where, 'cannot tell which package or assembly implements it']);
  }
}

export function resolve(solutions: readonly Solution[], existing: ReadonlyMap<string, ExistingUnit>): Resolved {
  const resolver = new Resolver(solutions, existing);
  for (const { steps } of solutions) for (const step of steps) resolver.step(step);
  for (const { apis } of solutions) for (const api of apis.values()) resolver.customApi(api);
  return resolver;
}
