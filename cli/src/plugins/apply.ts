/** Executes the actions of a plan through the Web API and `pac plugin push`. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Api } from '../core/api.ts';
import { SOLUTION_HEADER, odataText } from '../core/api.ts';
import { ApiError, OperationError } from '../core/errors.ts';
import { readText, writeNativeText } from '../core/files.ts';
import type { Json } from '../core/json.ts';
import { item, keyError, str, strip, truthy } from '../core/python.ts';
import type { Value } from '../core/python.ts';
import type { Action, Changes } from './diff.ts';
import {
  ALLOWED_STEPS, BINDINGS, IMAGE_TYPES, MODES, OPTIONAL_STEP_FIELDS, PARAM_SECTIONS, PARAM_TYPES, STAGES, codeOf,
} from './model.ts';
import type { CustomApi, Param, Section, Step, UnitKind } from './model.ts';
import { pacPush } from './pac.ts';
import type { Push } from './pac.ts';
import { PARAM_TABLES, readAssemblies, readTypes, solutionMembers } from './server.ts';
import type { ComponentKind, ServerState, ServerUnit, Unit } from './server.ts';

const STEP_COLUMNS = { configuration: 'configuration', description: 'description', async_auto_delete: 'asyncautodelete' } as const;
const IMAGE_COLUMNS: Record<string, string> = { alias: 'entityalias', message_property: 'messagepropertyname' };
const API_COLUMNS: Record<string, string> = {
  name: 'name', display_name: 'displayname', description: 'description', is_private: 'isprivate',
  execute_privilege: 'executeprivilegename',
};

const ENABLED = { statecode: 0, statuscode: 1 };
const DISABLED = { statecode: 1, statuscode: 2 };

export type ApplyApi = Pick<Api, 'url' | 'request' | 'requestId' | 'getAll'>;
type Body = { [column: string]: Json };

const columnOf = (columns: Record<string, string>, field: string): string => {
  const column = columns[field];
  if (column === undefined) throw keyError(field);
  return column;
};

const ID_LINE = /^([ \t]+id:)([ \t]*)[^#\n]*?([ \t]*#[^\n]*)?(\n)?$/;

/** Records the id of the server in the model — the only edit the tool makes to a YAML file. */
export function writeId(file: string, kind: UnitKind, id: string): void {
  const lines = readText(file).split(/(?<=\n)/);
  const start = lines.findIndex((line) => new RegExp(`^${kind}:\\s*(?:#.*)?$`).test(line.replace(/\n$/, '')));
  if (start < 0) {
    throw new OperationError(`${path.basename(file)}: '${kind}:' must be a block mapping (one key per line) for the tool to record the id`);
  }
  let end = start + 1;
  while (end < lines.length && (/^[ \t]/.test(lines[end] ?? '') || !strip(lines[end] ?? ''))) end++;
  const block = lines.slice(start + 1, end);
  const at = block.findIndex((line) => ID_LINE.test(line));
  if (at >= 0) {
    lines[start + 1 + at] = (block[at] ?? '').replace(ID_LINE, (_, key: string, space: string, comment = '', newline = '') => {
      // An empty id: the spaces before the comment are before the id.
      const separator = String(comment).startsWith('#') ? ' ' : '';
      return `${key}${space || ' '}${id}${separator}${String(comment)}${String(newline)}`;
    });
  } else {
    const name = block.findIndex((line) => /^\s+name:/.test(line));
    const indent = name < 0 ? '  ' : /^\s*/.exec(block[name] ?? '')?.[0] ?? '';
    lines.splice(name < 0 ? start + 1 : start + 2 + name, 0, `${indent}id: ${id}\n`);
  }
  writeNativeText(file, lines.join(''));
}

const contentOf = (unit: Unit): string => fs.readFileSync(unit.artifact.path).toString('base64');

function paramBody(api: CustomApi, param: Param): Body {
  const { uniquename, display_name: displayName = uniquename } = param;
  return {
    uniquename, name: param.name ?? `${api.uniquename}.${uniquename}`, displayname: displayName,
    description: param.description ?? displayName, type: codeOf(PARAM_TYPES, param.type),
    ...(param.table ? { logicalentityname: param.table } : {}),
    ...(param.optional === undefined ? {} : { isoptional: param.optional }),
  };
}

export class Applier {
  /** What the user should know about the changes. */
  readonly notes: string[] = [];
  private readonly api: ApplyApi;
  private readonly units: Map<string, Unit>;
  private readonly state: ServerState;
  private readonly push: Push;
  /** Ids of the steps this run created. */
  private readonly stepIds = new Map<string, string>();

