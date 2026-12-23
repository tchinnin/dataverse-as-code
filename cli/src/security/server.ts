/** The roles and privileges of the environment, in the words of the model. */
import type { Api } from '../core/api.ts';
import { checkSolution, odataText } from '../core/api.ts';
import { OperationError } from '../core/errors.ts';
import { elements, get, isInt, item, lower, sortText, str, truthy } from '../core/python.ts';
import type { Value } from '../core/python.ts';
import { LEVELS, LEVEL_FROM_API, declaredPrivileges, inheritanceFromApi, roleKey, solutionName } from './model.ts';
import type { Model } from './model.ts';

const ROLE_COMPONENT_TYPE = 20;
const EMPTY_GUID = '00000000-0000-0000-0000-000000000000';
/** Privileges looked up by name in one request. */
const NAMES_PER_REQUEST = 15;

/** The flag that allows each access level: `canbebasic`, … (`CanBeBasic` in the metadata). */
const LEVEL_FLAG = { user: 'basic', business_unit: 'local', parent_child: 'deep', organization: 'global' } as const;

/** A privilege held by a role. */
export interface Held {
  name: string;
  depth: string;
}

export interface ServerRole {
  id: string;
  name: Value;
  description: string;
  member_inheritance: string | null;
  managed: boolean;
  customizable: boolean;
  /** By privilege id; null for a role the model doesn't describe. */
  privileges: Map<string, Held> | null;
  /** Privileges limited to some rows by a record filter: the format can't describe them. */
  filtered: string[];
}

/** A privilege that exists in the environment, with the access levels it accepts. */
export interface Privilege {
  id: string;
  name: string;
  levels: string[];
}

export interface ServerState {
  businessUnit: string;
  /** By role key: Dataverse allows two roles with the same name. */
  roles: Map<string, ServerRole[]>;
  /** Ids of the roles of the solution. */
  solutionRoles: Set<string>;
  /** Privileges by type (`Read`) of each table; null when the table doesn't exist. */
  tables: Map<string, Map<string, Privilege> | null>;
  /** Other privileges, by lowercase name. */
  named: Map<string, Privilege>;
}

export type ServerApi = Pick<Api, 'url' | 'get' | 'getAll' | 'getOrNull'>;

export function levelFromApi(value: Value): string {
  if (isInt(value)) return LEVELS[Number(value)] ?? str(value);
  const name = str(value);
  return (Object.hasOwn(LEVEL_FROM_API, name) ? LEVEL_FROM_API[name] : undefined) ?? name;
}

export async function rootBusinessUnit(api: Pick<Api, 'getAll'>): Promise<string> {
  const [row] = await api.getAll('businessunits?$select=businessunitid,name&$filter=_parentbusinessunitid_value eq null');
  if (row === undefined) throw new OperationError('root business unit not found');
  return str(item(row, 'businessunitid'));
}

/** Privileges held by a role, by id; those limited by a record filter apart. */
export async function rolePrivileges(
  api: Pick<Api, 'get' | 'getOrNull'>, roleId: string,
): Promise<{ held: Map<string, Held>; filtered: string[] }> {
  const filtered: string[] = [];
  const held = new Map<string, { name: Value; depth: string }>();
  for (const p of elements(get(await api.get(`RetrieveRolePrivilegesRole(RoleId=${roleId})`), 'RolePrivileges'))) {
    const filter = get(p, 'RecordFilterId');
    if (truthy(filter) && filter !== EMPTY_GUID) {
      filtered.push(str(truthy(get(p, 'PrivilegeName')) ? get(p, 'PrivilegeName') : item(p, 'PrivilegeId')));
      continue;
    }
    held.set(lower(item(p, 'PrivilegeId')), { name: get(p, 'PrivilegeName'), depth: levelFromApi(get(p, 'Depth')) });
  }
  const out = new Map<string, Held>();
  for (const [id, { name, depth }] of held) {
    let known = name;
    if (!truthy(known)) known = get((await api.getOrNull(`privileges(${id})?$select=name`)) ?? new Map(), 'name');
    out.set(id, { name: truthy(known) ? str(known) : id, depth });
  }
  return { held: out, filtered: sortText(new Set(filtered)) };
}

