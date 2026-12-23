/** Existing tables, local Choices, status reasons, lookups with several targets, and what dvac doesn't manage. */
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { beforeEach, describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { diff } from '../../src/metadata/diff.ts';
import type { Model } from '../../src/metadata/model.ts';
import { LOCAL_CHOICE } from '../../src/metadata/model.ts';
import { normaliseColumn, setTargets } from '../../src/metadata/server.ts';
import type { ServerState } from '../../src/metadata/server.ts';
import { validateModel } from '../../src/metadata/validate.ts';
import { ACCOUNT, ORDER, SOLUTION_FIXTURE, SampleModel, copyDir, dvac, editFile, includes, json } from '../support.ts';
import { label, loadSamples, mirrorServer, serverColumn, serverTable } from './support.ts';

describe('validation of what the format describes', () => {
  let model: SampleModel;
  beforeEach((t) => { model = new SampleModel(t as TestContext); });
  const errors = (): string => validateModel(model.dir).errors.join('\n');

  test('an existing table holds only columns, keys and status reasons', () => {
    assert.equal(errors(), '');
    model.edit(ACCOUNT, 'existing: true', 'existing: true\nlabel: Account\nauditing: true');
    includes(errors(), "'label' does not apply to an existing table");
    includes(errors(), "'auditing' does not apply to an existing table");
  });

  test('a table without the prefix must say that it exists', () => {
    model.edit(ACCOUNT, 'existing: true ', 'label: Account ');
    includes(errors(), "add 'existing: true'");
  });

  test('a table of the publisher is not an existing one', () => {
    model.edit(ORDER, 'key: prfx_crm_Order', 'key: prfx_crm_Order\nexisting: true');
    includes(errors(), "'existing: true' is for a table without the publisher prefix");
  });

  test('columns of an existing table have the prefix, and none is primary', () => {
    model.edit(ACCOUNT, 'prfx_LoyaltyTier:\n', 'LoyaltyTier:\n');
    includes(errors(), 'LoyaltyTier');
    model.reset();
    model.edit(ACCOUNT, 'type: text', 'type: text\n    primary: true');
    includes(errors(), 'an existing table already has its primary column');
  });

  test('a Choice is global or local, never both', () => {
    model.edit(ACCOUNT, '    type: choice\n', '    type: choice\n    choice: prfx_crm_choice_Industry\n');
    includes(errors(), "takes either 'choice' (a global Choice) or 'options' (a local one)");
    model.reset();
    model.edit(ACCOUNT, '    type: choice\n', '    type: choice\n    default: 5\n');
    includes(errors(), 'default 5 is not one of its options');
    model.reset();
    model.edit(ACCOUNT, 'value: 100000001', 'value: 100000000');
    includes(errors(), 'duplicate option value 100000000');
  });

  test('status reasons belong to a status of the table', () => {
    model.edit(ORDER, 'state: active}', 'state: 3}');
    includes(errors(), 'state 3 does not exist');
    model.edit(ORDER, 'state: 3}', 'state: closed}');
    includes(errors(), 'is not valid under any of the given schemas');
  });

  test('targets are tables of the model, listed once, with one parental relationship at most', () => {
    model.edit(ORDER, 'target: [Account, prfx_crm_Customer]', 'target: [Account, account]');
    includes(errors(), 'the same target is listed twice');
    model.edit(ORDER, 'target: [Account, account]', 'target: [Account, prfx_crm_Nope]');
    includes(errors(), "'target: prfx_crm_Nope' is not a table of the model");
    model.edit(ORDER, 'target: [Account, prfx_crm_Nope]', 'target: [{table: Account, cascade: parental}, {table: prfx_crm_Customer, cascade: parental}]');
    includes(errors(), 'a table can have only one parental relationship');
  });
});

describe('plan of what the format describes', () => {
  let model: Model;
  let server: ServerState;
  beforeEach(() => {
    model = loadSamples();
    server = mirrorServer(model);
  });

  test('an existing table is never created nor changed', () => {
    const account = serverTable(server, 'account');
    account.ownership = 'org';
    account.label = label('Company');
    assert.deepEqual(diff(model, server), { actions: [], blocked: [], unmanaged: [] });
    server.tables.delete('account');
    const { actions, blocked } = diff(model, server);
    assert.deepEqual([actions, blocked.map((b) => [b.name, b.field])], [[], [['Account', 'existing']]]);
  });

  test('a column outside the solution is added to it, unless its whole table is in', () => {
    const account = serverTable(server, 'account');
    account.columns.get('prfx_loyaltytier')?.set('metadata_id', 'C1');
    assert.deepEqual(diff(model, server).actions.map((a) => [a.op, a.name, a.solution_component]), [['update', 'prfx_LoyaltyTier', 2]]);
    server.wholeTables = new Set(['t-account']);
    assert.deepEqual(diff(model, server).actions, []);
  });

  test('a new color is an update', () => {
    server.choices.get('prfx_crm_choice_orderstatus')?.colors?.set(100000000, '#000000');
    assert.deepEqual(diff(model, server).actions.map((a) => a.changes), [{ color: ['#000000', '#9EA6B3'] }]);
  });

  test('a status reason of a table that a managed solution installed is not added', () => {
    const order = serverTable(server);
    order.statuses?.delete(100000001);
    assert.deepEqual(diff(model, server).actions.map((a) => [a.op, a.kind, a.state]), [['create', 'status', 0]]);
    order.managed = true;
    assert.deepEqual(diff(model, server).blocked.map((b) => [b.name, b.field]), [['prfx_crm_Order.statuscode:100000001', 'managed']]);
  });

  test('a target only on the server is reported', () => {
    const column = serverColumn(server, 'prfx_sourceid');
    setTargets(column, ['account', 'contact', 'prfx_crm_customer'].map((ReferencedEntity) => json({
      ReferencedEntity, SchemaName: ReferencedEntity, MetadataId: ReferencedEntity,
      CascadeConfiguration: { Delete: 'RemoveLink', Assign: 'NoCascade', Share: 'NoCascade', Unshare: 'NoCascade', Reparent: 'NoCascade' },
    })));
    const { actions, unmanaged } = diff(model, server);
    assert.deepEqual([actions, unmanaged], [[], [{ kind: 'target', name: 'prfx_crm_Order.prfx_SourceId', detail: '→ contact' }]]);
  });

  test('columns that dvac cannot write are never mistaken for those of the model', () => {
    const read = (type: string, typed: object, extra = {}) =>
      normaliseColumn(json({ AttributeTypeName: { Value: type }, ...extra }), json(typed)).get('type');
    assert.equal(read('IntegerType', { Format: 'Duration' }), 'integer:duration');
    assert.equal(read('IntegerType', { Format: 'None' }), 'integer');
    assert.equal(read('DecimalType', {}, { SourceType: 2 }), 'rollup decimal');
    const local = normaliseColumn(json({ AttributeTypeName: { Value: 'PicklistType' } }), json({ OptionSet: { Options: [{ Value: 1, Color: '#111111' }] } }));
    assert.deepEqual([local.get('choice'), local.get('colors')], [LOCAL_CHOICE, new Map([[1, '#111111']])]);
  });
});

describe('compare says what dvac does not manage', () => {
  test('nothing the solution holds is silent', async (t) => {
    const model = new SampleModel(t);
    const solution = path.join(model.root, 'solution');
    copyDir(SOLUTION_FIXTURE, solution);
    const compare = () => dvac('metadata', 'compare', solution, '--model', model.dir);
    includes((await compare()).out, 'STATUS: in-sync');
    editFile(solution, 'Other/Relationships/Account.xml', '</EntityRelationships>',
      '<EntityRelationship Name="prfx_order_account"><EntityRelationshipType>ManyToMany</EntityRelationshipType>' +
      '<FirstEntityName>prfx_crm_Order</FirstEntityName><SecondEntityName>Account</SecondEntityName></EntityRelationship></EntityRelationships>');
    editFile(solution, 'Other/Solution.xml', '</SolutionManifest>',
      '<RootComponents><RootComponent type="1" schemaName="account" /><RootComponent type="61" schemaName="a" />' +
      '<RootComponent type="61" schemaName="b" /><RootComponent type="999" id="c" /></RootComponents></SolutionManifest>');
    const view = path.join('Entities', 'Account', 'SavedQueries', 'a.xml');
    copyDir(path.join(solution, 'Other', 'Solution.xml'), path.join(solution, view));
    const { out } = await compare();
    includes(out, '! relationship prfx_order_account: many-to-many prfx_crm_Order ↔ Account');
    includes(out, '! solution prfx_crm_Core: 2 × web resource');
    includes(out, '! solution prfx_crm_Core: 1 × component of type 999');
    includes(out, '! table Account: 1 view(s)');
    includes(out, 'STATUS: in-sync'); // what dvac doesn't manage is a warning, not a difference
    editFile(solution, 'Entities/prfx_crm_Order/Entity.xml', '            </statuses>',
      '<status value="100000007" state="1"><labels><label description="Lost" languagecode="1033" /></labels></status></statuses>');
    includes((await compare()).out, '+ status prfx_crm_Order.statuscode:100000007 (Lost (inactive))');
  });

  test('an existing table only on one side is a difference', async (t) => {
    const model = new SampleModel(t);
    const solution = path.join(model.root, 'solution');
    copyDir(SOLUTION_FIXTURE, solution);
    editFile(solution, 'Entities/Account/Entity.xml', '<entity Name="Account">', '<entity Name="Contact">');
    const { out } = await dvac('metadata', 'compare', solution, '--model', model.dir);
    includes(out, '+ table contact');
    includes(out, '- table Account');
  });
});

