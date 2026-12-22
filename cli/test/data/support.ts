import type { TestContext } from 'node:test';
import * as path from 'node:path';
import { writeText } from '../../src/core/files.ts';
import type { Dict } from '../../src/core/python.ts';
import { diff } from '../../src/data/diff.ts';
import type { DataDiff } from '../../src/data/diff.ts';
import { keyToken, lowerKeys, referenceId, referenceOf } from '../../src/data/model.ts';
import type { Reference, TableSpec } from '../../src/data/model.ts';
import type { Column, Resolved, ServerState, TableInfo, TableState } from '../../src/data/server.ts';
import { json, pluginFiles, tempDir } from '../support.ts';

export const { samples: SAMPLES } = pluginFiles('data');
export const DEV_URL = 'https://contoso-dev.crm4.dynamics.com';
export const PROD_URL = 'https://contoso.crm4.dynamics.com';

/** An empty data folder, and how to write a file in it. */
export function dataFolder(t: TestContext): { root: string; write: (file: string, text: string) => string } {
  const root = path.join(tempDir(t), 'dataverse', 'data');
  const write = (file: string, text: string): string => {
    writeText(path.join(root, file), text);
    return path.join(root, file);
  };
  return { root, write };
}

// ------------------------------------------------------------------------- //
// What readServer returns
// ------------------------------------------------------------------------- //
const info = (
  logical: string, set: string, types: Record<string, string>, key = ['prfx_code'], navigation: Record<string, Record<string, string>> = {},
): TableInfo => ({
  logical, set, pk: `${logical}id`,
  columns: new Map<string, Column>([
    [`${logical}id`, { type: 'UniqueidentifierType', create: true, update: false }],
    ...Object.entries(types).map(([name, type]) => [name, { type, create: true, update: true }] as const),
  ]),
  keys: [{ name: `${logical}_key`, columns: key, status: 'Active' }],
  navigation: new Map(Object.entries(navigation).map(([column, targets]) => [column, new Map(Object.entries(targets))])),
});

export const REGION = info('prfx_region', 'prfx_regions', { prfx_code: 'StringType', prfx_name: 'StringType' });
export const PARAMETER = info('prfx_parameter', 'prfx_parameters', {
  prfx_code: 'StringType', prfx_value: 'StringType', prfx_origin: 'PicklistType', prfx_regionid: 'LookupType', ownerid: 'OwnerType',
  statecode: 'StateType', statuscode: 'StatusType', prfx_count: 'IntegerType', prfx_rate: 'DecimalType', prfx_since: 'DateTimeType',
  prfx_tags: 'MultiSelectPicklistType', prfx_on: 'BooleanType', prfx_image: 'ImageType',
}, ['prfx_code'], { prfx_regionid: { prfx_region: 'prfx_RegionId' } });
const TEAM = info('team', 'teams', { name: 'StringType' }, []);

export type Given = Record<string, unknown>;

export function tableState({ rows = [], filtered, ...rest }: Partial<Omit<TableState, 'rows' | 'filtered'>> & {
  rows?: Given[]; filtered?: Given[] | undefined;
} = {}): TableState {
  const existing = rows.map(json);
  return {
    error: null, states: null, cascade: [], bypass: null, ...rest, filtered: filtered?.map(json) ?? null,
    rows: new Map(existing.map((r) => [keyToken(lowerKeys(r), ['prfx_code']), r])),
  };
}

export function spec(table: string, rows: Given[], settings: Partial<TableSpec> = {}): TableSpec {
  const key = ['prfx_code'];
  return {
    table, key, deletion: 'none', delete_filter: null, bypass: [], files: [`${table}.dv.data.yaml`], ...settings,
    rows: new Map(rows.map((r) => lowerKeys(json(r))).map((r) => [keyToken(r, settings.key ?? key), r])),
  };
}

export const EU = { ref: 'prfx_region', key: { prfx_code: 'EU' } };
export const reference = (value: Given): Reference => {
  const found = referenceOf(json(value));
  if (!found) throw new Error('not a reference');
  return found;
};
export const resolved = (...found: [Given, Resolved][]): Map<string, Resolved> =>
  new Map(found.map(([value, result]) => [referenceId(reference(value)), result]));

export const serverOf = (
  tables: Record<string, TableState>, references = new Map<string, Resolved>(), privilege: boolean | null = true,
): ServerState => ({
  tables: new Map(Object.entries(tables)), references, privilege,
  infos: new Map([['prfx_region', REGION], ['prfx_parameter', PARAMETER], ['team', TEAM]]),
});

export const modelOf = (...specs: TableSpec[]) => ({ stage: 'dev', tables: new Map(specs.map((s) => [s.table, s])) });

/** The plan of the parameters table alone. */
export function diffParameters(rows: Given[], { settings, state, references, privilege }: {
  settings?: Partial<TableSpec>; state?: Parameters<typeof tableState>[0]; references?: Map<string, Resolved>; privilege?: boolean;
} = {}): DataDiff {
  return diff(modelOf(spec('prfx_parameter', rows, settings)), serverOf({ prfx_parameter: tableState(state) }, references, privilege));
}

/** Definition of a table, as the Web API gives it. */
export const entity = (logical: string, set: string, types: Record<string, string>, lookups: [string, string, string][] = [], status = 'Active'): Dict => json({
  LogicalName: logical, EntitySetName: set, PrimaryIdAttribute: `${logical}id`,
  Attributes: Object.entries(types).map(([name, type]) => ({
    LogicalName: name, AttributeTypeName: { Value: type }, IsValidForCreate: true, IsValidForUpdate: true,
  })),
  Keys: [{ LogicalName: `${logical}_code`, KeyAttributes: ['prfx_code'], EntityKeyIndexStatus: status }],
  ManyToOneRelationships: lookups.map(([column, table, property]) => ({
    ReferencingAttribute: column, ReferencedEntity: table, ReferencingEntityNavigationPropertyName: property,
  })),
});
