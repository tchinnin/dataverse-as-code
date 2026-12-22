import * as assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import { item } from '../../src/core/python.ts';
import type { Dict } from '../../src/core/python.ts';
import { diff, doubleConfirmation } from '../../src/security/diff.ts';
import type { Action } from '../../src/security/diff.ts';
import type { Model } from '../../src/security/model.ts';
import { readServer } from '../../src/security/server.ts';
import { includes, json } from '../support.ts';
import { ORG_ONLY, fakeApi, loadSamples, serverFor, serverRole, specOf, tablePrivileges } from './support.ts';

let model: Model;
beforeEach(() => { model = loadSamples(); });

const ops = (actions: readonly Action[]): string[][] => actions.map((a) => [a.op, 'role' in a ? a.role : a.name, a.name]);
const accountOf = (m: Model): Dict => item(item(specOf(m), 'tables'), 'account') as Dict;

describe('dvac-security TestDiff', () => {
  test('test_new_roles_are_created_with_their_full_privilege_set', () => {
    const { actions } = diff(model, serverFor(model));
    assert.deepEqual(actions.map((a) => a.op), ['create', 'create']);
    const clerk = actions.find((a) => a.name === 'Order Clerk');
    assert.ok(clerk?.op === 'create');
    assert.equal(clerk.privileges.length, 9);
    assert.deepEqual(clerk.privileges.find((p) => p.id === 'id-prvreadaccount'), {
      id: 'id-prvreadaccount', name: 'prvReadaccount', depth: 'organization', source: 'account.read',
    });
    assert.deepEqual([clerk.description, clerk.member_inheritance], [
      'Creates and follows up the orders of their business unit.', 'direct_and_team',
    ]);
  });

  test('test_mirror_is_empty', () => {
    assert.deepEqual(diff(model, serverFor(model, true)), { actions: [], blocked: [], unmanaged: [] });
  });

  test('test_grant_depth_and_revoke', () => {
    const server = serverFor(model, true);
    const { privileges } = serverRole(server);
    privileges.delete('id-prvreadaccount'); // → grant
    privileges.set('id-prvwriteprfx_crm_order', { name: 'prvWriteprfx_crm_order', depth: 'organization' }); // → depth
    privileges.set('id-prvdeleteaccount', { name: 'prvDeleteAccount', depth: 'user' }); // → revoke
    const { actions } = diff(model, server);
    assert.deepEqual(ops(actions), [
      ['grant', 'Order Clerk', 'prvReadaccount'], ['depth', 'Order Clerk', 'prvWriteprfx_crm_order'],
      ['revoke', 'Order Clerk', 'prvDeleteAccount'],
    ]);
    assert.ok(actions[1]?.op === 'depth');
    assert.deepEqual(actions[1].changes, { depth: ['organization', 'user'] });
    assert.deepEqual(doubleConfirmation(actions), ['revoke Order Clerk: prvDeleteAccount (was user)']);
  });

  test('test_none_level_means_no_access', () => {
    const server = serverFor(model, true);
    accountOf(model).set('read', 'none');
    assert.deepEqual(ops(diff(model, server).actions), [['revoke', 'Order Clerk', 'prvReadaccount']]);
  });

  test('test_role_update_and_solution_membership', () => {
    const server = serverFor(model, true);
    const clerk = serverRole(server);
    Object.assign(clerk, { description: 'old', member_inheritance: 'team_only' });
    server.solutionRoles.delete(clerk.id);
    const [update] = diff(model, server).actions;
    assert.ok(update?.op === 'update');
    assert.deepEqual(update.changes, {
      description: ['old', 'Creates and follows up the orders of their business unit.'],
      member_inheritance: ['team_only', 'direct_and_team'],
      solution: ['absent', 'prfx_crm_Core'],
    });
  });

  test('test_unmanaged_attributes_are_left_alone', () => {
    const server = serverFor(model, true);
    serverRole(server, 'order manager').member_inheritance = 'team_only'; // not in the file → not managed
    assert.deepEqual(diff(model, server).actions, []);
  });

  test('test_unknown_table_and_privilege_are_blocked', () => {
    const server = serverFor(model);
    server.tables.set('account', null);
    server.named.delete('prvbulkdelete');
    assert.deepEqual(diff(model, server).blocked.map((b) => [b.role, b.name, b.reason]), [
      ['Order Clerk', 'account', 'table not found in the environment'],
      ['Order Manager', 'prvBulkDelete', 'privilege not found in the environment'],
    ]);
  });

  test('test_level_not_supported_is_blocked', () => {
    const server = serverFor(model);
    server.tables.set('account', tablePrivileges('account', { levels: ORG_ONLY }));
    accountOf(model).set('read', 'user');
    includes(diff(model, server).blocked[0]?.reason ?? '', "does not accept level 'user' (allowed: organization)");
  });

  test('test_missing_verb_on_table_is_blocked', () => {
    const server = serverFor(model);
    server.tables.set('prfx_crm_order', tablePrivileges('prfx_crm_order', { verbs: ['create', 'read', 'write'] }));
    assert.ok(diff(model, server).blocked.some((b) => b.reason.includes('has no append privilege')));
  });

  test('test_same_privilege_declared_twice_is_blocked', () => {
    const server = serverFor(model);
    (item(specOf(model), 'privileges') as Dict).set('prvReadaccount', 'organization');
    server.named.set('prvreadaccount', { id: 'id-prvreadaccount', name: 'prvReadaccount', levels: ORG_ONLY });
    includes(diff(model, server).blocked[0]?.reason ?? '', 'already granted by account.read');
  });

  test('test_managed_role_is_blocked', () => {
    const server = serverFor(model, true);
    serverRole(server).managed = true;
    const { actions, blocked } = diff(model, server);
    assert.deepEqual(actions, []);
    includes(blocked[0]?.reason ?? '', 'managed');
  });

  test('test_duplicate_server_names_are_blocked', () => {
    const server = serverFor(model, true);
    const clerk = serverRole(server);
    server.roles.set('order clerk', [clerk, { ...clerk, id: 'role-twin' }]);
    includes(diff(model, server).blocked[0]?.reason ?? '', '2 roles have this name');
  });

  test('test_solution_roles_outside_the_model_are_unmanaged', () => {
    const server = serverFor(model, true);
    server.roles.set('auditor', [{ ...serverRole(server), id: 'role-x', name: 'Auditor', privileges: null }]);
    server.solutionRoles.add('role-x');
    const { actions, unmanaged } = diff(model, server);
    assert.deepEqual([actions, unmanaged], [[], [{ kind: 'role', name: 'Auditor' }]]);
  });
});

