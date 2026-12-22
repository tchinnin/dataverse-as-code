/** The plug-in tables of the fake Dataverse: packages, assemblies, types, steps, images, Custom APIs. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { zip } from '../zip.ts';
import type { Row, State } from './server.ts';

const COMPONENT_TYPES: Record<string, number> = {
  pluginassembly: 91, sdkmessageprocessingstep: 92, customapi: 10050, customapirequestparameter: 10051,
  customapiresponseproperty: 10052, pluginpackage: 10090,
};
const MAIN_OPERATION = 30;

/** Entity set → table. */
const TABLES: Record<string, string> = {
  pluginpackages: 'pluginpackage', pluginassemblies: 'pluginassembly', plugintypes: 'plugintype',
  sdkmessageprocessingsteps: 'sdkmessageprocessingstep', sdkmessageprocessingstepimages: 'sdkmessageprocessingstepimage',
  customapis: 'customapi', customapirequestparameters: 'customapirequestparameter',
  customapiresponseproperties: 'customapiresponseproperty', sdkmessages: 'sdkmessage', sdkmessagefilters: 'sdkmessagefilter',
};

const MESSAGES = ['Create', 'Update', 'Delete', 'Associate'];
/** The messages and their tables, which exist before any plug-in. */
export const initialRows = (): Record<string, Row[]> => ({
  ...Object.fromEntries(Object.keys(TABLES).map((set) => [set, []])),
  sdkmessages: MESSAGES.map((name) => ({ sdkmessageid: `message-${name}`, name })),
  sdkmessagefilters: MESSAGES.filter((name) => name !== 'Associate').flatMap((name) =>
    ['prfx_crm_order', 'account'].map((table) => ({
      sdkmessagefilterid: `filter-${name}-${table}`, _sdkmessageid_value: `message-${name}`, primaryobjecttypecode: table,
    }))),
});

/** The name of the classes in a fake build output: `CLASSES[A.B;A.C]`. */
const classesOf = (content: string): string[] =>
  /CLASSES\[(.*?)\]/.exec(Buffer.from(content, 'base64').toString('latin1'))?.[1]?.split(';').filter(Boolean) ?? [];

/** A file as the build of a project would leave it: a package (a zip without compression) or an assembly. */
export function writeBuild(file: string, classes: readonly string[], version?: string): void {
  const text = `CLASSES[${classes.join(';')}]`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (version === undefined) {
    fs.writeFileSync(file, `MZ ${text}`);
    return;
  }
  const id = path.basename(file).replace(/(?:\.\d+)+\.nupkg$/, '');
  fs.writeFileSync(file, zip({
    [`${id}.nuspec`]: `<package><metadata><id>${id}</id><version>${version}</version></metadata></package>`, 'lib/net462/a.dll': text,
  }));
}

/** `a eq 'x' and (b eq 1 or b eq 2)`: the only filters of the tool. */
function matches(row: Row, filter: string): boolean {
  return filter.split(' and ').every((group) =>
    group.replace(/^\(|\)$/g, '').split(' or ').some((test) => {
      const [, field = '', value = ''] = /^(\w+) eq '?(.*?)'?$/.exec(test) ?? [];
      return String(row[field]).toLowerCase() === value.toLowerCase();
    }));
}

export class Registrations {
  private readonly state: State;
  private readonly newId: () => string;

  constructor(state: State, newId: () => string) {
    this.state = state;
    this.newId = newId;
  }

  rows(set: string): Row[] {
    const rows = this.state.rows[set];
    if (!rows) throw new Error(`no table ${set}`);
    return rows;
  }

  /** The rows a request asks for, null when it isn't about these tables. */
  read(resource: string, query: string): { many: Row[] } | { one: Row | undefined } | { file: Buffer | null } | null {
    if (resource === 'solutioncomponentdefinitions') {
      return { many: Object.entries(COMPONENT_TYPES).filter(([name]) => query.includes(`'${name}'`)).map(([name, type]) => ({
        primaryentityname: name, solutioncomponenttype: type,
      })) };
    }
    const [, set = '', id, file] = /^(\w+)(?:\((.*?)\)(\/package\/\$value)?)?$/.exec(resource) ?? [];
    if (!(set in TABLES)) return null;
    const shown = ({ stored, ...row }: Row): Row => ({
      ...row,
      ...(set === 'sdkmessageprocessingsteps' ? {
        sdkmessageid: this.rows('sdkmessages').find((m) => m.sdkmessageid === row._sdkmessageid_value),
        sdkmessagefilterid: this.rows('sdkmessagefilters').find((f) => f.sdkmessagefilterid === row._sdkmessagefilterid_value) ?? null,
      } : {}),
      // The content of a package is in file storage.
      ...('content' in row && set === 'pluginpackages' && !stored ? { content: null } : {}),
    });
    if (id !== undefined) {
      const row = this.rows(set).find((r) => r[`${TABLES[set]}id`] === id);
      if (file) return { file: row?.content ? Buffer.from(row.content, 'base64') : null };
      return { one: row && shown(row) };
    }
    const filter = /\$filter=([^&]*)/.exec(query)?.[1];
    return { many: this.rows(set).filter((row) => !filter || matches(row, filter)).map(shown) };
  }

