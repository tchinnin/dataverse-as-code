/** The registrations of the environment, in the words of the model. */
import { GuardError } from '../core/errors.ts';
import * as crypto from 'node:crypto';
import type { Api } from '../core/api.ts';
import { checkSolution, odataText } from '../core/api.ts';
import { get, item, lower, sortText, str, strip, truthy } from '../core/python.ts';
import type { Value } from '../core/python.ts';
import type { Artifact } from './artifact.ts';
import {
  ALLOWED_STEPS, BINDINGS, IMAGE_TYPES, MAIN_OPERATION_STAGE, MODES, PARAM_TYPES, STAGES, nameOf,
} from './model.ts';
import type { CustomApi, Image, Param, Section, Step, UnitKind } from './model.ts';

/** Solution components managed by the tool. Plug-in types and step images are not solution
 * components: they travel with their assembly and their step. */
export const COMPONENT_TABLE = {
  package: 'pluginpackage', assembly: 'pluginassembly', step: 'sdkmessageprocessingstep', customapi: 'customapi',
  request: 'customapirequestparameter', response: 'customapiresponseproperty',
} as const;
export type ComponentKind = keyof typeof COMPONENT_TABLE;
/** The other codes are read from solutioncomponentdefinitions, never hard-coded. */
const FIXED_COMPONENT_TYPES: readonly [string, number][] = [['pluginassembly', 91], ['sdkmessageprocessingstep', 92]];

export const PARAM_TABLES: Record<Section, { entitySet: string; idField: string }> = {
  request: { entitySet: 'customapirequestparameters', idField: 'customapirequestparameterid' },
  response: { entitySet: 'customapiresponseproperties', idField: 'customapiresponsepropertyid' },
};

const STEP_QUERY =
  '$select=sdkmessageprocessingstepid,name,description,stage,mode,rank,filteringattributes,' +
  'configuration,asyncautodelete,statecode,_eventhandler_value,_impersonatinguserid_value' +
  '&$expand=sdkmessageid($select=name),sdkmessagefilterid($select=primaryobjecttypecode)';
const IMAGE_SELECT =
  '$select=sdkmessageprocessingstepimageid,name,entityalias,imagetype,attributes,messagepropertyname,_sdkmessageprocessingstepid_value';
const API_SELECT =
  '$select=customapiid,uniquename,name,displayname,description,bindingtype,boundentitylogicalname,isfunction,isprivate,' +
  'allowedcustomprocessingsteptype,workflowsdkstepenabled,executeprivilegename,_plugintypeid_value';
const IDS_PER_REQUEST = 15;

/** One model file: what it wants, and the build it points to. */
export interface Unit {
  file: string;
  kind: UnitKind;
  name: string;
  id: string | null;
  solution: string;
  prefix: string;
  artifact: Artifact;
  steps: Step[];
  custom_apis: Map<string, CustomApi>;
}

export type ServerImage = Image & { id: string };
export type ServerStep = Required<Omit<Step, 'images'>> & {
  id: string;
  images: Map<string, ServerImage>;
  duplicate_images: string[];
  /** Runs as a chosen user: the format can't describe it. */
  impersonates: boolean;
};
export type ServerParam = Param & { id: string };
export type ServerCustomApi = Required<Omit<CustomApi, Section>> & { id: string } & Record<Section, Map<string, ServerParam>>;

export interface Assembly {
  id: string;
  name: string;
}

export interface ServerUnit {
  /** Null when the package or assembly isn't registered. */
  id: string | null;
  version: Value;
  /** Null when the content can't be read. */
  sha256: string | null;
  assemblies: Assembly[];
  /** Id by type name. */
  types: Map<string, string>;
  steps: Map<string, ServerStep>;
  /** Names shared by several steps: they can't be told apart. */
  duplicate_steps: string[];
  custom_apis: Map<string, ServerCustomApi>;
  /** Custom APIs that a type of the unit implements, and that the model doesn't describe. */
  scope_apis: string[];
}

export type ComponentTypes = Record<ComponentKind, number | null>;

