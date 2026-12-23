import * as assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import { dict } from '../../src/core/python.ts';
import type { Dict } from '../../src/core/python.ts';
import { Applier } from '../../src/metadata/apply.ts';
import { expandCascade } from '../../src/metadata/cascade.ts';
import { diff, doubleConfirmation } from '../../src/metadata/diff.ts';
import { desiredColumn } from '../../src/metadata/model.ts';
import type { Model } from '../../src/metadata/model.ts';
import { emptyState } from '../../src/metadata/server.ts';
import type { ServerState } from '../../src/metadata/server.ts';
import {
  columnOf, columnsOf, fakeApplyApi, label, loadSamples, mirrorServer, serverColumn, serverTable, tableOf,
} from './support.ts';

let model: Model;
let server: ServerState;
beforeEach(() => {
  model = loadSamples();
  server = mirrorServer(model);
});
const changes = (): unknown[] => diff(model, server).actions.map((a) => [a.name, a.changes]);

describe('dvac-metadata TestDiff', () => {
  test('test_empty_server_creates_everything', () => {
    const empty = { ...emptyState(), components: server.components };
    const account = serverTable(server, 'account');
    empty.tables.set('account', { ...account, columns: new Map() });
    const plan = diff(model, empty);
    const kinds = plan.actions.map((a) => a.kind);
    assert.ok(plan.actions.every((a) => a.op === 'create'));
    const phases = ['choice', 'option', 'table', 'status', 'column', 'lookup', 'target', 'n:n', 'formula', 'key'];
    assert.deepEqual(kinds, [...kinds].sort((a, b) => phases.indexOf(a) - phases.indexOf(b)));
    assert.equal(kinds.filter((k) => k === 'choice').length, 3);
    assert.equal(kinds.filter((k) => k === 'table').length, 2);
    assert.ok(kinds.includes('lookup'));
    assert.deepEqual(plan.blocked, []);
  });

  test('a change to a managed table or column is blocked, a new column is not', () => {
    const table = serverTable(server);
    table.managed = true;
    table.managedColumns = new Set(['prfx_amount']);
    table.label = label('Old');
    serverColumn(server, 'prfx_amount').set('label', label('Old'));
    serverColumn(server, 'prfx_statuscode').set('label', label('Old'));
    table.columns.delete('prfx_customerid');
    const plan = diff(model, server);
    assert.deepEqual(plan.blocked.map((b) => [b.kind, b.name, b.field]), [
      ['table', 'prfx_crm_Order', 'managed'], ['column', 'prfx_crm_Order.prfx_Amount', 'managed'],
    ]);
    assert.deepEqual(plan.actions.map((a) => [a.op, a.name]), [['update', 'prfx_StatusCode'], ['create', 'prfx_CustomerId']]);
  });

  test('test_identical_server_has_no_changes', () => {
    assert.deepEqual(diff(model, server), { actions: [], blocked: [], unmanaged: [] });
  });

  test('test_label_change_is_an_update_with_before_after', () => {
    serverColumn(server, 'prfx_amount').set('label', 'Total');
    const { actions } = diff(model, server);
    assert.equal(actions.length, 1);
    assert.deepEqual([actions[0]?.op, actions[0]?.kind, actions[0]?.name], ['update', 'column', 'prfx_Amount']);
    assert.deepEqual(actions[0]?.changes, { label: [label('Total'), label('Amount')] });
  });

  test('test_new_option_is_created', () => {
    server.choices.get('prfx_crm_choice_orderstatus')?.options.delete(100000003);
    const { actions } = diff(model, server);
    assert.deepEqual(actions.map((a) => [a.op, a.kind, a.value]), [['create', 'option', 100000003]]);
  });

  test('test_type_change_is_blocked', () => {
    serverColumn(server, 'prfx_amount').set('type', 'integer');
    const plan = diff(model, server);
    assert.deepEqual(plan.actions, []);
    assert.equal(plan.blocked[0]?.field, 'type');
  });

  test('test_ownership_change_is_blocked', () => {
    serverTable(server).ownership = 'org';
    assert.equal(diff(model, server).blocked[0]?.field, 'ownership');
  });

  test('test_server_only_components_are_unmanaged', () => {
    serverTable(server).unmanagedColumns.push({ name: 'prfx_legacy', type: 'StringType' });
    server.choices.get('prfx_crm_choice_orderstatus')?.options.set(100000099, 'Old');
    server.scopeTables.push('prfx_crm_legacytable');
    const plan = diff(model, server);
    assert.deepEqual(plan.actions, []);
    assert.deepEqual(plan.unmanaged.map((u) => u.kind).sort(), ['column', 'option', 'table']);
  });

  test('test_cascade_change_updates_relationship', () => {
    serverColumn(server, 'prfx_customerid').set('targets', new Map([['prfx_crm_customer', expandCascade('referential')]]));
    const [action] = diff(model, server).actions;
    assert.equal(action?.kind, 'lookup');
    assert.deepEqual(action.changes, { 'cascade.delete': ['removelink', 'restrict'] });
  });

  test('test_mapping_equal_to_preset_has_no_changes', () => {
    columnOf(model, 'prfx_CustomerId').set('cascade', dict({ delete: 'restrict', assign: 'none' }));
    assert.deepEqual(diff(model, server).actions, []);
  });

  test('test_custom_cascade_changes_only_differing_actions', () => {
    columnOf(model, 'prfx_CustomerId').set('cascade', dict({ delete: 'restrict', share: 'active', unshare: 'active' }));
    assert.deepEqual(diff(model, server).actions.map((a) => [a.kind, a.changes]), [
      ['lookup', { 'cascade.share': ['none', 'active'], 'cascade.unshare': ['none', 'active'] }],
    ]);
  });

  test('test_create_lookup_shows_cascade_label', () => {
    columnOf(model, 'prfx_CustomerId').set('cascade', dict({ delete: 'removelink', reparent: 'userowned' }));
    serverTable(server).columns.delete('prfx_customerid');
    const detail = diff(model, server).actions[0]?.detail ?? '';
    assert.ok(detail.includes('(cascade {delete: removelink, reparent: userowned})'), detail);
  });

  test('test_missing_solution_membership_is_an_update', () => {
    server.components.delete('t-prfx_crm_order');
    assert.deepEqual(diff(model, server).actions[0]?.changes, { solution: ['absent', 'present'] });
  });

  test('test_datetime_behavior_only_from_userlocal', () => {
    serverColumn(server, 'prfx_orderedon').set('behavior', 'dateonly');
    assert.equal(diff(model, server).blocked[0]?.field, 'behavior');
  });
});

