/** The data tables of the fake Dataverse: definitions, rows, alternate keys, bulk messages, bypassed logic. */
import type { Row, State } from './server.ts';

/** A table: its columns by type, its alternate key, the target of each lookup. */
export interface DataTable {
  logical: string;
  set: string;
  type?: string;
  columns: Record<string, string>;
  key: string[];
  keyStatus?: string;
  /** `[column, target table, navigation property]` */
  lookups: [string, string, string][];
  /** Columns that can't be written: `create`, `update`. */
  readOnly?: Record<string, string[]>;
  /** Messages for several rows. */
  bulk: string[];
  states?: Row[];
  rows: Row[];
}

export interface DataState {
  tables: DataTable[];
  cascades: Row[];
  steps: Row[];
  workflows: Row[];
  flows: Row[];
  privileges: Row[];
}

const BULK = ['CreateMultiple', 'UpdateMultiple'];
const STATES = [
  { Value: 1, DefaultStatus: 2 }, { Value: 0, DefaultStatus: 1 },
];
const PROPERTY = { FormattedValue: '@OData.Community.Display.V1.FormattedValue', target: '@Microsoft.Dynamics.CRM.lookuplogicalname' };

/** The tables of the samples, empty, with a team to own their rows. */
export const sampleData = (): DataState => ({
  tables: [
    {
      logical: 'prfx_region', set: 'prfx_regions', key: ['prfx_code'], bulk: BULK, lookups: [['prfx_parentid', 'prfx_region', 'prfx_ParentId']],
      columns: { prfx_code: 'StringType', prfx_name: 'StringType', prfx_parentid: 'LookupType' }, rows: [],
    },
    {
      logical: 'prfx_parameter', set: 'prfx_parameters', key: ['prfx_code'], bulk: BULK, states: STATES, rows: [],
      lookups: [
        ['prfx_regionid', 'prfx_region', 'prfx_RegionId'],
        ['prfx_anyid', 'prfx_region', 'prfx_AnyId_region'], ['prfx_anyid', 'prfx_parameter', 'prfx_AnyId_parameter'],
      ],
      columns: {
        prfx_code: 'StringType', prfx_value: 'StringType', prfx_origin: 'PicklistType', prfx_regionid: 'LookupType', ownerid: 'OwnerType',
        prfx_anyid: 'CustomerType', statecode: 'StateType', statuscode: 'StatusType', prfx_count: 'IntegerType', prfx_rate: 'DecimalType',
        prfx_since: 'DateTimeType', prfx_tags: 'MultiSelectPicklistType', prfx_on: 'BooleanType', prfx_image: 'ImageType',
        prfx_locked: 'StringType', prfx_fixed: 'StringType', prfx_notes: 'MemoType',
      },
      readOnly: { prfx_locked: ['create', 'update'], prfx_fixed: ['update'] },
    },
    { logical: 'team', set: 'teams', key: [], bulk: [], lookups: [], columns: { name: 'StringType' }, rows: [{ teamid: 'TEAM-1', name: 'Config Admins' }] },
  ],
  cascades: [
    ['prfx_z', 'Cascade', true], ['prfx_child', 'RemoveLink', true], ['prfx_other', 'NoCascade', true], ['activity', 'Cascade', false],
  ].map(([ReferencingEntity, Delete, IsCustomRelationship]) => ({
    ReferencingEntity, ReferencingAttribute: 'prfx_parameterid', CascadeConfiguration: { Delete }, IsCustomRelationship,
  })),
  steps: [
    ['Late', 'Update', 1, 40], ['Check', 'Create', 0, 20], ['Audit', 'Create', 0, 10], ['Read', 'Retrieve', 0, 20], ['Odd', 'Delete', 0, 5],
  ].map(([name, message, mode, stage]) => ({ name, mode, stage, sdkmessageid: { name: message } })),
  workflows: [{ name: 'Nightly', mode: 0 }, { name: 'Now', mode: 1 }],
  flows: [{ name: 'When a row is added' }, { name: null }],
  privileges: [{ PrivilegeName: 'prvBypassCustomBusinessLogic' }],
});

/** An error of the Web API. */
export class Rejected extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** Date-times are kept in UTC, and compared as moments. */
function stored(value: any): any {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d(T.*)?$/.test(value)) return value;
  if (Number.isNaN(Date.parse(value))) throw new Rejected('0x0', `Invalid date '${value}'`);
  return new Date(value).toISOString().replace(/\.\d+Z$/, 'Z');
}

