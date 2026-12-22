import * as assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import { diff, doubleConfirmation } from '../../src/plugins/diff.ts';
import type { PluginDiff } from '../../src/plugins/diff.ts';
import { COMPONENT_TABLE, readUnit } from '../../src/plugins/server.ts';
import type { ServerState, ServerUnit, Unit } from '../../src/plugins/server.ts';
import { includes } from '../support.ts';
import {
  COMPONENT_TYPES, LEGACY_STEP, SOLUTION, assemblyOf, emptyServer, fakeApi, found, kinds, loadUnits, mirror, ops, packageOf, stepOf,
} from './support.ts';

const PACKAGE = 'prfx_Contoso.Crm.Plugins';
const SYNC = 'Legacy.Plugins.AccountAddressSync';
const API = 'prfx_crm_recalculateorder';

let units: [pack: Unit, assembly: Unit];
let state: ServerState;
let pack: ServerUnit;
let assembly: ServerUnit;
beforeEach(() => {
  units = loadUnits();
  state = mirror(units);
  pack = packageOf(state);
  assembly = assemblyOf(state);
});
const plan = (): PluginDiff => diff(units, state);
const refused = ({ blocked: [first] }: PluginDiff): unknown[] => [first?.kind, first?.field];

describe('dvac-plugins TestDiff', () => {
  test('test_identical_server_has_no_changes', () => {
    assert.deepEqual(plan(), { actions: [], blocked: [], unmanaged: [], notes: [] });
  });

  test('test_empty_server_creates_everything_in_order', () => {
    for (const u of units) u.id = null;
    const { actions, blocked } = diff(units, emptyServer(units));
    assert.deepEqual(blocked, []);
    assert.ok(actions.every((a) => a.op === 'create'));
    const created = actions.map((a) => a.kind);
    assert.deepEqual(created.slice(0, 2), ['package', 'assembly']);
    assert.equal(created.filter((k) => k === 'plugintype').length, 1); // the assembly only: a package brings its own types
    assert.ok(created.indexOf('customapi') < created.indexOf('step') && created.indexOf('step') < created.indexOf('image'));
    // The parameters of a new Custom API are created with it, not planned apart.
    assert.ok(!created.includes('request') && !created.includes('response'));
    const confirm = doubleConfirmation(actions);
    assert.ok(confirm.includes(`create package ${PACKAGE}`) && confirm.includes('create customapi prfx_crm_RecalculateOrder'));
  });

  test('test_yaml_without_id_records_it', () => {
    units[0].id = null;
    assert.deepEqual(ops(plan()), [['update', 'package', PACKAGE]]);
    assert.deepEqual(plan().actions[0]?.changes, { id: [null, pack.id] });
  });

  test('test_id_pointing_elsewhere_is_blocked', () => {
    units[0].id = '11111111-1111-1111-1111-111111111111';
    assert.equal(plan().blocked[0]?.field, 'id');
  });

  test('test_id_without_server_package_is_blocked', () => {
    Object.assign(pack, { id: null, assemblies: [], types: new Map(), steps: new Map(), custom_apis: new Map() });
    const { actions, blocked } = plan();
    assert.equal(blocked[0]?.field, 'id');
    assert.deepEqual(actions.filter((a) => a.unit === PACKAGE), []);
  });

  test('test_new_content_is_pushed', () => {
    pack.sha256 = 'b'.repeat(64);
    assert.deepEqual(ops(plan()), [['push', 'package', PACKAGE]]);
    assert.deepEqual(plan().actions[0]?.changes?.content, ['sha256:bbbbbbbbbbbb', 'sha256:aaaaaaaaaaaa']);
  });

  test('test_unreadable_content_falls_back_to_version', () => {
    pack.sha256 = null;
    const { actions, notes } = plan();
    assert.deepEqual(actions, []);
    includes(notes[0] ?? '', 'compared the package version');
    pack.version = '0.9.0';
    assert.deepEqual(ops(plan()), [['push', 'package', PACKAGE]]);
  });

  test('test_step_update_lists_before_after', () => {
    stepOf(assembly, SYNC).rank = 1;
    assert.deepEqual(ops(plan()), [['update', 'step', LEGACY_STEP]]);
    assert.deepEqual(plan().actions[0]?.changes, { rank: [1, 10] });
  });

  test('test_step_that_loses_its_table_is_blocked', () => {
    found(units[1].steps[0]).table = null;
    assert.deepEqual(plan().actions, []);
    assert.deepEqual(refused(plan()), ['step', 'table']);
  });

  test('test_message_compare_is_case_insensitive', () => {
    stepOf(assembly, SYNC).message = 'update';
    assert.deepEqual(plan().actions, []);
  });

  test('test_unmanaged_optional_fields_are_ignored', () => {
    stepOf(pack, 'Contoso.Crm.Plugins.OrderPreDelete').description = 'set in the portal';
    assert.deepEqual(plan().actions, []);
  });

  test('test_filtering_attributes_compare_as_sets', () => {
    stepOf(assembly, SYNC).filtering_attributes = ['address1_city'];
    assert.deepEqual(plan().actions[0]?.changes, { filtering_attributes: [['address1_city'], ['address1_city', 'address1_postalcode']] });
  });

  test('test_server_only_step_and_image_are_deleted_first', () => {
    pack.steps.set('old step', { ...structuredClone(stepOf(pack, 'Contoso.Crm.Plugins.OrderPreCreate')), id: 'old', name: 'Old step' });
    stepOf(pack, 'Contoso.Crm.Plugins.OrderPreDelete').images.set('postimage', {
      id: 'old-image', name: 'PostImage', alias: 'PostImage', type: 'post', attributes: ['x'], message_property: 'Target',
    });
    stepOf(assembly, SYNC).rank = 1;
    assert.deepEqual(kinds(plan()), [['delete', 'image'], ['delete', 'step'], ['update', 'step']]);
    assert.equal(doubleConfirmation(plan().actions).length, 2);
  });

  test('test_renamed_step_is_delete_plus_create', () => {
    found(units[1].steps[0]).name = 'Legacy - renamed';
    assert.deepEqual(kinds(plan()), [['delete', 'step'], ['create', 'step'], ['create', 'image']]);
  });

  test('test_image_update', () => {
    found(stepOf(assembly, SYNC).images.get('preimage')).attributes = ['address1_city'];
    assert.deepEqual(ops(plan()), [['update', 'image', `${LEGACY_STEP} / PreImage`]]);
  });

  test('test_custom_api_immutable_field_is_blocked', () => {
    found(pack.custom_apis.get(API)).is_function = true;
    assert.deepEqual(refused(plan()), ['customapi', 'is_function']);
  });

  test('test_custom_api_display_name_is_updated', () => {
    found(pack.custom_apis.get(API)).display_name = 'Old';
    assert.deepEqual(plan().actions[0]?.changes, { display_name: ['Old', 'Recalculate order'] });
  });

  test('test_parameter_rules', () => {
    const { request } = found(pack.custom_apis.get(API));
    found(request.get('reason')).type = 'integer';
    request.set('legacy', {
      id: 'x', uniquename: 'Legacy', type: 'string', table: null, optional: true, name: '', display_name: '', description: '',
    });
    assert.deepEqual(refused(plan()), ['request', 'type']);
    assert.equal(plan().unmanaged[0]?.name, 'prfx_crm_RecalculateOrder.Legacy');
  });

  test('test_other_custom_apis_of_the_package_are_unmanaged', () => {
    pack.scope_apis.push('prfx_crm_Legacy');
    assert.equal(plan().unmanaged[0]?.kind, 'customapi');
  });

  test('test_missing_type_in_package_is_blocked_unless_pushed', () => {
    pack.types.delete('Contoso.Crm.Plugins.OrderPreCreate');
    assert.equal(plan().blocked[0]?.kind, 'plugintype');
    pack.sha256 = 'b'.repeat(64);
    assert.deepEqual(plan().blocked, []);
    assert.deepEqual(ops(plan()), [['push', 'package', PACKAGE]]);
  });

  test('test_missing_type_in_assembly_is_created', () => {
    assembly.types.delete(SYNC);
    assert.deepEqual(ops(plan()), [['create', 'plugintype', SYNC]]);
  });
});

