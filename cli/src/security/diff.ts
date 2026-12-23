/** The roles of the model compared with those of the environment. */
import type { PlanDiff } from '../core/plan.ts';
import { compareText, get, has, item, lower, sortBy, sortText, str } from '../core/python.ts';
import type { Dict } from '../core/python.ts';
import { declaredPrivileges, roleKey, solutionName, typeOf } from './model.ts';
import type { Model } from './model.ts';
import type { Held, ServerState } from './server.ts';

/** `[on the server, in the model]` by field. */
type Changes = Record<string, [string | null, string | null]>;

export type CreatedPrivilege = { id: string; name: string; depth: string; source: string };
type CreateRole = {
  op: 'create'; kind: 'role'; name: string; description: string | null; member_inheritance: string | null;
  privileges: CreatedPrivilege[];
};
type UpdateRole = { op: 'update'; kind: 'role'; name: string; role_id: string; changes: Changes };
type OnPrivilege = { kind: 'privilege'; role: string; role_id: string; name: string; privilege_id: string };
/** `depth` changes the access level of a privilege the role already holds. */
export type GrantPrivilege = OnPrivilege & { op: 'grant' | 'depth'; source: string; depth: string; changes?: Changes };
type RevokePrivilege = OnPrivilege & { op: 'revoke'; depth: string };
/** One step of a plan. The key order is the one of the plan file. */
export type Action = CreateRole | UpdateRole | GrantPrivilege | RevokePrivilege;

export type Blocked = { kind: string; role: string; name: string; reason: string };
export type Unmanaged = { kind: string; name: string };

/** Phase order of the actions of a plan. */
const PHASE: Record<Action['op'], number> = { create: 0, update: 1, grant: 2, depth: 2, revoke: 3 };

type Wanted = Held & { source: string };

/** The privileges a role must hold, by id, and what blocks them. */
export function resolvePrivileges(spec: Dict, server: ServerState): { desired: Map<string, Wanted>; blocked: Blocked[] } {
  const role = str(item(spec, 'name'));
  const desired = new Map<string, Wanted>();
  const blocked: Blocked[] = [];
  const block = (name: string, reason: string, kind = 'privilege'): void => { blocked.push({ kind, role, name, reason }); };
  const missing = new Set<string>();
  for (const { source, on, level } of declaredPrivileges(spec)) {
    let privilege;
    if ('table' in on) {
      const table = server.tables.get(on.table);
      if (!table) {
        if (!missing.has(on.table)) block(on.table, 'table not found in the environment', 'table');
        missing.add(on.table);
        continue;
      }
      privilege = table.get(typeOf(on.verb));
      if (!privilege) {
        block(source, `table '${on.table}' has no ${on.verb} privilege`);
        continue;
      }
    } else {
      privilege = server.named.get(on.privilege.toLowerCase());
      if (!privilege) {
        block(source, 'privilege not found in the environment');
        continue;
      }
    }
    const { id, name, levels } = privilege;
    const other = desired.get(id);
    if (other) block(source, `${name} is already granted by ${other.source}`);
    else if (!levels.includes(level)) {
      block(source, `${name} does not accept level '${level}' (allowed: ${levels.join(', ') || 'none'})`);
    } else desired.set(id, { name, depth: level, source });
  }
  return { desired, blocked };
}

const optional = (spec: Dict, field: string): string | null => {
  const value = get(spec, field);
  return value === null ? null : str(value);
};

export function diff(model: Model, server: ServerState): PlanDiff<Action, Blocked, Unmanaged> {
  const actions: Action[] = [];
  const blocked: Blocked[] = [];
  const unmanaged: Unmanaged[] = [];
  const modeled = new Set<string>();
  for (const { spec } of model.roles) {
    const name = str(item(spec, 'name'));
    const key = roleKey(name);
    modeled.add(key);
    const { desired, blocked: refused } = resolvePrivileges(spec, server);
    blocked.push(...refused);
    const matches = server.roles.get(key) ?? [];
    const [have] = matches;
    if (matches.length > 1) {
      const reason = `${matches.length} roles have this name in the root business unit — rename the duplicates manually`;
      blocked.push({ kind: 'role', role: name, name, reason });
      continue;
    }
    if (!have) {
      actions.push({
        op: 'create', kind: 'role', name, description: optional(spec, 'description'),
        member_inheritance: optional(spec, 'member_inheritance'),
        privileges: sortBy(desired, ([, p]) => p.name.toLowerCase()).map(([id, p]) => ({ id, ...p })),
      });
      continue;
    }
    if (have.managed || !have.customizable) {
      const reason = 'role is managed or not customizable — this tool only manages roles that are unmanaged in the environment';
      blocked.push({ kind: 'role', role: name, name, reason });
      continue;
    }
    const changes: Changes = {};
    const description = optional(spec, 'description') ?? '';
    if (has(spec, 'description') && description !== have.description) changes.description = [have.description, description];
    const inheritance = optional(spec, 'member_inheritance');
    if (has(spec, 'member_inheritance') && inheritance !== have.member_inheritance) {
      changes.member_inheritance = [have.member_inheritance, inheritance];
    }
    if (!server.solutionRoles.has(have.id)) changes.solution = ['absent', solutionName(model.meta)];
    if (Object.keys(changes).length) actions.push({ op: 'update', kind: 'role', name, role_id: have.id, changes });

    for (const privilege of have.filtered) unmanaged.push({ kind: 'privilege', name: `${name}: ${privilege} (limited by a record filter)` });
    const current = have.privileges ?? new Map<string, Held>();
    const on = { kind: 'privilege', role: name, role_id: have.id } as const;
    for (const [id, { name: privilege, depth, source }] of desired) {
      const held = current.get(id);
      const base = { ...on, name: privilege, privilege_id: id, source, depth };
      if (!held) actions.push({ op: 'grant', ...base });
      else if (held.depth !== depth) actions.push({ op: 'depth', ...base, changes: { depth: [held.depth, depth] } });
    }
    for (const [id, { name: privilege, depth }] of current) {
      if (!desired.has(id)) actions.push({ op: 'revoke', ...on, name: privilege, privilege_id: id, depth });
    }
  }
  const byId = new Map([...server.roles.values()].flat().map((r) => [r.id, r]));
  for (const id of sortText(server.solutionRoles)) {
    const role = byId.get(id);
    if (role && !modeled.has(roleKey(role.name))) unmanaged.push({ kind: 'role', name: str(role.name) });
  }
  const roleOf = (a: Action): string => roleKey('role' in a ? a.role : a.name);
  actions.sort((a, b) =>
    PHASE[a.op] - PHASE[b.op] || compareText(roleOf(a), roleOf(b)) || compareText(lower(a.name), lower(b.name)));
  return { actions, blocked, unmanaged: sortBy(unmanaged, (u) => u.name.toLowerCase()) };
}

export const doubleConfirmation = (actions: readonly Action[]): string[] =>
  actions.filter((a) => a.op === 'revoke').map((a) => `revoke ${a.role}: ${a.name} (was ${a.depth})`);

