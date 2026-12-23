import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ApiError } from '../../src/core/errors.ts';
import { loadUnit } from '../../src/plugins/commands.ts';
import type { ApplyApi } from '../../src/plugins/apply.ts';
import type { Action, PluginDiff } from '../../src/plugins/diff.ts';
import type { CustomApi, Param } from '../../src/plugins/model.ts';
import type {
  ComponentTypes, ReadApi, ServerCustomApi, ServerImage, ServerParam, ServerState, ServerStep, ServerUnit, Unit,
} from '../../src/plugins/server.ts';
import { json, pluginFiles } from '../support.ts';
import { zip } from '../zip.ts';

export const { samples: SAMPLES, solution: SOLUTION_FIXTURE, examples: EXAMPLES } = pluginFiles('plugins');
export const PACKAGE_FILE = 'Contoso.Crm.Plugins.dv.plugin.yaml';
export const ASSEMBLY_FILE = 'Legacy.Plugins.dv.plugin.yaml';
export const SOLUTION = 'prfx_crm_Core';
export const LEGACY_STEP = 'Legacy - Account address sync';
export const COMPONENT_TYPES: ComponentTypes = {
  package: 10090, assembly: 91, step: 92, customapi: 10027, request: 10028, response: 10029,
};
const SHA = 'a'.repeat(64);

/** The sample package, then the sample assembly, as if they were built. */
export function loadUnits(): [pack: Unit, assembly: Unit] {
  const load = (file: string): Unit => {
    const unit = loadUnit(path.join(SAMPLES, file));
    return { ...unit, artifact: { path: `/build/${unit.name}.nupkg`, sha256: SHA, version: '1.0.0', nuspecId: 'Contoso.Crm.Plugins' } };
  };
  return [load(PACKAGE_FILE), load(ASSEMBLY_FILE)];
}

/** An environment identical to the model, everything in the solution. Records the id of the
 * packages and assemblies in the units, as apply does. */
export function mirror(units: readonly Unit[]): ServerState {
  let count = 0;
  const id = (): string => `00000000-0000-0000-0000-${String(++count).padStart(12, '0')}`;
  const members = new Set<string>();
  const member = (): string => {
    const added = id();
    members.add(added);
    return added;
  };
  const mirrorUnit = (u: Unit): ServerUnit => {
    u.id = member();
    const assembly = { id: u.kind === 'package' ? member() : u.id, name: u.name };
    const classes = [...u.steps.map((s) => s.plugin), ...[...u.custom_apis.values()].map((a) => a.plugin)];
    const steps = u.steps.map((s): ServerStep => ({
      configuration: '', description: '', async_auto_delete: false, ...s, id: member(), duplicate_images: [], impersonates: false,
      images: new Map([...s.images].map(([key, image]): [string, ServerImage] => [key, { ...image, id: id() }])),
    }));
    const param = (api: CustomApi, p: Param): ServerParam => {
      const { name = `${api.uniquename}.${p.uniquename}`, display_name: display = p.uniquename, description = display } = p;
      return { ...p, id: member(), name, display_name: display, description };
    };
    const params = (api: CustomApi, of: Map<string, Param>) => new Map([...of].map(([key, p]): [string, ServerParam] => [key, param(api, p)]));
    const apis = [...u.custom_apis].map(([key, a]): [string, ServerCustomApi] => [key, {
      name: a.uniquename, description: a.display_name, execute_privilege: null, plugin: null, ...a, id: member(),
      request: params(a, a.request), response: params(a, a.response),
    }]);
    return {
      id: u.id, version: '1.0.0', sha256: u.artifact.sha256, assemblies: [assembly],
      types: new Map([...new Set(classes)].filter((c) => typeof c === 'string').map((c) => [c, id()])),
      steps: new Map(steps.map((s) => [s.name.toLowerCase(), s])), duplicate_steps: [], custom_apis: new Map(apis), scope_apis: [],
    };
  };
  return state(units, mirrorUnit, members);
}

const state = (units: readonly Unit[], server: (u: Unit) => ServerUnit, members: Set<string>): ServerState => ({
  componentTypes: { ...COMPONENT_TYPES }, solutions: new Map([[SOLUTION, { id: 's1', members }]]),
  units: new Map(units.map((u) => [u.name.toLowerCase(), server(u)])),
});

export const emptyServer = (units: readonly Unit[]): ServerState => state(units, () => ({
  id: null, version: null, sha256: null, assemblies: [], types: new Map(), steps: new Map(), duplicate_steps: [],
  custom_apis: new Map(), scope_apis: [],
}), new Set());

/** The value a test needs to be there. */
export function found<T>(value: T | null | undefined): T {
  assert.ok(value !== undefined && value !== null);
  return value;
}
export const packageOf = (s: ServerState): ServerUnit => found(s.units.get('prfx_contoso.crm.plugins'));
export const assemblyOf = (s: ServerState): ServerUnit => found(s.units.get('legacy.plugins'));
export const stepOf = (unit: ServerUnit, plugin: string): ServerStep => found([...unit.steps.values()].find((s) => s.plugin === plugin));
export const ops = ({ actions }: Pick<PluginDiff, 'actions'>): string[][] => actions.map((a) => [a.op, a.kind, a.name]);
export const kinds = ({ actions }: Pick<PluginDiff, 'actions'>): string[][] => actions.map((a) => [a.op, a.kind]);

export function makePackage(file: string, id: string, version: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, zip({
    [`${id}.nuspec`]: '<?xml version="1.0"?><package xmlns="http://schemas.microsoft.com/packaging/2013/05/nuspec.xsd">' +
      `<metadata><id>${id}</id><version>${version}</version></metadata></package>`,
    [`lib/net48/${id}.dll`]: `MZ${version}`,
  }, { compress: true }));
}

export interface Call {
  method: string;
  path: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
  fatal: readonly string[];
}

/** A Web API that answers by start of path, records the calls and refuses the changes when asked. */
export function fakeApi(rows: Record<string, object[]> = {}, refuse?: { status: number; code: string }): ApplyApi & ReadApi & { calls: Call[] } {
  const calls: Call[] = [];
  const change = (method: string, target: string, body?: unknown, { headers = {}, fatal = [] }: Partial<Call> = {}): void => {
    calls.push({ method, path: target, body: body as Call['body'], headers, fatal });
    if (refuse) throw new ApiError(refuse.status, refuse.code, 'refused', target);
  };
  return {
    url: 'https://a-dev.crm4.dynamics.com', calls,
    request: (method, target, body, options) => {
      change(method, target, body, options);
      return Promise.resolve(json({}));
    },
    requestId: (method, target, body, options) => {
      change(method, target, body, options);
      return Promise.resolve(`10000000-0000-0000-0000-${String(calls.length).padStart(12, '0')}`);
    },
    getAll: (target) => Promise.resolve((Object.entries(rows).find(([start]) => target.startsWith(start))?.[1] ?? []).map(json)),
    get: () => Promise.resolve(json({ content: 'eA==' })),
    download: () => Promise.resolve(null),
  };
}

export const action = (a: Partial<Action> & Pick<Action, 'op' | 'kind'>): Action => ({ unit: 'prfx_Contoso.Crm.Plugins', name: 'x', ...a });