  constructor(api: ApplyApi, units: readonly Unit[], state: ServerState, push: Push = pacPush) {
    this.api = api;
    this.units = new Map(units.map((u) => [u.name.toLowerCase(), u]));
    this.state = state;
    this.push = push;
  }

  // -- helpers -------------------------------------------------------------- //
  private unit({ unit }: Action): Unit {
    const found = this.units.get(unit.toLowerCase());
    if (!found) throw keyError(unit);
    return found;
  }

  /** The state of a unit, updated with the ids of what this run creates. */
  private server({ name }: Unit): ServerUnit {
    const found = this.state.units.get(name.toLowerCase());
    if (!found) throw keyError(name);
    return found;
  }

  private async post(entitySet: string, body: Body, solution?: string): Promise<string> {
    const id = await this.api.requestId('POST', entitySet, body, solution ? { headers: { [SOLUTION_HEADER]: solution } } : {});
    if (!id) throw new OperationError(`POST ${entitySet}: the server did not return the id of the new record`);
    return id;
  }

  private async patch(record: string, body: Body): Promise<void> {
    await this.api.request('PATCH', record, body, { headers: { 'If-Match': '*' } });
  }

  async addComponent({ solution }: Pick<Unit, 'solution'>, id: string, component: number): Promise<void> {
    // DoNotIncludeSubcomponents is accepted only for a table (type 1), which this tool never adds:
    // any other type fails with 0x80040216, a validation error here, not one of the metadata cache.
    try {
      await this.api.request('POST', 'AddSolutionComponent', {
        ComponentId: id, ComponentType: component, SolutionUniqueName: solution, AddRequiredComponents: false,
        DoNotIncludeSubcomponents: false,
      }, { fatal: ['0x80040216'] });
    } catch (error) {
      // The assembly of a plug-in package cannot be a solution component.
      if (!(error instanceof ApiError && error.code?.toLowerCase() === '0x8004023b')) throw error;
      this.notes.push(`${id}: part of a plug-in package — the package carries it into the solution`);
    }
  }

  /** Adds to the solution what the server created by itself (the assembly of a standalone unit,
   * the parameters of a new Custom API) when the header did not. */
  private async ensureMembers(unit: Unit, kind: ComponentKind, ids: readonly string[]): Promise<void> {
    const component = this.state.componentTypes[kind];
    const solution = this.state.solutions.get(unit.solution);
    if (component === null || !solution || !ids.length) return;
    const members = await solutionMembers(this.api, solution.id, [component]);
    for (const id of ids) if (!members.has(id.toLowerCase())) await this.addComponent(unit, id, component);
  }

  private async refreshTypes(unit: Unit, id: string): Promise<void> {
    const server = this.server(unit);
    server.assemblies = await readAssemblies(this.api, unit, id);
    server.types = await readTypes(this.api, server.assemblies);
    if (unit.kind === 'assembly') await this.ensureMembers(unit, 'assembly', server.assemblies.map((a) => a.id));
  }

  private typeBind(unit: Unit, name: Value): string {
    const id = this.server(unit).types.get(str(name));
    if (!id) {
      throw new OperationError(
        `plugin type '${str(name)}' not found in ${unit.name} on the server — check the namespace and class name, ` +
          'and that the class implements IPlugin',
      );
    }
    return `/plugintypes(${id})`;
  }

  private step(unit: Unit, name: string | undefined): Step {
    const step = unit.steps.find((s) => s.name.toLowerCase() === name?.toLowerCase());
    if (!step) throw keyError(name ?? null);
    return step;
  }

  private customApi(unit: Unit, name: string | undefined): CustomApi {
    const api = unit.custom_apis.get(name?.toLowerCase() ?? '');
    if (!api) throw keyError(name ?? null);
    return api;
  }

  /** Lookups of a message, and of its filter on a table. */
  private async messageBinds({ message, table }: Step): Promise<{ message: Body; filter: Body }> {
    const [found] = await this.api.getAll(`sdkmessages?$select=sdkmessageid&$filter=name eq ${odataText(message)}`);
    if (found === undefined) throw new OperationError(`SDK message '${message}' not found`);
    const id = str(item(found, 'sdkmessageid'));
    const bind = { 'sdkmessageid@odata.bind': `/sdkmessages(${id})` };
    if (!table) return { message: bind, filter: {} };
    const [filter] = await this.api.getAll(
      `sdkmessagefilters?$select=sdkmessagefilterid&$filter=_sdkmessageid_value eq ${id} and primaryobjecttypecode eq ${odataText(table)}`,
    );
    if (filter === undefined) throw new OperationError(`message '${message}' is not available on table '${table}'`);
    return { message: bind, filter: { 'sdkmessagefilterid@odata.bind': `/sdkmessagefilters(${str(item(filter, 'sdkmessagefilterid'))})` } };
  }

