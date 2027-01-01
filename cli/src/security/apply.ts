/** Executes the actions of a plan through the Web API. */
import type { Api } from '../core/api.ts';
import { SOLUTION_HEADER } from '../core/api.ts';
import { OperationError } from '../core/errors.ts';
import type { Json } from '../core/json.ts';
import { keyError, lower } from '../core/python.ts';
import type { Action, GrantPrivilege } from './diff.ts';
import { INHERITANCE_TO_API, LEVEL_TO_API } from './model.ts';
import { rolePrivileges } from './server.ts';

const ROLE_COMPONENT_TYPE = 20;
const CRM = 'Microsoft.Dynamics.CRM';

export type ApplyApi = Pick<Api, 'get' | 'getOrNull' | 'request' | 'requestId'>;

const isGrant = (a: Action | undefined): a is GrantPrivilege => a?.op === 'grant' || a?.op === 'depth';

/** One batch per action, except consecutive grants and level changes of a role: one call sets them all. */
export function batches(actions: readonly Action[]): Action[][] {
  const out: Action[][] = [];
  for (const a of actions) {
    const batch = out.at(-1);
    const last = batch?.at(-1);
    if (batch && isGrant(a) && isGrant(last) && last.role_id === a.role_id) batch.push(a);
    else out.push([a]);
  }
  return out;
}

export class Applier {
  private readonly api: ApplyApi;
  private readonly solution: string;
  private readonly businessUnit: string;

  constructor(api: ApplyApi, solution: string, businessUnit: string) {
    this.api = api;
    this.solution = solution;
    this.businessUnit = businessUnit;
  }

  private async addToSolution(roleId: string): Promise<void> {
    await this.api.request('POST', 'AddSolutionComponent', {
      ComponentId: roleId, ComponentType: ROLE_COMPONENT_TYPE, SolutionUniqueName: this.solution,
      AddRequiredComponents: false, DoNotIncludeSubcomponents: false,
    });
  }

  private privileges(items: readonly { id: string; depth: string }[]): Json {
    return items.map(({ id, depth }) => {
      const level = Object.hasOwn(LEVEL_TO_API, depth) ? LEVEL_TO_API[depth] : undefined;
      if (level === undefined) throw keyError(depth);
      return { PrivilegeId: id, Depth: level, BusinessUnitId: this.businessUnit };
    });
  }

  private async create(a: Extract<Action, { op: 'create' }>): Promise<void> {
    const body: { [key: string]: Json } = { name: a.name, 'businessunitid@odata.bind': `businessunits(${this.businessUnit})` };
    if (a.description !== null) body.description = a.description;
    if (a.member_inheritance) body.isinherited = INHERITANCE_TO_API[a.member_inheritance];
    const roleId = await this.api.requestId('POST', 'roles', body, { headers: { [SOLUTION_HEADER]: this.solution } });
    if (!roleId) throw new OperationError('the role was created but Dataverse returned no id — re-run plan');
    await this.addToSolution(roleId);
    // A new role starts with a few default privileges: set its exact privilege set.
    await this.api.request('POST', `roles(${roleId})/${CRM}.ReplacePrivilegesRole`, { Privileges: this.privileges(a.privileges) });
    await this.removeDefaults(roleId, a.privileges.map((p) => p.id));
  }

  private async held(roleId: string): Promise<string[]> {
    return [...(await rolePrivileges(this.api, roleId)).held.keys()];
  }

  /** Dataverse adds default privileges, such as those on SharePoint data, each time it is given some for a role.
   * They are only removed one by one. */
  private async removeDefaults(roleId: string, expected: readonly string[]): Promise<void> {
    const kept = new Set(expected.map(lower));
    for (const id of await this.held(roleId)) if (!kept.has(id)) await this.revoke(roleId, id);
  }

  private async revoke(roleId: string, privilegeId: string): Promise<void> {
    await this.api.request('POST', `roles(${roleId})/${CRM}.RemovePrivilegeRole`, {
      Privilege: { '@odata.type': `${CRM}.privilege`, privilegeid: privilegeId },
    });
  }

  private async update(a: Extract<Action, { op: 'update' }>): Promise<void> {
    const { description, member_inheritance: inheritance, solution } = a.changes;
    const body: { [key: string]: Json } = {};
    if (description) body.description = description[1];
    if (inheritance) body.isinherited = INHERITANCE_TO_API[String(inheritance[1])];
    if (Object.keys(body).length) await this.api.request('PATCH', `roles(${a.role_id})`, body, { headers: { 'If-Match': '*' } });
    if (solution) await this.addToSolution(a.role_id);
  }

  async run(batch: readonly Action[]): Promise<void> {
    const [a] = batch;
    switch (a?.op) {
      case 'create': return this.create(a);
      case 'update': return this.update(a);
      case 'grant':
      case 'depth': {
        const grants = batch.filter(isGrant).map((g) => ({ id: g.privilege_id, depth: g.depth }));
        // What the role holds already and the model doesn't declare is a revoke of the plan, not ours to remove.
        const before = await this.held(a.role_id);
        await this.api.request('POST', `roles(${a.role_id})/${CRM}.AddPrivilegesRole`, { Privileges: this.privileges(grants) });
        await this.removeDefaults(a.role_id, [...before, ...grants.map((g) => g.id)]);
        return;
      }
      case 'revoke':
        return this.revoke(a.role_id, a.privilege_id);
      case undefined:
    }
  }
}