/** `(a eq 'x' and b eq 1) or (a eq 'y')`: the filters of the tool and of the samples. */
function matches(row: Row, filter: string): boolean {
  return filter.split(' or ').some((group) =>
    group.replace(/^\(|\)$/g, '').split(' and ').every((test) => {
      const [, field = '', value = ''] = /^(\w+) eq (.*)$/.exec(test) ?? [];
      if (!(field in row)) throw new Rejected('0x0', `Could not find a property named '${field}'`);
      const text = /^'(.*)'$/.exec(value)?.[1]?.replaceAll("''", "'");
      return String(row[field]).toLowerCase() === (text ?? String(stored(value))).toLowerCase();
    }));
}

export class DataRows {
  private readonly data: DataState;
  private readonly newId: () => string;
  constructor(state: State, newId: () => string) {
    if (!state.data) throw new Error('no data tables');
    this.data = state.data;
    this.newId = newId;
  }

  table(name: string): DataTable {
    const table = this.data.tables.find((t) => t.logical === name || t.set === name);
    if (!table) throw new Error(`no table ${name}`);
    return table;
  }

  private static fields(table: DataTable): string[] {
    const isLookup = (column: string): boolean => ['LookupType', 'CustomerType', 'OwnerType'].includes(table.columns[column] ?? '');
    return [`${table.logical}id`, ...Object.keys(table.columns).map((c) => (isLookup(c) ? `_${c}_value` : c))];
  }

  /** A row as it is read: every column, names next to the ids. */
  private shown(table: DataTable, row: Row): Row {
    const all: Row = Object.fromEntries(DataRows.fields(table).map((f) => [f, row[f] ?? null]));
    for (const { logical, key, rows } of this.data.tables) {
      for (const field of Object.keys(all).filter((f) => f.startsWith('_') && all[f])) {
        const target = rows.find((r) => r[`${logical}id`] === all[field]);
        if (!target) continue;
        all[`${field}${PROPERTY.FormattedValue}`] = target[key[0] ?? 'name'];
        all[`${field}${PROPERTY.target}`] = logical;
      }
    }
    return all;
  }

  /** The answer to a GET, null when it isn't about the data tables. */
  read(resource: string, query: string): { many: Row[] } | { one: Row | undefined } | null {
    const { data } = this;
    if (resource.startsWith('organizations(')) return { one: { name: 'contoso' } };
    if (resource.startsWith('systemusers(')) return { one: { RolePrivileges: data.privileges } };
    if (resource === 'sdkmessageprocessingsteps') return { many: data.steps };
    if (resource === 'workflows') return { many: data.workflows };
    if (resource === 'callbackregistrations') return { many: data.flows };
    if (resource === 'sdkmessagefilters') {
      const name = /primaryobjecttypecode eq '(\w+)'/.exec(query)?.[1] ?? '';
      return { many: this.table(name).bulk.map((message) => ({ sdkmessageid: { name: message } })) };
    }
    const [, logical, part] = /^EntityDefinitions\(LogicalName='(\w+)'\)(\/\w+)?/.exec(resource) ?? [];
    if (logical) {
      const table = data.tables.find((t) => t.logical === logical);
      if (part === '/Attributes') return { one: { LogicalName: 'statecode', OptionSet: { Options: table?.states } } };
      if (part) return { many: data.cascades };
      return { one: table && DataRows.definition(table) };
    }
    const [, set = '', key] = /^(\w+?)(?:\((.*)\))?$/.exec(resource) ?? [];
    const table = data.tables.find((t) => t.set === set);
    if (!table) return null;
    const rows = table.rows.map((r) => this.shown(table, r));
    const columns = /\$select=([^&]*)/.exec(query)?.[1]?.split(',') ?? [];
    const unknown = columns.find((c) => !DataRows.fields(table).includes(c));
    if (unknown) throw new Rejected('0x0', `Could not find a property named '${unknown}'`);
    const wanted = (row: Row): Row => Object.fromEntries(Object.entries(row).filter(([name]) => columns.includes(name.split('@')[0] ?? '')));
    if (key !== undefined) {
      const row = rows.find((r) => matches(r, key.replaceAll('=', ' eq ').replaceAll(',', ' and ')));
      return { one: row && wanted(row) };
    }
    const filter = /\$filter=(.*?)(?=&\$|$)/s.exec(query)?.[1];
    return { many: rows.filter((r) => !filter || matches(r, filter)).map(wanted) };
  }

