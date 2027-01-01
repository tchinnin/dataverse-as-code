import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { beforeEach, describe, test } from 'node:test';
import { parseArgs } from '../../src/core/args.ts';
import { loadYamlFile } from '../../src/core/model.ts';
import { applyCommand, planCommand } from '../../src/core/reconcile.ts';
import { exportCommand } from '../../src/security/export.ts';
import { Applier, batches } from '../../src/security/apply.ts';
import { security, tool } from '../../src/security/commands.ts';
import { diff } from '../../src/security/diff.ts';
import type { Action } from '../../src/security/diff.ts';
import { loadModel } from '../../src/security/model.ts';
import { readServer } from '../../src/security/server.ts';
import { validateModel } from '../../src/security/validate.ts';
import { capture, cleanEnv, includes, json } from '../support.ts';
import type { SampleModel } from '../support.ts';
import { CLERK, MANAGER, URL, fakeApi, inModel, sampleModel, writes } from './support.ts';

const on = (op: 'grant' | 'depth' | 'revoke', role_id: string, privilege_id: string, depth = 'user'): Action =>
  ({ op, kind: 'privilege', role: 'R', role_id, name: privilege_id, privilege_id, source: 's', depth });
const argsOf = (command: string, ...argv: string[]) => {
  const spec = security.commands[command]?.spec;
  assert.ok(spec);
  return parseArgs(command, spec, [...argv, '--env-url', URL, '--stage', 'dev']);
};

describe('dvac-security TestApply', () => {
  test('test_batches_group_grants_of_one_role', () => {
    const update: Action = { op: 'update', kind: 'role', name: 'R', role_id: 'a', changes: {} };
    const actions = [update, on('grant', 'a', '1'), on('depth', 'a', '2'), on('grant', 'b', '3'), on('revoke', 'a', '4')];
    assert.deepEqual(batches(actions).map((b) => b.length), [1, 2, 1, 1]);
  });

  test('test_create_sets_the_exact_privilege_set', async () => {
    const { api, sent } = fakeApi({ 'RetrieveRolePrivilegesRole(': { RolePrivileges: [
      { PrivilegeId: 'P1', Depth: 'Local', PrivilegeName: 'prvReadAccount' },
      { PrivilegeId: 'P9', Depth: 'Global', PrivilegeName: 'prvReadSharePointData' }, // a default one that Dataverse keeps
    ] } });
    await new Applier(api, 'sol', 'bu').run([{
      op: 'create', kind: 'role', name: 'Clerk', description: 'd', member_inheritance: 'team_only',
      privileges: [{ id: 'p1', name: 'prvReadAccount', depth: 'business_unit', source: 'x' }],
    }]);
    assert.deepEqual(writes(sent), [
      ['POST', 'roles', { name: 'Clerk', 'businessunitid@odata.bind': 'businessunits(bu)', description: 'd', isinherited: 0 }],
      ['POST', 'AddSolutionComponent', {
        ComponentId: 'new-role', ComponentType: 20, SolutionUniqueName: 'sol', AddRequiredComponents: false,
        DoNotIncludeSubcomponents: false,
      }],
      ['POST', 'roles(new-role)/Microsoft.Dynamics.CRM.ReplacePrivilegesRole', {
        Privileges: [{ PrivilegeId: 'p1', Depth: 'Local', BusinessUnitId: 'bu' }],
      }],
      ['POST', 'roles(new-role)/Microsoft.Dynamics.CRM.RemovePrivilegeRole', {
        Privilege: { '@odata.type': 'Microsoft.Dynamics.CRM.privilege', privilegeid: 'p9' },
      }],
    ]);
    assert.equal(sent[0]?.headers['MSCRM.SolutionUniqueName'], 'sol');
  });

  test('the default privileges that a grant brings are removed, not the ones already there', async () => {
    const responses = { 'RetrieveRolePrivilegesRole(': { RolePrivileges: [{ PrivilegeId: 'P8', Depth: 'Global', PrivilegeName: 'prvOld' }] } };
    const { api, sent } = fakeApi(responses);
    const request = api.request.bind(api);
    api.request = (method, target, ...rest) => {
      if (target.endsWith('AddPrivilegesRole')) {
        for (const id of ['P1', 'P9']) responses['RetrieveRolePrivilegesRole('].RolePrivileges.push({ PrivilegeId: id, Depth: 'Global', PrivilegeName: id });
      }
      return request(method, target, ...rest);
    };
    await new Applier(api, 'sol', 'bu').run([on('grant', 'r', 'p1')]);
    assert.deepEqual(writes(sent).slice(1), [['POST', 'roles(r)/Microsoft.Dynamics.CRM.RemovePrivilegeRole', {
      Privilege: { '@odata.type': 'Microsoft.Dynamics.CRM.privilege', privilegeid: 'p9' },
    }]]);
  });

  test('test_grant_and_revoke_calls', async () => {
    const { api, sent } = fakeApi({ 'RetrieveRolePrivilegesRole(': { RolePrivileges: [] } });
    const applier = new Applier(api, 'sol', 'bu');
    await applier.run([on('grant', 'r', 'p1'), on('depth', 'r', 'p2', 'organization')]);
    await applier.run([on('revoke', 'r', 'p3')]);
    assert.deepEqual(writes(sent), [
      ['POST', 'roles(r)/Microsoft.Dynamics.CRM.AddPrivilegesRole', { Privileges: [
        { PrivilegeId: 'p1', Depth: 'Basic', BusinessUnitId: 'bu' }, { PrivilegeId: 'p2', Depth: 'Global', BusinessUnitId: 'bu' },
      ] }],
      ['POST', 'roles(r)/Microsoft.Dynamics.CRM.RemovePrivilegeRole', {
        Privilege: { '@odata.type': 'Microsoft.Dynamics.CRM.privilege', privilegeid: 'p3' },
      }],
    ]);
  });

  test('test_stale_plan_is_refused', async (t) => {
    cleanEnv(t);
    const model = sampleModel(t);
    const { connect, sent } = fakeApi({
      solutions: [{ solutionid: 'SOL', ismanaged: false }], businessunits: [{ businessunitid: 'BU' }], 'roles?': [],
      solutioncomponents: [], 'EntityDefinitions(': { Privileges: [] }, 'privileges?': [],
    });
    const file = path.join(model.root, 'plan.json');
    await capture(() => planCommand(tool, argsOf('plan', model.dir, '--out', file), connect));
    model.edit(MANAGER, 'name: Order Manager', 'name: Order Boss');
    const { code, out } = await capture(() => applyCommand(tool, argsOf('apply', model.dir, '--plan-file', file), connect));
    assert.equal(code, 1);
    includes(out, 'STATUS: stale-plan\nREASON: the model or the environment changed');
    assert.deepEqual(writes(sent), []);
  });
});