describe('dvac-metadata TestColumnOptions', () => {
  test('test_boolean_labels_diff', () => {
    columnOf(model, 'prfx_HasPriority').set('true_label', 'Urgent');
    serverColumn(server, 'prfx_haspriority').set('true_label', 'Yes');
    assert.deepEqual(changes(), [['prfx_HasPriority', { true_label: [label('Yes'), label('Urgent')] }]]);
  });

  test('test_display_diff', () => {
    columnOf(model, 'prfx_OrderedOn').set('display', 'date');
    serverColumn(server, 'prfx_orderedon').set('display', 'datetime');
    assert.deepEqual(changes(), [['prfx_OrderedOn', { display: ['datetime', 'date'] }]]);
  });

  test('test_primary_image_only_set_when_declared', () => {
    const photo = dict({ label: 'Photo', type: 'image', primary_image: true });
    columnsOf(model).set('prfx_Photo', photo);
    serverTable(server).columns.set('prfx_photo', desiredColumn(photo).set('primary_image', false));
    assert.deepEqual(changes(), [['prfx_Photo', { primary_image: [false, true] }]]);
    photo.delete('primary_image');
    assert.deepEqual(changes(), []);
  });

  test('test_payload', async () => {
    const applier = new Applier(fakeApplyApi().api, model);
    const payload = (name: string, col: Dict): Promise<any> => applier.attributePayload(name, col);
    const money = await payload(
      'prfx_Price', dict({ label: 'Price', type: 'money', precision_source: 'fixed', precision: 2 }),
    );
    assert.deepEqual([money.PrecisionSource, money.Precision], [0, 2]);
    assert.equal((await payload('prfx_Cost', dict({ label: 'Cost', type: 'money' }))).PrecisionSource, 2);
    const flag = await payload('prfx_IsUrgent', dict({ label: 'Urgent', type: 'boolean', true_label: 'Urgent' }));
    assert.equal(flag.OptionSet.TrueOption.Label.LocalizedLabels[0].Label, 'Urgent');
    const when = await payload(
      'prfx_DueOn', dict({ label: 'Due', type: 'datetime', behavior: 'timezoneindependent', display: 'date' }),
    );
    assert.deepEqual([when.Format, when.DateTimeBehavior.Value], ['DateOnly', 'TimeZoneIndependent']);
    assert.equal((await payload('prfx_Photo', dict({ label: 'Photo', type: 'image', primary_image: true }))).IsPrimaryImage, true);
  });

  test('test_boolean_label_update_uses_update_option_value', async () => {
    const { api, calls } = fakeApplyApi({ get: () => dict({ MetadataId: 'm1' }) });
    await new Applier(api, model).run({
      op: 'update', kind: 'column', table: 'prfx_crm_Order', name: 'prfx_HasPriority', type: 'boolean',
      changes: { false_label: ['No', 'Normal'] },
    });
    assert.deepEqual(calls.map((c) => [c.method, c.path]), [['POST', 'UpdateOptionValue']]);
    assert.equal(calls[0]?.body?.get('Value'), 0);
  });
});

describe('dvac-metadata TestDoubleConfirmation', () => {
  test('test_org_table_and_cascade_delete', () => {
    tableOf(model).set('ownership', 'org');
    columnOf(model, 'prfx_CustomerId').set('cascade', 'parental');
    const actions = [
      { op: 'create', kind: 'table', name: 'prfx_crm_Order' },
      { op: 'create', kind: 'lookup', name: 'prfx_CustomerId', table: 'prfx_crm_Order' },
    ] as const;
    assert.deepEqual(doubleConfirmation(actions, model), [
      'create organization-owned table prfx_crm_Order (ownership is permanent)',
      'lookup prfx_crm_Order.prfx_CustomerId deletes child rows with the parent (cascade delete)',
    ]);
  });
});
