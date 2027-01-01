/** A small stateful Dataverse: the part of the Web API that dvac uses, over HTTPS. */
import { execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as https from 'node:https';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { Registrations, initialRows } from './registrations.ts';
import { DataRows, Rejected } from './rows.ts';
import type { DataState } from './rows.ts';

 
export type Row = Record<string, any>;

export interface Logged {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** An answer given instead of the real one, `times` times. */
export interface Fault {
  method?: string;
  path: string;
  times?: number;
  status?: number;
  headers?: Record<string, string>;
  /** An error code (JSON error body), or the raw body. */
  code?: string;
  body?: string;
  /** Answers 204 without doing the change. */
  ignore?: boolean;
  /** Closes the connection without an answer. */
  drop?: boolean;
}

export interface State {
  nextId: number;
  managed: boolean;
  hasSolution: boolean;
  languages: number[];
  components: { objectid: string; componenttype: number; rootcomponentbehavior?: number }[];
  choices: Row[];
  tables: Row[];
  /** Rows of the root business unit, with their `Privileges`. */
  roles: Row[];
  /** Rows of the plug-in tables, by entity set. */
  rows: Record<string, Row[]>;
  /** Many-to-many relationships. */
  relationships: Row[];
  /** What uses a component, by its id: forms, views… */
  users?: Record<string, { type: number; id: string; name?: string; internal?: boolean }[]>;
  /** Rows of a table, or that hold a value, by `<entity set>` or `<entity set>.<column>`. */
  counts?: Record<string, number>;
  /** The tables whose rows are managed, for the data domain. */
  data?: DataState;
}

const TYPE_NAMES: Row = {
  StringAttributeMetadata: 'StringType', MemoAttributeMetadata: 'MemoType', IntegerAttributeMetadata: 'IntegerType',
  DecimalAttributeMetadata: 'DecimalType', MoneyAttributeMetadata: 'MoneyType',
  BooleanAttributeMetadata: 'BooleanType', DateTimeAttributeMetadata: 'DateTimeType',
  PicklistAttributeMetadata: 'PicklistType', MultiSelectPicklistAttributeMetadata: 'MultiSelectPicklistType',
  LookupAttributeMetadata: 'LookupType', ComplexLookupAttributeMetadata: 'LookupType', StatusAttributeMetadata: 'StatusType', FileAttributeMetadata: 'FileType', ImageAttributeMetadata: 'ImageType',
};
const PAGE = 7;
/** Not a status: the connection is closed instead of answering. */
const DROPPED = 0;
const SOLUTION = 'mscrm.solutionuniquename';

const label = (Label: string): Row => ({ LocalizedLabels: [{ Label, LanguageCode: 1033 }] });

/** The status reasons Dataverse creates with a table. */
const statusColumn = (MetadataId: string): Row => ({
  LogicalName: 'statuscode', MetadataId, AttributeType: 'Status', AttributeTypeName: { Value: 'StatusType' }, IsCustomAttribute: false,
  SourceType: null, DisplayName: { LocalizedLabels: [] },
  OptionSet: { Options: [{ Value: 1, State: 0, Label: label('Active') }, { Value: 2, State: 1, Label: label('Inactive') }] },
});

/** A table of Dataverse. */
const standardTable = (SchemaName: string, OwnershipType: string): Row => ({
  SchemaName, LogicalName: SchemaName.toLowerCase(), EntitySetName: `${SchemaName.toLowerCase()}s`,
  PrimaryIdAttribute: `${SchemaName.toLowerCase()}id`, OwnershipType, MetadataId: guidOf(SchemaName), IsManaged: true,
  Attributes: [statusColumn(guidOf(`${SchemaName}.statuscode`))], Keys: [], Relationships: [],
});

const emptyState = (): State => ({
  nextId: 1, managed: false, hasSolution: true, languages: [1033], components: [], choices: [], tables: [standardTable('Account', 'UserOwned')], relationships: [], roles: [], rows: initialRows(),
});

const BUSINESS_UNIT = 'bbbbbbbb-0000-0000-0000-000000000001';
const guidOf = (name: string): string =>
  crypto.createHash('sha256').update(name.toLowerCase()).digest('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, '$1-$2-$3-$4-$5');

/** The privileges of a table: an organization-owned one is not assigned nor shared, and has one level. */
function tablePrivileges({ SchemaName, OwnershipType }: Row): Row[] {
  const owned = OwnershipType !== 'OrganizationOwned';
  return ['Create', 'Read', 'Write', 'Delete', 'Append', 'AppendTo', ...(owned ? ['Assign', 'Share'] : [])].map((type) => ({
    PrivilegeType: type, PrivilegeId: guidOf(`prv${type}${SchemaName}`).toUpperCase(), Name: `prv${type}${SchemaName}`,
    CanBeBasic: owned, CanBeLocal: owned, CanBeDeep: owned, CanBeGlobal: true,
  }));
}

/** The privileges that belong to no table. */
const OTHER_PRIVILEGES: Row[] = [
  ...['prvExportToExcel', 'prvBulkDelete', 'prvPublishCustomization', 'prvReadSharePointData'].map((Name) => ({ Name, CanBeGlobal: true })),
  { Name: 'prvActOnBehalf', CanBeBasic: true, CanBeLocal: true, CanBeDeep: true, CanBeGlobal: true },
].map((p) => ({ CanBeBasic: false, CanBeLocal: false, CanBeDeep: false, ...p, PrivilegeId: guidOf(p.Name) }));

/** A default privilege, which Dataverse adds to a role each time it is given some. */
const KEPT = 'prvReadSharePointData';

/** The same environment with another table of Dataverse that the roles use. */
export function withStandardTables(state: State): State {
  const copy = structuredClone(state);
  copy.tables.push(standardTable('Currency', 'OrganizationOwned'));
  return copy;
}

const isLabel = (v: any): boolean => Array.isArray(v?.LocalizedLabels);

/** Labels are merged by language, everything else is replaced. */
function update(target: Row, body: Row): void {
  for (const [field, value] of Object.entries(body)) {
    if (isLabel(value) && isLabel(target[field])) {
      const labels = new Map([...target[field].LocalizedLabels, ...value.LocalizedLabels].map((l: Row) => [l.LanguageCode, l]));
      target[field] = { ...value, LocalizedLabels: [...labels.values()] };
    } else target[field] = value;
  }
}

export class FakeDataverse {
  state = emptyState();
  faults: Fault[] = [];
  log: Logged[] = [];
  url = '';
  private readonly server: https.Server;
  readonly certificate: string;

  constructor(folder: string) {
    const [key, cert, config] = ['key.pem', 'cert.pem', 'openssl.cnf'].map((f) => path.join(folder, f)) as [string, string, string];
    fs.writeFileSync(config, '[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=localhost\n[v3]\n' +
      'subjectAltName=DNS:localhost\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,digitalSignature,keyCertSign\n' +
      'subjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid:always\n');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-keyout', key, '-out', cert, '-config', config], { stdio: 'pipe' });
    this.certificate = cert;
    this.server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        this.log.push({ method: request.method ?? '', url: request.url ?? '', headers: request.headers, body });
        const answer = this.answer(request.method ?? '', decodeURIComponent((request.url ?? '').replace('/api/data/v9.2/', '')), body, SOLUTION in request.headers);
        if (answer.status === DROPPED) {
          request.socket.destroy();
          return;
        }
        response.writeHead(answer.status, { 'Content-Type': 'application/json; odata.metadata=minimal', ...answer.headers });
        response.end(answer.body);
      });
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, 'localhost', resolve));
    this.url = `https://localhost:${(this.server.address() as AddressInfo).port}`;
  }

  stop(): void {
    this.server.close();
    this.server.closeAllConnections();
  }

  reset(state: State | null): void {
    this.state = state ? structuredClone(state) : emptyState();
    this.faults = [];
    this.log = [];
  }

  // -- state ----------------------------------------------------------------
  private id(): string {
    return `00000000-0000-0000-0000-${String(this.state.nextId++).padStart(12, '0')}`;
  }

  table(name: string): Row {
    const table = this.state.tables.find((t) => t.LogicalName === name.toLowerCase());
    if (!table) throw new Missing(`table ${name}`);
    return table;
  }

  column(table: string, name: string): Row {
    const column = this.table(table).Attributes.find((a: Row) => a.LogicalName === name.toLowerCase());
    if (!column) throw new Missing(`column ${name}`);
    return column;
  }

  choice(name: string): Row {
    const choice = this.state.choices.find((c) => c.Name === name || c.MetadataId === name);
    if (!choice) throw new Missing(`choice ${name}`);
    return choice;
  }

  get registrations(): Registrations {
    return new Registrations(this.state, () => this.id());
  }

  get dataRows(): DataRows {
    return new DataRows(this.state, () => this.id());
  }

  role(id: string): Row {
    const role = this.state.roles.find((r) => r.roleid === id || r.name === id);
    if (!role) throw new Missing(`role ${id}`);
    return role;
  }

  private allPrivileges(): Row[] {
    return [...this.state.tables.flatMap(tablePrivileges), ...OTHER_PRIVILEGES];
  }

  /** As the role holds it. */
  private held({ PrivilegeId, Depth }: Row): Row {
    const known = this.allPrivileges().find((p) => p.PrivilegeId.toLowerCase() === PrivilegeId.toLowerCase());
    if (!known) throw new Missing(`privilege ${PrivilegeId}`);
    return { PrivilegeId, PrivilegeName: known.Name, Depth, BusinessUnitId: BUSINESS_UNIT };
  }

  /** Options of a global Choice, or of the column of a local one. */
  options(body: Row): Row[] {
    if (body.OptionSetName) return this.choice(body.OptionSetName).Options;
    return this.column(body.EntityLogicalName, body.AttributeLogicalName).OptionSet.Options;
  }

  /** Whether the solution holds a table with everything in it. */
  private whole(table: Row): boolean {
    return this.state.components.some((c) => c.objectid === table.MetadataId && c.rootcomponentbehavior === 0);
  }

  /** A many-to-many relationship, with the hidden table of its links. */
  relate(row: Row): void {
    const { state } = this;
    for (const name of [row.Entity1LogicalName, row.Entity2LogicalName]) this.table(name);
    const name: string = row.IntersectEntityName;
    if (state.tables.some((t) => t.LogicalName === name)) throw new Refused('0x80044363', `${name} already exists`);
    state.relationships.push({ IsCustomRelationship: true, IsManaged: false, IsValidForAdvancedFind: true, ...row });
    state.tables.push({
      LogicalName: name, SchemaName: name, EntitySetName: `${name}set`, PrimaryIdAttribute: `${name}id`, IsIntersect: true, MetadataId: `of-${row.MetadataId}`,
      Attributes: [], Keys: [], Relationships: [],
    });
  }

  /** What prevents the delete of a component, as Dataverse computes it. */
  private usersOf(id: string): Row[] {
    const { tables, users } = this.state;
    const row = (objectid: string, type: number, parent: string | null = null, internal = false): Row => ({
      dependentcomponentobjectid: objectid, dependentcomponenttype: type, dependentcomponentparentid: parent, dependencytype: internal ? 1 : 2,
    });
    return [
      ...(users?.[id] ?? []).map((u) => row(u.id, u.type, null, u.internal)),
      ...tables.flatMap((t) => {
        const column = t.Attributes.find((a: Row) => a.MetadataId === id);
        const formulas = column ? t.Attributes.filter((a: Row) => a !== column && String(a.FormulaDefinition ?? '').includes(column.LogicalName)) : [];
        const keys = column ? t.Keys.filter((k: Row) => k.KeyAttributes.includes(column.LogicalName)) : [];
        const lookups = t.Relationships.filter((r: Row) => tables.find((x) => x.MetadataId === id)?.LogicalName === r.ReferencedEntity);
        const choice = this.state.choices.find((c) => c.MetadataId === id);
        const bound = choice ? t.Attributes.filter((a: Row) => a.GlobalOptionSet?.Name === choice.Name) : [];
        return [
          ...[...formulas, ...bound].map((a: Row) => row(a.MetadataId, 2, t.MetadataId)), ...keys.map((k: Row) => row(k.MetadataId, 14, t.MetadataId)),
          // Dataverse gives no parent to a relationship.
          ...(t.MetadataId === id ? [] : lookups.map((r: Row) => row(r.MetadataId, 10))),
        ];
      }),
    ];
  }

  /** Deletes a component, unless something uses it. */
  private remove(target: string): void {
    const { state } = this;
    const id = /\(([^()]*)\)$/.exec(target)?.[1] ?? '';
    const own = state.tables.find((t) => t.MetadataId === id);
    const user = this.usersOf(id).find((u) => u.dependencytype !== 1 && u.dependentcomponentparentid !== own?.MetadataId);
    if (user) throw new Refused('0x8004f01f', `The component ${id} cannot be deleted because it is referenced by ${user.dependentcomponentobjectid}`);
    const drop = (list: Row[]): boolean => {
      const at = list.findIndex((r) => r.MetadataId === id);
      if (at >= 0) list.splice(at, 1);
      return at >= 0;
    };
    const link = state.relationships.find((r) => r.MetadataId === id);
    if (link) {
      drop(state.relationships);
      state.tables = state.tables.filter((t) => t.LogicalName !== link.IntersectEntityName);
      return;
    }
    if (own) {
      // A table takes its many-to-many relationships with it.
      const gone = state.relationships.filter((r) => [r.Entity1LogicalName, r.Entity2LogicalName].includes(own.LogicalName));
      state.relationships = state.relationships.filter((r) => !gone.includes(r));
      state.tables = state.tables.filter((t) => !gone.some((r) => r.IntersectEntityName === t.LogicalName));
    }
    const relation = state.tables.flatMap((t) => t.Relationships.map((r: Row) => ({ t, r }))).find(({ r }) => r.MetadataId === id);
    if (relation) {
      const { t, r } = relation;
      drop(t.Relationships);
      const column = t.Attributes.find((a: Row) => a.LogicalName === r.ReferencingAttribute);
      column.Targets = column.Targets.filter((name: string) => name.toLowerCase() !== r.ReferencedEntity);
      if (!column.Targets.length) t.Attributes.splice(t.Attributes.indexOf(column), 1);
      return;
    }
    if (![state.tables, state.choices, ...state.tables.flatMap((t) => [t.Attributes, t.Keys])].some(drop)) throw new Missing(target);
    for (const t of state.tables) {
      t.Attributes = t.Attributes.filter((a: Row) => !a.HelperOf || t.Attributes.some((c: Row) => c.LogicalName === a.HelperOf));
      t.Relationships = t.Relationships.filter((r: Row) => t.Attributes.some((a: Row) => a.LogicalName === r.ReferencingAttribute));
    }
  }

  addColumn(table: Row, body: Row): Row {
    const type = String(body['@odata.type'] ?? '').split('.').at(-1) ?? '';
    const row: Row = {
      SourceType: 0, IsAuditEnabled: { Value: true, CanBeChanged: true, ManagedPropertyLogicalName: 'canmodifyauditsettings' },
      IsValidForAdvancedFind: { Value: true, CanBeChanged: true }, Description: { LocalizedLabels: [] }, AttributeOf: null,
      AutoNumberFormat: null, ...body, MetadataId: this.id(), LogicalName: String(body.SchemaName).toLowerCase(),
      AttributeType: type.replace('AttributeMetadata', ''), AttributeTypeName: { Value: TYPE_NAMES[type] }, IsCustomAttribute: true,
    };
    if (row.IsPrimaryImage) row.IsPrimaryImage = false; // ignored on create
    if (row.AttributeType === 'Image') row.AttributeOf = `${row.LogicalName}id`;
    const bound = /\((.*)\)/.exec(row['GlobalOptionSet@odata.bind'] ?? '')?.[1];
    if (bound) row.GlobalOptionSet = { Name: this.choice(bound).Name, IsGlobal: true };
    // A local Choice has a name too, and is returned the same way.
    else if (/Picklist/.test(type)) row.GlobalOptionSet = { Name: `${table.LogicalName}_${row.LogicalName}`, IsGlobal: false };
    delete row['GlobalOptionSet@odata.bind'];
    table.Attributes.push(row);
    const helper = { Money: ['_base', 'Money'], Image: ['id', 'Uniqueidentifier'] }[row.AttributeType as string];
    if (helper) {
      const [suffix = '', kind = ''] = helper;
      table.Attributes.push({
        LogicalName: `${row.LogicalName}${suffix}`, MetadataId: this.id(), AttributeType: kind, AttributeTypeName: { Value: `${kind}Type` },
        IsCustomAttribute: true, AttributeOf: null, HelperOf: row.LogicalName, SourceType: 0, DisplayName: { LocalizedLabels: [] },
      });
    }
    return row;
  }

  // -- requests -------------------------------------------------------------
  private answer(method: string, target: string, body: string, inSolution: boolean): { status: number; headers?: Row; body: string | Buffer } {
    const fault = this.faults.find((f) => (f.method ?? method) === method && target.includes(f.path) && (f.times ?? 1) > 0);
    if (fault) {
      fault.times = (fault.times ?? 1) - 1;
      if (fault.ignore) return { status: 204, body: '' };
      if (fault.drop) return { status: DROPPED, body: '' };
      const error = JSON.stringify({ error: { code: fault.code, message: `fault on ${fault.path}` } });
      return { status: fault.status ?? 400, headers: fault.headers ?? {}, body: fault.body ?? error };
    }
    try {
      if (method === 'GET') {
        const found = this.read(target);
        return { status: 200, body: Buffer.isBuffer(found) ? found : JSON.stringify(found) };
      }
      const row = this.state.data && this.dataRows.write(method, target, body ? JSON.parse(body) : null);
      if (row?.body) return { status: 200, body: JSON.stringify(row.body) };
      const id = row ? row.id : method === 'POST' ? this.create(target, JSON.parse(body), inSolution) : this.change(target, body ? JSON.parse(body) : null);
      return { status: 204, headers: id ? { 'OData-EntityId': `${this.url}/api/data/v9.2/${target}(${id})` } : {}, body: '' };
    } catch (error) {
      if (error instanceof Refused || error instanceof Rejected) return { status: 400, body: JSON.stringify({ error: { code: error.code, message: error.message } }) };
      if (!(error instanceof Missing)) throw error;
      return { status: 404, body: JSON.stringify({ error: { code: '0x80060888', message: `Could not find ${error.message}` } }) };
    }
  }

  private read(target: string): unknown {
    const { state } = this;
    const [resource = '', query = ''] = target.split('?');
    const one = (row: Row): Row => ({ '@odata.context': `${this.url}/api/data/v9.2/$metadata#${resource}`, ...row });
    const many = (rows: Row[]): Row => {
      const skip = Number(/\$skiptoken=(\d+)/.exec(query)?.[1] ?? 0);
      const more = skip + PAGE < rows.length;
      const kept = query.replace(/&?\$skiptoken=\d+/, '');
      const next = `${this.url}/api/data/v9.2/${encodeURI(`${resource}?${kept}`)}&$skiptoken=${skip + PAGE}`;
      return one({ value: rows.slice(skip, skip + PAGE), ...(more ? { '@odata.nextLink': next } : {}) });
    };
    const registered = (state.data && this.dataRows.read(resource, query)) ?? this.registrations.read(resource, query);
    if (registered) {
      if ('many' in registered) return many(registered.many);
      const found = 'one' in registered ? registered.one : registered.file;
      if (!found) throw new Missing(resource);
      return Buffer.isBuffer(found) ? found : one(found);
    }
    const asked = /^RetrieveDependenciesForDelete\(ObjectId=(.*),ComponentType=(\d+)\)$/.exec(resource);
    if (asked) return one({ value: this.usersOf(asked[1] ?? '') });
    const named = /^(systemforms|savedqueries|workflows)\((.*)\)$/.exec(resource);
    if (named) {
      const found = Object.values(state.users ?? {}).flat().find((u) => u.id === named[2]);
      if (!found?.name) throw new Missing(resource);
      return one({ name: found.name });
    }
    if (query.endsWith('&$count=true')) {
      const column = /\$filter=_?(\w+?)(?:_value)? ne null/.exec(query)?.[1];
      const count = state.counts?.[column ? `${resource}.${column}` : resource];
      if (count === undefined) throw new Refused('0x80060888', `cannot filter ${resource}`);
      return one({ '@odata.count': count, value: [] });
    }
    if (resource === 'WhoAmI') return one({ UserId: 'user-1', OrganizationId: 'org-1' });
    if (resource === 'RetrieveProvisionedLanguages()') return one({ RetrieveProvisionedLanguages: state.languages });
    if (resource === 'solutions') return many(state.hasSolution ? [{ solutionid: 'sol-1', ismanaged: state.managed, uniquename: 'prfx_crm_Core', publisherid: { customizationprefix: 'prfx' } }] : []);
    if (resource === 'solutioncomponents') {
      const types = [...query.matchAll(/componenttype eq (\d+)/g)].map((found) => Number(found[1]));
      return many(state.components.filter((c) => types.includes(c.componenttype)));
    }
    if (resource === 'businessunits') return many([{ businessunitid: BUSINESS_UNIT, name: 'contoso' }]);
    if (resource === 'roles') {
      const unit = /_businessunitid_value eq (\S+)/.exec(query)?.[1];
      return many(state.roles.filter((r) => r._businessunitid_value === unit).map(({ Privileges: _p, ...r }) => r));
    }
    if (resource === 'privileges') {
      const names = new Set([...query.matchAll(/name eq '(.*?)'/g)].map((found) => found[1]?.toLowerCase()));
      return many(this.allPrivileges().filter((p) => names.has(p.Name.toLowerCase())).map((p) => ({
        privilegeid: p.PrivilegeId, name: p.Name, canbebasic: p.CanBeBasic, canbelocal: p.CanBeLocal, canbedeep: p.CanBeDeep,
        canbeglobal: p.CanBeGlobal,
      })));
    }
    const privilege = /^privileges\((.*)\)$/.exec(resource)?.[1];
    if (privilege) return one({ name: this.held({ PrivilegeId: privilege }).PrivilegeName });
    const roleId = /^RetrieveRolePrivilegesRole\(RoleId=(.*)\)$/.exec(resource)?.[1];
    if (roleId) return one({ RolePrivileges: this.role(roleId).Privileges });
    const privilegesOf = (table: Row): Row => (/\$select=[^&]*\bPrivileges\b/.test(query) ? { Privileges: tablePrivileges(table) } : {});
    if (resource === 'GlobalOptionSetDefinitions') return many(state.choices);
    if (resource === 'EntityDefinitions') return many(state.tables.filter((t) => !query.includes('IsCustomEntity eq true') || !t.IsManaged).map(({ Attributes: _a, Keys: _k, Relationships: _r, ...t }) => ({ ...t, ...privilegesOf(t) })));
    let m = /^GlobalOptionSetDefinitions\((?:Name='(.*)'|(.*))\)$/.exec(resource);
    if (m) return one(this.choice(m[1] ?? m[2] ?? ''));
    if (resource.endsWith('.ManyToManyRelationshipMetadata') && !resource.includes('(')) return many(state.relationships);
    m = /^RelationshipDefinitions\(SchemaName='(.*)'\)/.exec(resource);
    if (m) {
      const found = [...state.relationships, ...state.tables.flatMap((t) => t.Relationships)].find((r: Row) => r.SchemaName === m?.[1]);
      if (!found) throw new Missing('relationship');
      return one(found);
    }
    m = /^EntityDefinitions\(LogicalName='(.*?)'\)(?:\/(\w+)(?:\(LogicalName='(.*?)'\))?(?:\/Microsoft\.Dynamics\.CRM\.(\w+))?)?$/.exec(resource);
    if (!m) throw new Missing(resource);
    const [, name = '', part, column, type] = m;
    const { Attributes, Keys, Relationships, ...table } = this.table(name);
    if (!part) return one({ ...table, ...privilegesOf(table) });
    if (part === 'Keys') return many(Keys);
    if (part === 'ManyToOneRelationships') {
      const of = /ReferencingAttribute eq '(.*?)'/.exec(query)?.[1];
      return many(Relationships.filter((r: Row) => !of || r.ReferencingAttribute === of));
    }
    if (column) {
      // Options are a navigation property: only returned when they are expanded.
      const { OptionSet: _o, GlobalOptionSet: _g, ...row } = this.column(name, column);
      return one(row);
    }
    return many(type ? Attributes.filter((a: Row) => a.AttributeTypeName.Value === TYPE_NAMES[type]) : Attributes);
  }

  private create(target: string, body: Row, inSolution: boolean): string | null {
    const { state } = this;
    const registered = this.registrations.create(target, body, inSolution);
    if (registered) return registered;
    if (target === 'FakePush') {
      this.registrations.push(body);
      return null;
    }
    const add = (type: number, row: Row): string => {
      state.components.push({ objectid: row.MetadataId, componenttype: type, ...(type === 1 ? { rootcomponentbehavior: 0 } : {}) });
      return row.MetadataId;
    };
    if (target === 'GlobalOptionSetDefinitions') {
      const row = { ...body, Name: body.Name.toLowerCase(), MetadataId: this.id() };
      state.choices.push(row);
      return add(9, row);
    }
    if (target === 'EntityDefinitions') {
      const { Attributes, ...rest } = body;
      const row: Row = {
        TableType: 'Standard', ...rest, LogicalName: body.SchemaName.toLowerCase(), EntitySetName: `${body.SchemaName.toLowerCase()}s`,
        PrimaryIdAttribute: `${body.SchemaName.toLowerCase()}id`, MetadataId: this.id(), Attributes: [], Keys: [],
        Relationships: [], PrimaryNameAttribute: Attributes[0].SchemaName.toLowerCase(),
      };
      row.Attributes.push({
        LogicalName: 'createdon', MetadataId: this.id(), AttributeType: 'DateTime', AttributeTypeName: { Value: 'DateTimeType' },
        IsCustomAttribute: false, SourceType: null, DisplayName: { LocalizedLabels: [] },
      });
      row.Attributes.push(statusColumn(this.id()));
      for (const a of Attributes) this.addColumn(row, a);
      state.tables.push(row);
      return add(1, row);
    }
    if (target === 'RelationshipDefinitions' && body.Entity1LogicalName) {
      const row = { ...body, MetadataId: this.id(), IsCustomRelationship: true, IsManaged: false };
      this.relate(row);
      return add(10, row);
    }
    if (target === 'RelationshipDefinitions') {
      const table = this.table(body.ReferencingEntity);
      const { Lookup, ...rest } = body;
      this.table(body.ReferencedEntity);
      const existing = table.Attributes.find((a: Row) => a.LogicalName === Lookup.SchemaName.toLowerCase());
      if (existing) existing.Targets.push(body.ReferencedEntity);
      else {
        const column = this.addColumn(table, { ...Lookup, Targets: [body.ReferencedEntity] });
        if (!this.whole(table)) add(2, column);
      }
      const row = { ...rest, MetadataId: this.id(), ReferencingAttribute: Lookup.SchemaName.toLowerCase() };
      table.Relationships.push(row);
      return row.MetadataId;
    }
    if (target === 'CreatePolymorphicLookupAttribute') {
      const typed = body.OneToManyRelationships.find((r: Row) => /\.OneToManyRelationshipMetadata$/.test(r['@odata.type'] ?? ''));
      if (typed) throw new Refused('0x80048d19', "The type 'Microsoft.Dynamics.CRM.OneToManyRelationshipMetadata' was found to be of kind 'Entity' instead of the expected kind 'Complex'.");
      const [first] = body.OneToManyRelationships;
      const table = this.table(first.ReferencingEntity);
      const column = this.addColumn(table, { ...body.Lookup, Targets: body.OneToManyRelationships.map((r: Row) => this.table(r.ReferencedEntity).LogicalName) });
      if (!this.whole(table)) add(2, column);
      for (const r of body.OneToManyRelationships) {
        table.Relationships.push({ ...r, MetadataId: this.id(), ReferencingAttribute: column.LogicalName });
      }
      return null;
    }
    if (target === 'AddSolutionComponent') {
      if (this.registrations.isInPackage(body.ComponentId)) throw new Refused('0x8004023b', 'the assembly is in a package');
      state.components.push({
        objectid: body.ComponentId, componenttype: body.ComponentType,
        ...(body.ComponentType === 1 ? { rootcomponentbehavior: body.DoNotIncludeSubcomponents ? 1 : 0 } : {}),
      });
      return null;
    }
    if (target === 'InsertOptionValue') {
      this.options(body).push({ Value: body.Value, Label: body.Label, Color: body.Color });
      return null;
    }
    if (target === 'InsertStatusValue') {
      this.options(body).push({ Value: body.Value, Label: body.Label, Color: body.Color, State: body.StateCode });
      return null;
    }
    if (target === 'UpdateOptionValue') {
      const changed = { Label: body.Label, ...(body.Color ? { Color: body.Color } : {}) };
      const boolean = body.OptionSetName ? null : this.column(body.EntityLogicalName, body.AttributeLogicalName).OptionSet;
      if (boolean?.TrueOption) update(body.Value ? boolean.TrueOption : boolean.FalseOption, changed);
      else {
        const option = this.options(body).find((o: Row) => o.Value === body.Value);
        if (!option) throw new Missing(`option ${body.Value}`);
        update(option, changed);
      }
      return null;
    }
    if (target === 'DeleteOptionValue') {
      const options = this.options(body);
      const at = options.findIndex((o) => o.Value === body.Value);
      if (at < 0) throw new Missing(`option ${body.Value}`);
      options.splice(at, 1);
      return null;
    }
    if (target === 'PublishXml') return null;
    if (target === 'roles') {
      const { 'businessunitid@odata.bind': unit, ...row } = body;
      const roleid = this.id();
      state.roles.push({
        description: null, isinherited: 1, ...row, roleid, _businessunitid_value: /\((.*)\)/.exec(unit)?.[1], ismanaged: false,
        iscustomizable: { Value: true, CanBeChanged: true },
        // A new role is not empty.
        Privileges: ['prvPublishCustomization', KEPT].map((name) => this.held({ PrivilegeId: guidOf(name), Depth: 'Global' })),
      });
      return roleid;
    }
    const action = /^roles\((.*?)\)\/Microsoft\.Dynamics\.CRM\.(\w+)$/.exec(target);
    if (action) {
      const role = this.role(action[1] ?? '');
      const same = (a: Row, b: Row): boolean => a.PrivilegeId.toLowerCase() === b.PrivilegeId.toLowerCase();
      if (action[2] === 'RemovePrivilegeRole' && !body.Privilege) {
        throw new Refused('0x80048d19', `The parameter '${Object.keys(body)[0]}' in the request payload is not a valid parameter for the operation 'RemovePrivilegeRole'.`);
      }
      const given: Row[] = action[2] === 'RemovePrivilegeRole' ? [{ PrivilegeId: body.Privilege.privilegeid }] : body.Privileges;
      const kept = action[2] === 'ReplacePrivilegesRole' ? [] : role.Privileges.filter((p: Row) => !given.some((g) => same(g, p)));
      const added = { PrivilegeId: guidOf(KEPT), Depth: 'Global' };
      if (action[2] !== 'RemovePrivilegeRole' && ![...kept, ...given].some((p) => same(p, added))) kept.push(this.held(added));
      role.Privileges = action[2] === 'RemovePrivilegeRole' ? kept : [...kept, ...given.map((g) => this.held(g))];
      return null;
    }
    const m = /^EntityDefinitions\(LogicalName='(.*?)'\)\/(Attributes|Keys)$/.exec(target);
    if (!m) throw new Missing(target);
    const table = this.table(m[1] ?? '');
    if (m[2] === 'Attributes') {
      const column = this.addColumn(table, body);
      return inSolution && !this.whole(table) ? add(2, column) : column.MetadataId;
    }
    const row = { ...body, MetadataId: this.id(), LogicalName: body.SchemaName.toLowerCase() };
    table.Keys.push(row);
    return row.MetadataId;
  }

  private change(target: string, body: Row | null): null {
    if (this.registrations.change(target, body)) return null;
    if (body === null) {
      this.remove(target);
      return null;
    }
    const id = /\(([^()]*)\)$/.exec(target)?.[1];
    const { tables, choices, roles, relationships } = this.state;
    const all = [...choices, ...relationships, ...tables, ...tables.flatMap((t) => [...t.Attributes, ...t.Relationships])];
    const row = all.find((r) => r.MetadataId === id) ?? roles.find((r) => r.roleid === id);
    if (!row) throw new Missing(target);
    update(row, body);
    return null;
  }
}

class Missing extends Error {}

class Refused extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