  private static definition({ logical, set, type = 'Standard', columns, key, keyStatus = 'Active', lookups, readOnly = {} }: DataTable): Row {
    return {
      LogicalName: logical, EntitySetName: set, PrimaryIdAttribute: `${logical}id`, TableType: type,
      Attributes: Object.entries({ [`${logical}id`]: 'UniqueidentifierType', ...columns }).map(([name, value]) => ({
        LogicalName: name, AttributeTypeName: { Value: value }, IsValidForCreate: !readOnly[name]?.includes('create'),
        IsValidForUpdate: !readOnly[name]?.includes('update'),
      })),
      Keys: key.length ? [{ LogicalName: `${logical}_key`, KeyAttributes: key, EntityKeyIndexStatus: keyStatus }] : [],
      ManyToOneRelationships: lookups.map(([ReferencingAttribute, ReferencedEntity, ReferencingEntityNavigationPropertyName]) => ({
        ReferencingAttribute, ReferencedEntity, ReferencingEntityNavigationPropertyName,
      })),
    };
  }

  /** Lookups are written as `<navigation>@odata.bind`, by id or by alternate key. */
  private columnsOf(table: DataTable, body: Row): Row {
    return Object.fromEntries(Object.entries(body).filter(([name]) => name !== '@odata.type').map(([name, value]) => {
      const [, navigation] = /^(\w+)@odata\.bind$/.exec(name) ?? [];
      if (!navigation) return [name, table.columns[name] === 'DateTimeType' ? stored(value) : value];
      const [, set = '', id = ''] = /^\/(\w+)\((.*)\)$/.exec(value) ?? [];
      const target = this.table(set);
      const row = target.rows.find((r) => r[`${target.logical}id`] === id ||
        (id.includes('=') && matches(r, decodeURIComponent(id).replaceAll('=', ' eq ').replaceAll(',', ' and '))));
      if (!row) throw new Rejected('0x80040217', `${value} does not exist`);
      return [`_${table.lookups.find(([, , property]) => property === navigation)?.[0] ?? navigation}_value`, row[`${target.logical}id`]];
    }));
  }

  private insert(table: DataTable, body: Row): string {
    const id = this.newId();
    const row = { ...(table.states ? { statecode: 0, statuscode: 1 } : {}), ...this.columnsOf(table, body), [`${table.logical}id`]: id };
    this.checkKey(table, row);
    table.rows.push(row);
    return id;
  }

  private update(table: DataTable, id: string, body: Row): void {
    const row = table.rows.find((r) => r[`${table.logical}id`] === id);
    if (!row) throw new Rejected('0x80040217', `${table.logical} ${id} does not exist`);
    Object.assign(row, this.columnsOf(table, body));
    this.checkKey(table, row);
  }

  private checkKey(table: DataTable, row: Row): void {
    const held = (r: Row, c: string): string => String(r[table.columns[c] === 'LookupType' ? `_${c}_value` : c]).toLowerCase();
    const same = (r: Row): boolean => table.key.every((c) => held(r, c) === held(row, c));
    if (table.rows.some((r) => r[`${table.logical}id`] !== row[`${table.logical}id`] && same(r))) {
      throw new Rejected('0x80040237', `A record with matching key values already exists: ${String(row[table.key[0] ?? ''])}`);
    }
  }

  /** What a write answers: the id of a new row or the body, null when it isn't about the data tables. */
  write(method: string, target: string, body: Row | null): { id?: string; body?: Row } | null {
    const [, set = '', id, message, navigation] = /^(\w+)(?:\(([^)]*)\))?(?:\/Microsoft\.Dynamics\.CRM\.(\w+)|\/(\w+)\/\$ref)?$/.exec(target) ?? [];
    const table = this.data.tables.find((t) => t.set === set);
    if (!table) return null;
    if (message) {
      const before = structuredClone(table.rows);
      try {
        const targets: Row[] = body?.Targets ?? [];
        if (message === 'CreateMultiple') return { body: { Ids: targets.map((t) => this.insert(table, t)) } };
        for (const { [`${table.logical}id`]: row, ...rest } of targets) this.update(table, row, rest);
        return {};
      } catch (error) {
        table.rows = before; // all or nothing
        throw error;
      }
    }
    if (id === undefined) return { id: this.insert(table, body ?? {}) };
    if (navigation) {
      const column = table.lookups.find(([, , property]) => property === navigation)?.[0];
      Object.assign(table.rows.find((r) => r[`${table.logical}id`] === id) ?? {}, { [`_${column ?? ''}_value`]: null });
    } else if (method === 'DELETE') table.rows = table.rows.filter((r) => r[`${table.logical}id`] !== id);
    else this.update(table, id, body ?? {});
    return {};
  }
}