  // -- package, assembly and types ------------------------------------------- //
  private async register(unit: Unit): Promise<void> {
    const content = contentOf(unit);
    const id = unit.kind === 'package'
      ? await this.post('pluginpackages', { name: unit.name, uniquename: unit.name, version: unit.artifact.version, content }, unit.solution)
      : await this.post('pluginassemblies', { name: unit.name, content, isolationmode: 2, sourcetype: 0 }, unit.solution);
    this.server(unit).id = id;
    this.recordId(unit, id);
    await this.refreshTypes(unit, id);
  }

  private recordId(unit: Unit, id: string): void {
    writeId(unit.file, unit.kind, id);
    unit.id = id;
  }

  private async createType(unit: Unit, name: string): Promise<void> {
    const server = this.server(unit);
    const [assembly] = server.assemblies;
    if (!assembly) throw new OperationError(`assembly ${unit.name} not found on the server`);
    server.types.set(name, await this.post('plugintypes', {
      typename: name, name, friendlyname: name, 'pluginassemblyid@odata.bind': `/pluginassemblies(${assembly.id})`,
    }));
  }

  // -- Custom APIs ------------------------------------------------------------ //
  /** The parameters are created with the API, in one request. */
  private async createApi(unit: Unit, api: CustomApi): Promise<void> {
    const id = await this.post('customapis', {
      uniquename: api.uniquename, name: api.name ?? api.uniquename, displayname: api.display_name,
      description: api.description ?? api.display_name, bindingtype: codeOf(BINDINGS, api.binding), isfunction: api.is_function,
      isprivate: api.is_private, workflowsdkstepenabled: api.workflow_enabled,
      allowedcustomprocessingsteptype: codeOf(ALLOWED_STEPS, api.allowed_steps),
      CustomAPIRequestParameters: [...api.request.values()].map((p) => paramBody(api, p)),
      CustomAPIResponseProperties: [...api.response.values()].map((p) => paramBody(api, p)),
      ...(api.bound_table ? { boundentitylogicalname: api.bound_table } : {}),
      ...(truthy(api.execute_privilege) ? { executeprivilegename: api.execute_privilege } : {}),
      ...(truthy(api.plugin) ? { 'PluginTypeId@odata.bind': this.typeBind(unit, api.plugin ?? null) } : {}),
    }, unit.solution);
    for (const section of PARAM_SECTIONS) {
      const { entitySet, idField } = PARAM_TABLES[section];
      const rows = await this.api.getAll(`${entitySet}?$select=${idField}&$filter=_customapiid_value eq ${id}`);
      await this.ensureMembers(unit, section, rows.map((r) => str(item(r, idField))));
    }
  }

  private async updateApi(unit: Unit, id: string, changes: Changes): Promise<void> {
    const body: Body = {};
    for (const [field, [, value]] of Object.entries(changes)) {
      if (field === 'plugin') body['PluginTypeId@odata.bind'] = this.typeBind(unit, value);
      else body[columnOf(API_COLUMNS, field)] = value;
    }
    await this.patch(`customapis(${id})`, body);
  }

  private async createParam(unit: Unit, section: Section, a: Action): Promise<void> {
    const api = this.customApi(unit, a.api);
    const param = api[section].get(a.param?.toLowerCase() ?? '');
    const existing = this.server(unit).custom_apis.get(api.uniquename.toLowerCase());
    if (!param || !existing) throw keyError(a.name);
    const body = { ...paramBody(api, param), 'CustomAPIId@odata.bind': `/customapis(${existing.id})` };
    await this.post(PARAM_TABLES[section].entitySet, body, unit.solution);
  }

  // -- steps and images -------------------------------------------------------- //
  private async createStep(unit: Unit, step: Step): Promise<void> {
    const { message, filter } = await this.messageBinds(step);
    const body: Body = {
      name: step.name, stage: codeOf(STAGES, step.stage), mode: codeOf(MODES, step.mode), rank: step.rank, supporteddeployment: 0,
      ...message, 'eventhandler_plugintype@odata.bind': this.typeBind(unit, step.plugin), ...filter,
    };
    if (step.filtering_attributes.length) body.filteringattributes = step.filtering_attributes.join(',');
    for (const field of OPTIONAL_STEP_FIELDS) if (step[field] !== undefined) body[STEP_COLUMNS[field]] = step[field];
    const id = await this.post('sdkmessageprocessingsteps', body, unit.solution);
    this.stepIds.set(stepKey(unit, step.name), id);
    if (!truthy(step.enabled)) await this.patch(`sdkmessageprocessingsteps(${id})`, DISABLED);
  }

