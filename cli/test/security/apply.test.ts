import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { beforeEach, describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { checkSolution } from '../../src/core/api.ts';
import { parseArgs } from '../../src/core/args.ts';
import { devEnvironment } from '../../src/core/env.ts';
import { GuardError } from '../../src/core/errors.ts';
import { loadYamlFile } from '../../src/core/model.ts';
import { applyCommand, planCommand } from '../../src/core/reconcile.ts';
import { adoptCommand } from '../../src/security/adopt.ts';
import { Applier, batches } from '../../src/security/apply.ts';
import { security, tool } from '../../src/security/commands.ts';
import { diff } from '../../src/security/diff.ts';
import type { Action } from '../../src/security/diff.ts';
import { loadModel } from '../../src/security/model.ts';
import { readServer } from '../../src/security/server.ts';
import { validateModel } from '../../src/security/validate.ts';
import { capture, cleanEnv, includes, json, tempDir } from '../support.ts';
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
    const { api, sent } = fakeApi();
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
    ]);
    assert.equal(sent[0]?.headers['MSCRM.SolutionUniqueName'], 'sol');
  });

  test('test_grant_and_revoke_calls', async () => {
    const { api, sent } = fakeApi();
    const applier = new Applier(api, 'sol', 'bu');
    await applier.run([on('grant', 'r', 'p1'), on('depth', 'r', 'p2', 'organization')]);
    await applier.run([on('revoke', 'r', 'p3')]);
    assert.deepEqual(writes(sent), [
      ['POST', 'roles(r)/Microsoft.Dynamics.CRM.AddPrivilegesRole', { Privileges: [
        { PrivilegeId: 'p1', Depth: 'Basic', BusinessUnitId: 'bu' }, { PrivilegeId: 'p2', Depth: 'Global', BusinessUnitId: 'bu' },
      ] }],
      ['POST', 'roles(r)/Microsoft.Dynamics.CRM.RemovePrivilegeRole', { PrivilegeId: 'p3' }],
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

describe('dvac-security TestDevGuard', () => {
  let root: string;
  beforeEach((t) => {
    root = tempDir(t as TestContext);
    cleanEnv(t as TestContext);
  });
  const write = (name: string, text: string): void => { fs.writeFileSync(path.join(root, name), text); };
  const refuses = (message: RegExp): void => {
    assert.throws(() => devEnvironment(root), (error) => error instanceof GuardError && message.test(error.message));
  };

  test('test_stage_must_be_dev', () => {
    write('.env.dev', 'ENVIRONMENT_STAGE=uat\nDATAVERSE_URL=https://a.crm4.dynamics.com\n');
    refuses(/stage 'dev'/);
  });

  test('test_same_url_as_uat', () => {
    write('.env.dev', 'ENVIRONMENT_STAGE=dev\nDATAVERSE_URL=https://a.crm4.dynamics.com\n');
    write('.env.uat', 'ENVIRONMENT_STAGE=uat\nDATAVERSE_URL=https://a.crm4.dynamics.com/\n');
    refuses(/\.env\.uat/);
  });

  test('test_managed_solution_is_refused', async () => {
    const { api } = fakeApi({ solutions: [{ solutionid: 's1', uniquename: 'x', ismanaged: true }] });
    await assert.rejects(() => checkSolution(api, 'x'), (error) => error instanceof GuardError && /MANAGED.* Changes are only allowed/.test(error.message));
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
  const adopt = () => capture(() => adoptCommand(argsOf('adopt', model.dir, 'order clerk'), fakeApi(RESPONSES).connect));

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