/** Dataverse registers a step of stage 30 for every Custom API that has a plug-in type. It belongs
 * to the API: it is never planned, so what was just applied gives an empty plan. */
describe('dvac-plugins TestCustomApiImplementationStep', () => {
  const step = (id: string, name: string, stage: number): object => ({
    sdkmessageprocessingstepid: id, name, stage, mode: 0, rank: 1, statecode: 0,
    _eventhandler_value: pack.types.get('Contoso.Crm.Plugins.RecalculateOrderApi'),
    sdkmessageid: { name: 'prfx_crm_RecalculateOrder' }, sdkmessagefilterid: { primaryobjecttypecode: 'prfx_crm_order' },
  });
  const implementation = (): object => step('s30', "CustomApi 'prfx_crm_RecalculateOrder' implementation", 30);
  const readSteps = async (...steps: object[]): Promise<void> => {
    const read = await readUnit(fakeApi({
      pluginpackages: [{ pluginpackageid: 'p1', uniquename: 'prfx_X', version: '1.0.0' }],
      pluginassemblies: [{ pluginassemblyid: 'a1', name: 'X' }],
      plugintypes: [...pack.types].map(([typename, plugintypeid]) => ({ plugintypeid, typename })),
      sdkmessageprocessingstepimages: [], sdkmessageprocessingsteps: steps,
      customapis: [{ customapiid: 'c1', uniquename: 'prfx_crm_RecalculateOrder', bindingtype: 1 }],
    }), units[0]);
    for (const [key, found] of read.steps) pack.steps.set(key, found);
  };

  test('test_implementation_step_gives_an_empty_plan', async () => {
    await readSteps(implementation());
    assert.deepEqual(plan(), { actions: [], blocked: [], unmanaged: [], notes: [] });
  });

  test('test_undeclared_user_step_on_the_same_type_is_still_deleted', async () => {
    await readSteps(implementation(), step('s40', 'Stray', 40));
    assert.deepEqual(ops(plan()), [['delete', 'step', 'Stray']]);
  });
});