const ALL = { CanBeBasic: true, CanBeLocal: true, CanBeDeep: true, CanBeGlobal: true };
const ACCOUNT = [
  { PrivilegeType: 'Read', PrivilegeId: 'P1', Name: 'prvReadAccount', ...ALL },
  { PrivilegeType: 'Write', PrivilegeId: 'P2', Name: 'prvWriteAccount', ...ALL },
];
const RESPONSES = {
  solutions: [{ solutionid: 'SOL', ismanaged: false }],
  businessunits: [{ businessunitid: 'BU' }],
  'roles?': [{
    roleid: 'R1', name: 'Order Clerk', description: 'Clerks', isinherited: 1, ismanaged: false, iscustomizable: { Value: true },
  }],
  'RetrieveRolePrivilegesRole(RoleId=r1)': { RolePrivileges: [
    { PrivilegeId: 'P1', PrivilegeName: 'prvReadAccount', Depth: 'Global' },
    { PrivilegeId: 'P2', PrivilegeName: 'prvWriteAccount', Depth: 'Basic' },
    { PrivilegeId: 'P9', PrivilegeName: 'prvExportToExcel', Depth: 'Global' },
  ] },
  'EntityDefinitions?': [{ LogicalName: 'account', Privileges: ACCOUNT }],
  "EntityDefinitions(LogicalName='account')": { Privileges: ACCOUNT },
  'privileges?': [{ privilegeid: 'P9', name: 'prvExportToExcel', canbeglobal: true }],
  solutioncomponents: [{ objectid: 'R1' }],
};

describe('dvac-security TestAdopt', () => {
  let model: SampleModel;
  beforeEach((t) => {
    model = sampleModel(t);
    fs.rmSync(path.join(model.dir, 'roles'), { recursive: true });
  });
  const adopt = () => capture(() => exportCommand(argsOf('export', model.dir, 'order clerk'), fakeApi(RESPONSES).connect));

  test('test_adopted_file_plans_empty', async () => {
    const { code, out } = await adopt();
    assert.equal(code, 0, out);
    includes(out, 'STATUS: written');
    assert.deepEqual(loadYamlFile(inModel(model, CLERK)), json({
      name: 'Order Clerk', description: 'Clerks', member_inheritance: 'direct_and_team',
      tables: { account: { read: 'organization', write: 'user' } }, privileges: { prvExportToExcel: 'organization' },
    }));
    assert.deepEqual(validateModel(model.dir).errors, []);
    const adopted = loadModel(model.dir);
    const { actions, blocked } = diff(adopted, await readServer(fakeApi(RESPONSES).api, adopted));
    assert.deepEqual([actions, blocked], [[], []]);
  });

  test('test_refuses_to_overwrite', async () => {
    await adopt();
    await assert.rejects(adopt, /already described/);
  });
});
