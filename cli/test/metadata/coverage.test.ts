/** Existing tables, local Choices, status reasons, lookups with several targets, and what dvac doesn't manage. */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { beforeEach, describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { get } from '../../src/core/python.ts';
import { loadYamlFile } from '../../src/core/model.ts';
import { diff } from '../../src/metadata/diff.ts';
import type { Model } from '../../src/metadata/model.ts';
import { LOCAL_CHOICE } from '../../src/metadata/model.ts';
import { normaliseColumn, setTargets } from '../../src/metadata/server.ts';
import type { ServerState } from '../../src/metadata/server.ts';
import { validateModel } from '../../src/metadata/validate.ts';
import { ACCOUNT, ORDER, SAMPLES, SOLUTION_FIXTURE, SampleModel, copyDir, dvac, editFile, includes, json } from '../support.ts';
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

describe('a cascade per target', () => {
  /** The example of format.md, as a user copies it. */
  const example = (): string => {
    const text = fs.readFileSync(path.join(SAMPLES, '..', 'format.md'), 'utf8');
    const [found] = /^prfx_OriginId:\n(?: .*\n)+/m.exec(text) ?? [];
    assert.ok(found);
    return found;
  };

  test('the column then needs none; it does as soon as a target has none', (t) => {
    const model = new SampleModel(t);
    const errors = (): string => validateModel(model.dir).errors.join('\n');
    model.edit(ORDER, '  prfx_SourceId:\n', `${example().replace(/^/gm, '  ').trimEnd()}\n  prfx_SourceId:\n`);
    assert.equal(errors(), '');
    model.edit(ORDER, '{table: Account, cascade: restrict}', 'Account');
    includes(errors(), "'cascade' is a required property");
  });

  test('import leaves it as the model writes it, until the solution differs', async (t) => {
    const model = new SampleModel(t);
    model.edit(ORDER, 'target: [Account, prfx_crm_Customer]', 'target: [{table: Account, cascade: referential}, {table: prfx_crm_Customer, cascade: referential}]');
    const file = path.join(model.dir, ORDER);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('    cascade: referential\n    description: Account or', '    description: Account or'));
    assert.equal(validateModel(model.dir).errors.join('\n'), '');
    const solution = path.join(model.root, 'solution');
    copyDir(SOLUTION_FIXTURE, solution);
    const run = async (command: string) => (await dvac('metadata', command, solution, '--model', model.dir)).out;
    includes(await run('compare'), 'STATUS: in-sync');
    includes(await run('import'), 'STATUS: no-changes');
    editFile(solution, 'Other/Relationships/Account.xml', '<CascadeDelete>RemoveLink', '<CascadeDelete>Restrict');
    includes(await run('compare'), 'cascade.delete');
    includes(await run('import'), 'STATUS: changes-pending');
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
      '<EntityRelationship Name="other_order_account"><EntityRelationshipType>ManyToMany</EntityRelationshipType>' +
      '<FirstEntityName>prfx_crm_Order</FirstEntityName><SecondEntityName>Account</SecondEntityName></EntityRelationship></EntityRelationships>');
    editFile(solution, 'Other/Solution.xml', '</SolutionManifest>',
      '<RootComponents><RootComponent type="1" schemaName="account" /><RootComponent type="61" schemaName="a" />' +
      '<RootComponent type="61" schemaName="b" /><RootComponent type="999" id="c" /></RootComponents></SolutionManifest>');
    const view = path.join('Entities', 'Account', 'SavedQueries', 'a.xml');
    copyDir(path.join(solution, 'Other', 'Solution.xml'), path.join(solution, view));
    const { out } = await compare();
    includes(out, '! relationship other_order_account: not prefixed with the publisher prefix');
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


describe('many-to-many relationships', () => {
  const FILE = 'relationships.dv.metadata.yaml';
  const setup = (t: TestContext) => {
    const model = new SampleModel(t);
    const solution = path.join(model.root, 'solution');
    copyDir(SOLUTION_FIXTURE, solution);
    const xml = 'Other/Relationships/prfx_crm_Order.xml';
    return { model, solution, xml, file: path.join(model.dir, FILE), at: ['--model', model.dir] };
  };

  test('compare reports each difference', async (t) => {
    const { model, solution, xml, file, at } = setup(t);
    const compare = async () => (await dvac('metadata', 'compare', solution, ...at)).out;
    editFile(solution, xml, 'prfx_crm_partnership', 'prfx_crm_partners');
    editFile(solution, xml, '<IsValidForAdvancedFind>1', '<IsValidForAdvancedFind>0');
    const out = await compare();
    includes(out, 'prfx_crm_Customer_Partner.intersect');
    includes(out, '· relationship prfx_crm_Order_Account.searchable = False');
    includes(out, 'STATUS: drift');
    fs.unlinkSync(file);
    includes(await compare(), '+ n:n prfx_crm_Order_Account');
    fs.writeFileSync(file, 'relationships:\n  prfx_Extra: {tables: [Account, prfx_crm_Order]}\n');
    includes(await compare(), '- n:n prfx_Extra');
    assert.ok(model.dir);
  });

  test('import adopts them, keeps the spelling and what the solution does not say', async (t) => {
    const { solution, file, at } = setup(t);
    const write = () => dvac('metadata', 'import', solution, ...at, '--write');
    const samples = fs.readFileSync(file, 'utf8');
    fs.unlinkSync(file);
    await write();
    const adopted = loadYamlFile(file);
    assert.deepEqual(get(adopted, 'relationships'), get(loadYamlFile(path.join(SAMPLES, FILE)), 'relationships'));
    fs.writeFileSync(file, samples.replace('[prfx_crm_Order, Account]', '[account, prfx_crm_order]'));
    includes((await dvac('metadata', 'import', solution, ...at)).out, 'STATUS: no-changes');
  });

  test('a choice keeps the spelling of the model', async (t) => {
    const { solution, at } = setup(t);
    const entity = 'Entities/prfx_crm_Customer/Entity.xml';
    const text = fs.readFileSync(path.join(solution, entity), 'utf8');
    fs.writeFileSync(path.join(solution, entity), text.replace(/<OptionSetName>.*?<\/OptionSetName>/g, (m) => `<OptionSetName>${m.slice(15, -16).toLowerCase()}</OptionSetName>`));
    includes((await dvac('metadata', 'import', solution, ...at)).out, 'STATUS: no-changes');
  });

  test('validate checks the names and the tables', async (t) => {
    const { model, file } = setup(t);
    const validate = async (text: string) => {
      fs.writeFileSync(file, `relationships:\n${text}`);
      const { out, err } = await dvac('metadata', 'validate', model.dir);
      return out + err;
    };
    includes(await validate('  prfx_A: {tables: [prfx_crm_Order, prfx_Nope]}\n'), "'prfx_nope' is not a table of the model");
    includes(await validate('  other_A: {tables: [prfx_crm_Order, Account]}\n'), "must start with the publisher prefix 'prfx_'");
    includes(await validate('  prfx_A: {tables: [prfx_crm_Order, Account]}\n  prfx_a: {tables: [prfx_crm_Order, Account]}\n'), 'duplicate relationship');
    includes(await validate('  prfx_A: {tables: [prfx_crm_Order, Account, Account]}\n'), 'is too long');
    includes(await validate('  prfx_A: {tables: [prfx_crm_Order]}\n'), 'is too short');
  });
});