  private async updateStep(unit: Unit, step: Step, id: string, changes: Changes): Promise<void> {
    const body: Body = {};
    if (changes.message || changes.table) {
      const binds = await this.messageBinds(step);
      if (!step.table) {
        throw new OperationError('removing the table of an existing step is not supported — rename the step so the plan recreates it');
      }
      Object.assign(body, binds.message, binds.filter);
    }
    for (const field of Object.keys(changes)) {
      switch (field) {
        case 'plugin': body['eventhandler_plugintype@odata.bind'] = this.typeBind(unit, step.plugin); break;
        case 'stage': body.stage = codeOf(STAGES, step.stage); break;
        case 'mode': body.mode = codeOf(MODES, step.mode); break;
        case 'rank': body.rank = step.rank; break;
        case 'filtering_attributes': body.filteringattributes = step.filtering_attributes.join(','); break;
        default: for (const f of OPTIONAL_STEP_FIELDS) if (f === field) body[STEP_COLUMNS[f]] = step[f];
      }
    }
    if (Object.keys(body).length) await this.patch(`sdkmessageprocessingsteps(${id})`, body);
    if (changes.enabled) await this.patch(`sdkmessageprocessingsteps(${id})`, truthy(step.enabled) ? ENABLED : DISABLED);
  }

  private async createImage(unit: Unit, a: Action): Promise<void> {
    const step = this.step(unit, a.step);
    const image = step.images.get(a.image?.toLowerCase() ?? '');
    const stepId = this.stepIds.get(stepKey(unit, step.name)) ?? this.server(unit).steps.get(step.name.toLowerCase())?.id;
    if (!image || !stepId) throw keyError(a.name);
    await this.post('sdkmessageprocessingstepimages', {
      name: image.name, entityalias: image.alias, imagetype: codeOf(IMAGE_TYPES, image.type),
      attributes: image.attributes.join(',') || null, messagepropertyname: image.message_property,
      'sdkmessageprocessingstepid@odata.bind': `/sdkmessageprocessingsteps(${stepId})`,
    });
  }

  private async updateImage(id: string, changes: Changes): Promise<void> {
    const body: Body = {};
    for (const [field, [, value]] of Object.entries(changes)) {
      if (field === 'type') body.imagetype = codeOf(IMAGE_TYPES, value);
      else if (field === 'attributes') body.attributes = (value as string[]).join(',') || null;
      else body[columnOf(IMAGE_COLUMNS, field)] = value;
    }
    await this.patch(`sdkmessageprocessingstepimages(${id})`, body);
  }

  // -- actions ------------------------------------------------------------------ //
  async run(a: Action): Promise<void> {
    const unit = this.unit(a);
    const { op, kind, id = '', changes = {} } = a;
    if (a.component !== undefined) return this.addComponent(unit, id, a.component);
    switch (kind) {
      case 'package':
      case 'assembly':
        if (op === 'create') return this.register(unit);
        if (op === 'push') {
          this.push(this.api.url, id, unit.artifact.path, unit.kind);
          return this.refreshTypes(unit, this.server(unit).id ?? id);
        }
        this.recordId(unit, id);
        return;
      case 'plugintype':
        return this.createType(unit, a.name);
      case 'customapi':
        return op === 'create' ? this.createApi(unit, this.customApi(unit, a.name)) : this.updateApi(unit, id, changes);
      case 'request':
      case 'response':
        if (op === 'create') return this.createParam(unit, kind, a);
        return this.patch(
          `${PARAM_TABLES[kind].entitySet}(${id})`,
          Object.fromEntries(Object.entries(changes).map(([field, [, value]]) => [columnOf(API_COLUMNS, field), value])),
        );
      case 'step':
        if (op === 'delete') return this.remove(`sdkmessageprocessingsteps(${id})`);
        if (op === 'create') return this.createStep(unit, this.step(unit, a.name));
        return this.updateStep(unit, this.step(unit, a.name), id, changes);
      case 'image':
        if (op === 'delete') return this.remove(`sdkmessageprocessingstepimages(${id})`);
        return op === 'create' ? this.createImage(unit, a) : this.updateImage(id, changes);
    }
  }

  private async remove(record: string): Promise<void> {
    await this.api.request('DELETE', record);
  }
}

const stepKey = (unit: Unit, step: string): string => `${unit.name}\n${step}`.toLowerCase();