describe('dvac-security TestReadServer', () => {
  test('test_normalises_roles_privileges_and_levels', async () => {
    const clerk: Model = {
      meta: json({ solution: 's' }),
      roles: [{ file: 'r', spec: json({
        name: 'Clerk', tables: { account: { read: 'organization' } }, privileges: { prvExportToExcel: 'organization' },
      }) }],
    };
    const { api } = fakeApi({
      solutions: [{ solutionid: 'SOL', ismanaged: false }],
      businessunits: [{ businessunitid: 'BU' }],
      'roles?': [{
        roleid: 'R1', name: 'Clerk ', description: null, isinherited: 0, ismanaged: false, iscustomizable: { Value: true },
      }],
      solutioncomponents: [{ objectid: 'R1' }],
      'RetrieveRolePrivilegesRole(RoleId=r1)': { RolePrivileges: [
        { PrivilegeId: 'P1', PrivilegeName: 'prvReadAccount', Depth: 'Local' },
        { PrivilegeId: 'P2', PrivilegeName: 'prvWriteAccount', Depth: 3 },
        {
          PrivilegeId: 'P3', PrivilegeName: 'prvReadContact', Depth: 'Global',
          RecordFilterId: '11111111-1111-1111-1111-111111111111',
        },
      ] },
      "EntityDefinitions(LogicalName='account')": { Privileges: [{
        PrivilegeType: 'Read', PrivilegeId: 'P1', Name: 'prvReadAccount', CanBeBasic: true, CanBeLocal: true, CanBeDeep: false,
        CanBeGlobal: true,
      }] },
      'privileges?': [{
        privilegeid: 'P9', name: 'prvExportToExcel', canbebasic: false, canbelocal: false, canbedeep: false, canbeglobal: true,
      }],
    });
    const server = await readServer(api, clerk);
    const role = serverRole(server, 'clerk');
    assert.deepEqual([role.id, role.member_inheritance, role.privileges], ['r1', 'team_only', new Map([
      ['p1', { name: 'prvReadAccount', depth: 'business_unit' }], ['p2', { name: 'prvWriteAccount', depth: 'organization' }],
    ])]);
    assert.deepEqual(server.solutionRoles, new Set(['r1']));
    assert.deepEqual(server.tables.get('account')?.get('Read')?.levels, ['user', 'business_unit', 'organization']);
    assert.deepEqual(server.named.get('prvexporttoexcel')?.levels, ['organization']);
    assert.deepEqual(diff(clerk, server).actions.map((a) => [a.op, a.name]), [
      ['grant', 'prvExportToExcel'], ['depth', 'prvReadAccount'], ['revoke', 'prvWriteAccount'],
    ]);
  });
});