export interface ServerState {
  componentTypes: ComponentTypes;
  solutions: Map<string, { id: string; members: Set<string> }>;
  units: Map<string, ServerUnit>;
}

export type ReadApi = Pick<Api, 'get' | 'getAll' | 'download'>;
type Rows = Pick<Api, 'getAll'>;

const lowerText = (v: Value): string => (truthy(v) ? lower(v) : '');
const text = (v: Value): string => (truthy(v) ? str(v) : '');
/** A comma-separated list of columns. */
export const columnsOf = (v: Value): string[] =>
  sortText(text(v).split(',').map((a) => strip(a).toLowerCase()).filter(Boolean));
const orFilter = (field: string, values: readonly (string | number)[]): string => `(${values.map((v) => `${field} eq ${v}`).join(' or ')})`;

/** The rows whose lookup is one of the ids, a few ids per request. */
async function* rowsOf(api: Rows, query: string, field: string, ids: Iterable<string>): AsyncGenerator<Value> {
  const all = [...ids];
  for (let i = 0; i < all.length; i += IDS_PER_REQUEST) {
    yield* await api.getAll(`${query}&$filter=${orFilter(field, all.slice(i, i + IDS_PER_REQUEST))}`);
  }
}

/** Solution component type of each kind, null when the environment doesn't know it. */
export async function componentTypes(api: Rows): Promise<ComponentTypes> {
  const codes = new Map(FIXED_COMPONENT_TYPES);
  const wanted = Object.values(COMPONENT_TABLE).filter((table) => !codes.has(table));
  for (const row of await api.getAll(
    'solutioncomponentdefinitions?$select=solutioncomponenttype,primaryentityname' +
      `&$filter=${wanted.map((t) => `primaryentityname eq ${odataText(t)}`).join(' or ')}`,
  )) codes.set(str(item(row, 'primaryentityname')), Number(item(row, 'solutioncomponenttype')));
  return Object.fromEntries(
    Object.entries(COMPONENT_TABLE).map(([kind, table]) => [kind, codes.get(table) ?? null]),
  ) as ComponentTypes;
}

/** Ids of the components of a solution, for some component types. */
export async function solutionMembers(api: Rows, solutionId: string, types: readonly (number | null)[]): Promise<Set<string>> {
  const codes = [...new Set(types.filter((c) => c !== null))].sort((a, b) => a - b);
  if (!codes.length) return new Set();
  const rows = await api.getAll(
    `solutioncomponents?$select=objectid,componenttype&$filter=_solutionid_value eq ${solutionId} and ${orFilter('componenttype', codes)}`,
  );
  return new Set(rows.map((row) => lower(item(row, 'objectid'))));
}

const sha256 = (bytes: Uint8Array): string => crypto.createHash('sha256').update(bytes).digest('hex');

async function contentSha(api: ReadApi, kind: UnitKind, id: string): Promise<string | null> {
  const row = await api.get(`${kind === 'package' ? 'pluginpackages' : 'pluginassemblies'}(${id})?$select=content`);
  const content = get(row, 'content');
  if (truthy(content)) return sha256(Buffer.from(str(content), 'base64'));
  if (kind !== 'package') return null;
  const file = await api.download(`pluginpackages(${id})/package/$value`); // the content is in file storage
  return file?.length ? sha256(file) : null;
}

export async function readAssemblies(api: Rows, { kind, name }: Pick<Unit, 'kind' | 'name'>, id: string): Promise<Assembly[]> {
  if (kind === 'assembly') return [{ id, name }];
  const rows = await api.getAll(`pluginassemblies?$select=pluginassemblyid,name&$filter=_packageid_value eq ${id}`);
  return rows.map((row) => ({ id: str(item(row, 'pluginassemblyid')), name: text(get(row, 'name')) }));
}

export async function readTypes(api: Rows, assemblies: readonly Assembly[]): Promise<Map<string, string>> {
  const types = new Map<string, string>();
  for (const { id } of assemblies) {
    for (const row of await api.getAll(`plugintypes?$select=plugintypeid,typename&$filter=_pluginassemblyid_value eq ${id}`)) {
      types.set(str(item(row, 'typename')), str(item(row, 'plugintypeid')));
    }
  }
  return types;
}