const text = (v: Value): string => (truthy(v) ? str(v) : '');

function roleOf(row: Value): ServerRole {
  const customizable = get(row, 'iscustomizable');
  return {
    id: lower(item(row, 'roleid')),
    name: get(row, 'name'),
    description: text(get(row, 'description')),
    member_inheritance: inheritanceFromApi(get(row, 'isinherited')),
    managed: truthy(get(row, 'ismanaged')),
    customizable: truthy(customizable) ? truthy(get(customizable, 'Value', true)) : true,
    privileges: null,
    filtered: [],
  };
}

export async function readServer(api: ServerApi, model: Model): Promise<ServerState> {
  const solutionId = await checkSolution(api, solutionName(model.meta));
  const businessUnit = await rootBusinessUnit(api);
  const roles = new Map<string, ServerRole[]>();
  for (const row of await api.getAll(
    'roles?$select=roleid,name,description,isinherited,ismanaged,iscustomizable' +
      `&$filter=_businessunitid_value eq ${businessUnit}`,
  )) {
    const key = roleKey(get(row, 'name'));
    roles.set(key, [...(roles.get(key) ?? []), roleOf(row)]);
  }
  const components = await api.getAll(
    'solutioncomponents?$select=objectid' +
      `&$filter=_solutionid_value eq ${solutionId} and componenttype eq ${ROLE_COMPONENT_TYPE}`,
  );
  const solutionRoles = new Set(components.map((c) => lower(item(c, 'objectid'))));

  const tableNames = new Set<string>();
  const privilegeNames = new Set<string>();
  for (const { spec } of model.roles) {
    const [role, ...twins] = roles.get(roleKey(get(spec, 'name'))) ?? [];
    if (role && !twins.length) {
      const { held, filtered } = await rolePrivileges(api, role.id);
      Object.assign(role, { privileges: held, filtered });
    }
    for (const { on } of declaredPrivileges(spec)) {
      if ('table' in on) tableNames.add(on.table);
      else privilegeNames.add(on.privilege.toLowerCase());
    }
  }

  const tables: ServerState['tables'] = new Map();
  for (const table of sortText(tableNames)) {
    const row = await api.getOrNull(`EntityDefinitions(LogicalName=${odataText(table)})?$select=LogicalName,Privileges`);
    tables.set(table, row === null ? null : new Map(elements(get(row, 'Privileges')).map((p) => [
      str(item(p, 'PrivilegeType')),
      {
        id: lower(item(p, 'PrivilegeId')), name: str(item(p, 'Name')),
        levels: LEVELS.filter((l) => truthy(get(p, `CanBe${LEVEL_FLAG[l].charAt(0).toUpperCase()}${LEVEL_FLAG[l].slice(1)}`))),
      },
    ])));
  }
  const named: ServerState['named'] = new Map();
  const names = sortText(privilegeNames);
  for (let i = 0; i < names.length; i += NAMES_PER_REQUEST) {
    const filter = names.slice(i, i + NAMES_PER_REQUEST).map((n) => `name eq ${odataText(n)}`).join(' or ');
    for (const row of await api.getAll(
      `privileges?$select=privilegeid,name,canbebasic,canbelocal,canbedeep,canbeglobal&$filter=${filter}`,
    )) {
      const name = str(item(row, 'name'));
      named.set(name.toLowerCase(), {
        id: lower(item(row, 'privilegeid')), name, levels: LEVELS.filter((l) => truthy(get(row, `canbe${LEVEL_FLAG[l]}`))),
      });
    }
  }
  return { businessUnit, roles, solutionRoles, tables, named };
}