/** The Plugin Registration Tool names the steps `<type>: <message> of <table>`: those that differ
 * only by stage share a name. They are blocked, never taken for one. */
describe('dvac-plugins TestDuplicateNames', () => {
  test('test_read_keeps_the_clash_visible', async () => {
    const name = 'X.Handler: Update of account';
    const steps = [['s1', 20], ['s2', 40]].map(([id, stage]) => ({
      sdkmessageprocessingstepid: id, name, stage, mode: 0, rank: 1, filteringattributes: 'name', statecode: 0, _eventhandler_value: 't1',
      sdkmessageid: { name: 'Update' }, sdkmessagefilterid: { primaryobjecttypecode: 'account' },
    }));
    const images = ['i1', 'i2'].map((id) => ({
      sdkmessageprocessingstepimageid: id, name: 'PreImage', entityalias: 'PreImage', imagetype: 0, attributes: 'name',
      messagepropertyname: 'Target', _sdkmessageprocessingstepid_value: 's1',
    }));
    const read = await readUnit(fakeApi({
      pluginpackages: [{ pluginpackageid: 'p1', uniquename: 'prfx_X', version: '1.0.0' }],
      pluginassemblies: [{ pluginassemblyid: 'a1', name: 'X' }], plugintypes: [{ plugintypeid: 't1', typename: 'X.Handler' }],
      sdkmessageprocessingstepimages: images, sdkmessageprocessingsteps: steps,
    }), { kind: 'package', name: 'prfx_X', custom_apis: new Map() });
    assert.deepEqual([read.steps.size, read.duplicate_steps], [1, [name]]);
    assert.deepEqual(read.steps.get(name.toLowerCase())?.duplicate_images, ['PreImage']);
  });

  test('test_duplicate_step_is_blocked_and_never_touched', () => {
    const step = stepOf(assembly, SYNC);
    assembly.duplicate_steps = [LEGACY_STEP, 'Orphan'];
    step.rank = 1; // it would be an update
    assembly.steps.set('orphan', { ...step, id: 'o1', name: 'Orphan' }); // it would be a deletion
    assert.deepEqual(plan().actions, []);
    assert.deepEqual(plan().blocked.map((b) => b.name).sort(), [LEGACY_STEP, 'Orphan']);
  });

  test('test_duplicate_image_is_blocked', () => {
    const step = stepOf(assembly, SYNC);
    step.duplicate_images = ['PreImage'];
    found(step.images.get('preimage')).attributes = ['address1_city']; // it would be an update
    assert.deepEqual(plan().actions, []);
    assert.equal(plan().blocked[0]?.name, `${LEGACY_STEP} / PreImage`);
  });
});

describe('dvac-plugins TestSolutionMembership', () => {
  let members: Set<string>;
  let ids: Record<string, string>;
  beforeEach(() => {
    ({ members } = found(state.solutions.get(SOLUTION)));
    const api = found(pack.custom_apis.get(API));
    ids = {
      package: found(pack.id), assembly: found(pack.assemblies[0]).id, step: found([...pack.steps.values()].find((s) => s.images.size)).id,
      customapi: api.id, request: found(api.request.get('reason')).id, response: found(api.response.get('total')).id,
    };
  });

  test('test_every_component_kind_is_added_to_the_solution', () => {
    for (const id of Object.values(ids)) members.delete(id);
    const { actions } = plan();
    assert.deepEqual(actions.map((a) => a.kind), ['package', 'customapi', 'request', 'response', 'step']);
    for (const { kind, changes, component, id } of actions) {
      assert.deepEqual(changes, { solution: ['absent', SOLUTION] });
      assert.deepEqual([component, id], [COMPONENT_TYPES[kind as keyof typeof COMPONENT_TYPES], ids[kind]]);
    }
  });

  /** A step image is not a solution component: it travels with its step. */
  test('test_step_image_is_never_added', () => {
    assert.deepEqual(plan().actions, []);
    assert.ok(!('image' in COMPONENT_TABLE));
  });

  /** Dataverse refuses it (0x8004023b): the package carries its assemblies. */
  test('test_package_assembly_is_never_added', () => {
    members.delete(found(ids.assembly));
    assert.deepEqual(plan().actions, []);
  });

  test('test_standalone_assembly_is_added', () => {
    members.delete(found(assembly.id));
    assert.deepEqual(ops(plan()), [['update', 'assembly', 'Legacy.Plugins']]);
    const [action] = plan().actions;
    assert.deepEqual([action?.component, action?.id], [91, assembly.id]);
  });

  test('test_membership_runs_after_other_changes', () => {
    members.delete(found(ids.package));
    stepOf(assembly, SYNC).rank = 1;
    assert.deepEqual(
      plan().actions.map((a) => [a.op, a.kind, a.component !== undefined]), [['update', 'step', false], ['update', 'package', true]],
    );
  });

  test('test_unknown_component_type_is_a_note', () => {
    state.componentTypes.customapi = null;
    members.delete(found(ids.customapi));
    assert.deepEqual(plan().actions, []);
    includes(plan().notes[0] ?? '', 'customapi');
  });
});