type TypeNames = ReadonlyMap<string, string>;

function stepOf(row: Value, types: TypeNames): ServerStep {
  const lookup = (field: string): Value => (truthy(get(row, field)) ? get(row, field) : new Map());
  const table = get(lookup('sdkmessagefilterid'), 'primaryobjecttypecode');
  return {
    id: str(item(row, 'sdkmessageprocessingstepid')), name: str(item(row, 'name')),
    plugin: types.get(lowerText(get(row, '_eventhandler_value'))) ?? null, message: text(get(lookup('sdkmessageid'), 'name')),
    table: truthy(table) && table !== 'none' ? lower(table) : null,
    stage: nameOf(STAGES, get(row, 'stage')) ?? str(get(row, 'stage')), mode: nameOf(MODES, get(row, 'mode')) ?? str(get(row, 'mode')),
    rank: get(row, 'rank'), filtering_attributes: columnsOf(get(row, 'filteringattributes')),
    configuration: text(get(row, 'configuration')), description: text(get(row, 'description')),
    async_auto_delete: truthy(get(row, 'asyncautodelete')), enabled: get(row, 'statecode') === 0,
    images: new Map(), duplicate_images: [], impersonates: truthy(get(row, '_impersonatinguserid_value')),
  };
}

const imageOf = (row: Value): ServerImage => ({
  id: str(item(row, 'sdkmessageprocessingstepimageid')), name: str(item(row, 'name')), alias: get(row, 'entityalias'),
  type: nameOf(IMAGE_TYPES, get(row, 'imagetype')), attributes: columnsOf(get(row, 'attributes')),
  message_property: get(row, 'messagepropertyname'),
});

async function readParams(api: Rows, apiId: string, section: Section): Promise<Map<string, ServerParam>> {
  const { entitySet, idField } = PARAM_TABLES[section];
  const optional = section === 'request' ? ',isoptional' : '';
  const rows = await api.getAll(
    `${entitySet}?$select=${idField},uniquename,name,displayname,description,type,logicalentityname${optional}` +
      `&$filter=_customapiid_value eq ${apiId}`,
  );
  return new Map(rows.map((row) => [lower(item(row, 'uniquename')), {
    id: str(item(row, idField)), uniquename: str(item(row, 'uniquename')), type: nameOf(PARAM_TYPES, get(row, 'type')),
    table: lowerText(get(row, 'logicalentityname')) || null, name: text(get(row, 'name')),
    display_name: text(get(row, 'displayname')), description: text(get(row, 'description')),
    ...(section === 'request' ? { optional: truthy(get(row, 'isoptional')) } : {}),
  }]));
}

/** A Custom API by its unique name. */
export async function readCustomApi(api: Rows, uniqueName: string, types: ReadonlyMap<string, string>): Promise<ServerCustomApi | null> {
  const [row] = await api.getAll(`customapis?${API_SELECT}&$filter=uniquename eq ${odataText(uniqueName)}`);
  if (row === undefined) return null;
  const id = str(item(row, 'customapiid'));
  return {
    id, uniquename: str(item(row, 'uniquename')), name: text(get(row, 'name')), display_name: text(get(row, 'displayname')),
    description: text(get(row, 'description')), binding: nameOf(BINDINGS, get(row, 'bindingtype')),
    bound_table: lowerText(get(row, 'boundentitylogicalname')) || null, is_function: truthy(get(row, 'isfunction')),
    is_private: truthy(get(row, 'isprivate')), allowed_steps: nameOf(ALLOWED_STEPS, get(row, 'allowedcustomprocessingsteptype')),
    workflow_enabled: truthy(get(row, 'workflowsdkstepenabled')), execute_privilege: text(get(row, 'executeprivilegename')) || null,
    plugin: typeNames(types).get(lowerText(get(row, '_plugintypeid_value'))) ?? null,
    request: await readParams(api, id, 'request'), response: await readParams(api, id, 'response'),
  };
}

/** Type name by id. */
const typeNames = (types: ReadonlyMap<string, string>): Map<string, string> => new Map([...types].map(([name, id]) => [id.toLowerCase(), name]));