  /** Lookups are written as `<lookup>@odata.bind` and read as `_<lookup>_value`. */
  private static columns(body: Row): Row {
    return Object.fromEntries(Object.entries(body).map(([name, value]) => {
      const [, lookup] = /^([^_@]+).*@odata\.bind$/.exec(name) ?? [];
      return lookup ? [`_${lookup.toLowerCase()}_value`, /\((.*)\)/.exec(value)?.[1]] : [name, value];
    }));
  }

  /** The id of the new row, null when it isn't about these tables. */
  create(set: string, body: Row, inSolution: boolean): string | null {
    const table = TABLES[set];
    if (!table) return null;
    const { CustomAPIRequestParameters: request = [], CustomAPIResponseProperties: response = [], ...columns } = body;
    const row: Row = { ...Registrations.columns(columns), [`${table}id`]: this.newId() };
    const id: string = row[`${table}id`];
    if (table === 'sdkmessageprocessingstep') Object.assign(row, { statecode: 0, asyncautodelete: row.asyncautodelete ?? false });
    this.rows(set).push(row);
    const component = COMPONENT_TYPES[table];
    if (inSolution && component) this.state.components.push({ objectid: id, componenttype: component });
    if (table === 'pluginpackage' || table === 'pluginassembly') this.register(set, row);
    for (const param of request) this.create('customapirequestparameters', { ...param, _customapiid_value: id }, false);
    for (const param of response) this.create('customapiresponseproperties', { ...param, _customapiid_value: id }, false);
    if (table === 'customapi') this.implement(row);
    return id;
  }

  /** The assembly of a package, and the types of an assembly, come from the content. */
  private register(set: string, row: Row): void {
    const inPackage = set === 'pluginpackages';
    const assemblies = this.rows('pluginassemblies');
    let assembly = inPackage ? assemblies.find((a) => a._packageid_value === row.pluginpackageid) : row;
    if (!assembly) {
      assembly = { pluginassemblyid: this.newId(), name: row.name.replace(/^prfx_/, ''), _packageid_value: row.pluginpackageid };
      assemblies.push(assembly);
    }
    if (!inPackage) row.version = '1.0.0.0';
    const [id, types, wanted] = [assembly.pluginassemblyid, this.rows('plugintypes'), classesOf(row.content)];
    this.state.rows.plugintypes = types.filter((t) => t._pluginassemblyid_value !== id || wanted.includes(t.typename));
    // The types of an assembly that is not in a package are registered by the tool.
    if (!inPackage) return;
    for (const typename of wanted) {
      if (types.some((t) => t._pluginassemblyid_value === id && t.typename === typename)) continue;
      this.rows('plugintypes').push({ plugintypeid: this.newId(), typename, _pluginassemblyid_value: id });
    }
  }

  /** Dataverse registers the plug-in of a Custom API as a step on the main operation. */
  private implement(api: Row): void {
    if (!api._plugintypeid_value) return;
    this.rows('sdkmessageprocessingsteps').push({
      sdkmessageprocessingstepid: this.newId(), name: `${api.uniquename} implementation`, stage: MAIN_OPERATION, mode: 0,
      statecode: 0, _eventhandler_value: api._plugintypeid_value,
    });
  }

  /** False when it isn't about these tables. */
  change(target: string, body: Row | null): boolean {
    const [, set = '', id] = /^(\w+)\((.*)\)$/.exec(target) ?? [];
    const table = TABLES[set];
    if (!table) return false;
    const row = this.rows(set).find((r) => r[`${table}id`] === id);
    if (!row) return false;
    if (body) Object.assign(row, Registrations.columns(body));
    else {
      this.state.rows[set] = this.rows(set).filter((r) => r !== row);
      this.state.components = this.state.components.filter((c) => c.objectid !== id);
    }
    return true;
  }

  /** What `pac plugin push` does. */
  push({ id, content, version }: Row): void {
    for (const set of ['pluginpackages', 'pluginassemblies']) {
      const row = this.rows(set).find((r) => r[`${TABLES[set]}id`] === id);
      if (!row) continue;
      Object.assign(row, { content, ...(version ? { version } : {}) });
      this.register(set, row);
    }
  }

  isInPackage = (id: string): boolean => this.rows('pluginassemblies').some((a) => a.pluginassemblyid === id && a._packageid_value);
}
