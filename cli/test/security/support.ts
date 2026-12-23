import * as path from 'node:path';
import type { TestContext } from 'node:test';
import { Api } from '../../src/core/api.ts';
import type { HttpRequest } from '../../src/core/http.ts';
import type { Connect } from '../../src/core/reconcile.ts';
import { get, item, str } from '../../src/core/python.ts';
import type { Dict } from '../../src/core/python.ts';
import { resolvePrivileges } from '../../src/security/diff.ts';
import { LEVELS, VERB_TO_TYPE, declaredPrivileges, loadModel, roleKey } from '../../src/security/model.ts';
import type { Model } from '../../src/security/model.ts';
import type { Privilege, ServerRole, ServerState } from '../../src/security/server.ts';
import { SampleModel, fakeHttp, json, pluginFiles } from '../support.ts';

export const { samples: SAMPLES, solution: SOLUTION_FIXTURE, examples: EXAMPLES } = pluginFiles('security');
export const META = '_meta.dv.security.yaml';
export const CLERK = 'roles/order-clerk.dv.security.yaml';
export const MANAGER = 'roles/order-manager.dv.security.yaml';
export const ORG_ONLY = ['organization'];

export const loadSamples = (): Model => loadModel(SAMPLES);
export const sampleModel = (t: unknown): SampleModel => new SampleModel(t as TestContext, 'security');

export function specOf(model: Model, name = 'Order Clerk'): Dict {
  const role = model.roles.find(({ spec }) => get(spec, 'name') === name);
  if (!role) throw new Error(`no role ${name}`);
  return role.spec;
}

/** Privileges of a table, as readServer gives them. */
export function tablePrivileges(
  table: string, { levels = [...LEVELS], verbs = Object.keys(VERB_TO_TYPE) }: { levels?: string[]; verbs?: string[] } = {},
): Map<string, Privilege> {
  return new Map(verbs.map((verb) => {
    const type = VERB_TO_TYPE[verb] ?? '';
    const name = `prv${type}${table}`;
    return [type, { id: `id-${name}`.toLowerCase(), name, levels }];
  }));
}

/** A server that knows every table and privilege of the model. `existing`: the roles exist, in the
 * solution, with exactly the privileges of the model. */
export function serverFor(model: Model, existing = false): ServerState {
  const server: ServerState = {
    businessUnit: 'bu-root', roles: new Map(), solutionRoles: new Set(), tables: new Map(), named: new Map(),
  };
  for (const { on } of model.roles.flatMap(({ spec }) => declaredPrivileges(spec))) {
    if ('table' in on) server.tables.set(on.table, tablePrivileges(on.table));
    else server.named.set(on.privilege.toLowerCase(), { id: `id-${on.privilege}`.toLowerCase(), name: on.privilege, levels: ORG_ONLY });
  }
  if (!existing) return server;
  for (const [i, { spec }] of model.roles.entries()) {
    const { desired } = resolvePrivileges(spec, server);
    server.roles.set(roleKey(get(spec, 'name')), [{
      id: `role-${i}`, name: item(spec, 'name'), description: str(get(spec, 'description', '')),
      member_inheritance: str(get(spec, 'member_inheritance', 'direct_and_team')), managed: false, customizable: true, filtered: [],
      privileges: new Map([...desired].map(([id, { name, depth }]) => [id, { name, depth }])),
    }]);
    server.solutionRoles.add(`role-${i}`);
  }
  return server;
}

export function serverRole(server: ServerState, key = 'order clerk'): ServerRole & { privileges: NonNullable<ServerRole['privileges']> } {
  const role = server.roles.get(key)?.[0];
  if (!role?.privileges) throw new Error(`no server role ${key}`);
  return role as ReturnType<typeof serverRole>;
}

export const URL = 'https://a-dev.crm4.dynamics.com';

/** A Web API that answers by start of path (404 otherwise) and records the requests. */
export function fakeApi(responses: Record<string, unknown> = {}): { connect: Connect; api: Api; sent: HttpRequest[] } {
  const { sent, send } = fakeHttp(({ method, url }) => {
    const target = decodeURIComponent(url.replace(`${URL}/api/data/v9.2/`, ''));
    if (method !== 'GET') return { status: 204, headers: { 'odata-entityid': `${URL}/api/data/v9.2/${target}(new-role)` } };
    const found = Object.entries(responses).find(([start]) => target.startsWith(start));
    if (!found) return { status: 404, body: '{"error": {"code": "0x80060888"}}' };
    return { body: JSON.stringify(Array.isArray(found[1]) ? { value: found[1] } : found[1]) };
  });
  const connect: Connect = (env) =>
    new Api(env, { agent: 'dvac-test', debugVariable: 'DVAC_TEST_DEBUG', send, getToken: () => [json({ accessToken: 't' }), 'fake'] });
  return { connect, api: connect({ url: URL, tenant: null, source: 'test', stage: 'dev' }), sent };
}

/** `[method, path, body]` of the requests that change something. */
export const writes = (sent: readonly HttpRequest[]): unknown[] =>
  sent.filter((r) => r.method !== 'GET').map((r) => [r.method, r.url.replace(`${URL}/api/data/v9.2/`, ''), JSON.parse(r.body ?? 'null')]);

export const inModel = (model: SampleModel, file: string): string => path.join(model.dir, file);