/** Records a name met again: it stays in the first place, and is reported once. */
function reportDuplicate(names: string[], name: string): void {
  if (!names.some((n) => n.toLowerCase() === name.toLowerCase())) names.push(name);
}

/** The state of one package or assembly: its types, steps, images and Custom APIs. */
export async function readUnit(api: ReadApi, unit: Pick<Unit, 'kind' | 'name' | 'custom_apis'>): Promise<ServerUnit> {
  const { kind, name } = unit;
  const server: ServerUnit = {
    id: null, version: null, sha256: null, assemblies: [], types: new Map(), steps: new Map(), duplicate_steps: [],
    custom_apis: new Map(), scope_apis: [],
  };
  const [row] = await api.getAll(kind === 'package'
    ? `pluginpackages?$select=pluginpackageid,uniquename,version,ismanaged&$filter=uniquename eq ${odataText(name)}`
    : `pluginassemblies?$select=pluginassemblyid,name,version,ismanaged&$filter=name eq ${odataText(name)}`);
  if (row !== undefined) {
    if (truthy(get(row, 'ismanaged'))) {
      throw new GuardError(
        `${kind} '${name}' is MANAGED in this environment — refusing to run. ` +
          'Registrations only change in the environment where their package or assembly is unmanaged.',
      );
    }
    server.id = str(item(row, `plugin${kind}id`));
    server.version = get(row, 'version');
    server.sha256 = await contentSha(api, kind, server.id);
    server.assemblies = await readAssemblies(api, unit, server.id);
  }
  server.types = await readTypes(api, server.assemblies);
  const types = typeNames(server.types);

  for await (const step of rowsOf(api, `sdkmessageprocessingsteps?${STEP_QUERY}`, '_eventhandler_value', server.types.values())) {
    if (get(step, 'stage') === MAIN_OPERATION_STAGE) continue; // the implementation of a Custom API: Dataverse owns it
    const key = lower(item(step, 'name'));
    // The Plugin Registration Tool gives the same default name to steps that differ only by stage
    // or mode.
    if (server.steps.has(key)) reportDuplicate(server.duplicate_steps, str(item(step, 'name')));
    else server.steps.set(key, stepOf(step, types));
  }
  const byId = new Map([...server.steps.values()].map((s) => [s.id.toLowerCase(), s]));
  for await (const image of rowsOf(
    api, `sdkmessageprocessingstepimages?${IMAGE_SELECT}`, '_sdkmessageprocessingstepid_value', byId.keys(),
  )) {
    const step = byId.get(lowerText(get(image, '_sdkmessageprocessingstepid_value')));
    if (!step) continue;
    const key = lower(item(image, 'name'));
    if (step.images.has(key)) reportDuplicate(step.duplicate_images, str(item(image, 'name')));
    else step.images.set(key, imageOf(image));
  }

  // The Custom APIs of the model by name, then the others that a type of the unit implements.
  for (const [key, { uniquename }] of unit.custom_apis) {
    const found = await readCustomApi(api, uniquename, server.types);
    if (found) server.custom_apis.set(key, found);
  }
  for await (const other of rowsOf(api, 'customapis?$select=customapiid,uniquename', '_plugintypeid_value', server.types.values())) {
    if (!unit.custom_apis.has(lower(item(other, 'uniquename')))) server.scope_apis.push(str(item(other, 'uniquename')));
  }
  return server;
}

export async function readServer(api: ReadApi & Pick<Api, 'url'>, units: readonly Unit[]): Promise<ServerState> {
  const types = await componentTypes(api);
  const solutions: ServerState['solutions'] = new Map();
  for (const { solution } of units) {
    if (solutions.has(solution)) continue;
    const id = await checkSolution(api, solution);
    solutions.set(solution, { id, members: await solutionMembers(api, id, Object.values(types)) });
  }
  const read: ServerState['units'] = new Map();
  for (const unit of units) read.set(unit.name.toLowerCase(), await readUnit(api, unit));
  return { componentTypes: types, solutions, units: read };
}
