import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { beforeEach, describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { dict, get, item } from '../../src/core/python.ts';
import type { Dict } from '../../src/core/python.ts';
import { loadYamlFile } from '../../src/metadata/model.ts';
import { validateModel } from '../../src/metadata/validate.ts';
import {
  CHOICES, CUSTOMER, META, ORDER, SAMPLES, SOLUTION_FIXTURE, copyDir, dvac, editFile, tempDir,
} from '../support.ts';

const ORDER_XML = 'Entities/prfx_crm_Order/Entity.xml';
const STATUS_XML = 'OptionSets/prfx_crm_choice_OrderStatus.xml';
const EXTRA = '  prfx_Extra:\n    label: Extra\n    type: text\n\n  prfx_Attachment:';

let root: string;
let solution: string;
let model: string;
beforeEach((t) => {
  root = tempDir(t as TestContext);
  solution = path.join(root, 'solution');
  model = path.join(root, 'dataverse', 'metadata');
  copyDir(SOLUTION_FIXTURE, solution);
});

const withSamples = (): void => { copyDir(SAMPLES, model); };
const importInto = (options: string[] = [], solutions = [solution]) =>
  dvac('metadata', 'import', ...solutions, '--model', model, ...options);
const compare = (...options: string[]) => dvac('metadata', 'compare', solution, '--model', model, ...options);
const read = (file: string): string => fs.readFileSync(path.join(model, file), 'utf8');
const columnsOf = (file: string): Dict => item(loadYamlFile(path.join(model, file)), 'columns') as Dict;
const includes = (text: string, part: string): void => { assert.ok(text.includes(part), `${part}\nnot in:\n${text}`); };
const excludes = (text: string, part: string): void => { assert.ok(!text.includes(part), `${part}\nis in:\n${text}`); };

function filesOf(folder: string): string[] {
  return fs.readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).sort();
}
const snapshot = (): string[][] => filesOf(model).map((f) => [f, fs.readFileSync(f, 'utf8')]);
/** sha256 and mtime of every file below a folder. */
const digest = (folder: string): unknown[] =>
  filesOf(folder).map((f) => [
    f, crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'),
    fs.statSync(f, { bigint: true }).mtimeNs,
  ]);

const addAttribute = (xml: string, folder = solution): void => { editFile(folder, ORDER_XML, '      </attributes>', `${xml}\n      </attributes>`); };
const attribute = (name: string, type: string, label: string, body = ''): string =>
  `<attribute PhysicalName="${name}"><Type>${type}</Type><Name>${name.toLowerCase()}</Name>` +
  `<LogicalName>${name.toLowerCase()}</LogicalName><RequiredLevel>none</RequiredLevel>` +
  '<DisplayMask>ValidForAdvancedFind|ValidForForm|ValidForGrid</DisplayMask>' +
  `<IsCustomField>1</IsCustomField>${body}<displaynames>` +
  `<displayname description="${label}" languagecode="1033" /></displaynames></attribute>`;
const REFERENCE = attribute('prfx_Reference', 'nvarchar', 'Reference', '<Format>text</Format><MaxLength>40</MaxLength>');

describe('dvac-metadata-solution TestRoundTrip', () => {
  test('test_samples_already_match', async () => {
    withSamples();
    const before = snapshot();
    const { code, out, err } = await importInto();
    assert.equal(code, 0, out + err);
    includes(out, 'already matches');
    excludes(out, '~ ');
    assert.deepEqual(snapshot(), before);
  });

  test('test_import_into_empty_model', async () => {
    let { code, out } = await importInto();
    assert.equal(code, 0);
    includes(out, 'STATUS: changes-pending');
    assert.ok(!fs.existsSync(model), 'nothing is written without --write');
    for (const name of [META, CHOICES, CUSTOMER, ORDER]) includes(out, `+ ${name}`);
    ({ code, out } = await importInto(['--write']));
    assert.equal(code, 0, out);
    assert.deepEqual(validateModel(model).errors, []);
    assert.deepEqual(
      loadYamlFile(path.join(model, META)),
      dict({ version: '1.0', publisher: dict({ prefix: 'prfx', solution: 'prfx_crm_Core' }), locale: 'en' }),
    );
    const order = columnsOf(ORDER);
    assert.equal([...order.keys()][0], 'prfx_OrderNumber');
    assert.equal(get(get(order, 'prfx_AmountWithTax'), 'formula'), 'If(prfx_amount > 0, prfx_amount * 1.2)');
    assert.equal(get(get(order, 'prfx_CustomerId'), 'cascade'), 'restrict');
    assert.deepEqual(get(order, 'prfx_OrderedOn'), dict({ label: 'Ordered On', type: 'datetime' }));
    const customer = columnsOf(CUSTOMER);
    assert.deepEqual(get(customer, 'prfx_FoundedOn'), dict({ label: 'Founded On', type: 'date' }));
    assert.equal(get(get(customer, 'prfx_IsActive'), 'default'), true);
    assert.equal(get(get(customer, 'prfx_IsActive'), 'true_label'), null);
    includes(read(CUSTOMER), 'columns: [prfx_customernumber]');
    // Idempotent.
    const before = snapshot();
    assert.equal((await importInto()).code, 0);
    assert.deepEqual(snapshot(), before);
  });

  test('test_new_file_order_and_style', async () => {
    await importInto(['--write']);
    includes(
      read(CUSTOMER),
      'keys:\n  - schema_name: prfx_crm_customer_customernumber_key\n    columns: [prfx_customernumber]\n',
    );
  });
});

describe('dvac-metadata-solution TestAlign', () => {
  test('test_diff_shows_lines_that_look_like_a_header', async () => {
    withSamples();
    fs.writeFileSync(path.join(model, ORDER), `---\n${read(ORDER)}`);
    editFile(solution, ORDER_XML, 'description="Amount" languagecode', 'description="Net" languagecode');
    includes((await importInto()).out, '    ----\n');
  });

  test('test_value_of_the_wrong_type_is_a_model_error', async () => {
    withSamples();
    fs.writeFileSync(path.join(model, ORDER), 'key: prfx_crm_Order\ncolumns: {prfx_Amount: 3}\n');
    const { code, out } = await importInto();
    assert.equal(code, 1);
    assert.match(out, /STATUS: error\nREASON: the model is invalid \(\d+ error\(s\): /);
  });

  test('test_invalid_xml_names_the_file', async () => {
    withSamples();
    fs.writeFileSync(path.join(solution, 'Other', 'Solution.xml'), '<a>');
    for (const { code, out } of [await importInto(), await compare()]) {
      assert.equal(code, 1);
      assert.match(out, /STATUS: error\nREASON: .*Solution\.xml is not valid XML: /);
    }
  });

  test('test_invalid_yaml_is_an_error_status', async () => {
    withSamples();
    fs.writeFileSync(path.join(model, ORDER), 'a: [');
    for (const { code, out } of [await importInto(), await compare()]) {
      assert.equal(code, 1);
      includes(out, 'STATUS: error\nREASON: invalid YAML: ');
    }
  });

  test('test_changed_file_shows_diff_and_keeps_others', async () => {
    withSamples();
    editFile(solution, ORDER_XML, 'description="Amount" languagecode', 'description="Net Amount" languagecode');
    const customer = read(CUSTOMER);
    const { code, out } = await importInto();
    assert.equal(code, 0);
    includes(out, 'STATUS: changes-pending');
    includes(out, `~ ${ORDER}`);
    includes(out, '-    label: Amount');
    includes(out, '+    label: Net Amount');
    assert.equal((await importInto(['--write'])).code, 0);
    assert.equal(get(get(columnsOf(ORDER), 'prfx_Amount'), 'label'), 'Net Amount');
    // An unchanged file is not rewritten: its comments survive.
    assert.equal(read(CUSTOMER), customer);
    // The rewritten file keeps its header.
    assert.ok(read(ORDER).startsWith('# yaml-language-server: $schema=../../schemas/table.schema.json\nkey:'));
  });

  test('test_model_only_entries_are_kept', async () => {
    withSamples();
    editFile(model, ORDER, '  prfx_Attachment:', EXTRA);
    const last = '      - {value: 100000003, label: Cancelled, color: "#E81123"}';
    editFile(model, CHOICES, last, `${last}\n      - {value: 100000004, label: Archived}`);
    const { code, out } = await importInto();
    assert.equal(code, 0, out);
    includes(out, 'table prfx_crm_Order: column prfx_Extra (not in the solution)');
    includes(out, 'choice prfx_crm_choice_OrderStatus: option 100000004 (not in the solution)');
  });

  test('test_existing_column_keeps_its_unmanaged_fields', async () => {
    // max_length is in the solution but left out of the sample: it stays unmanaged.
    withSamples();
    await importInto(['--write']);
    assert.equal(get(get(columnsOf(ORDER), 'prfx_OrderNumber'), 'max_length'), null);
  });

  test('test_new_column_in_existing_table', async () => {
    withSamples();
    addAttribute(REFERENCE);
    assert.equal((await importInto(['--write'])).code, 0);
    const columns = columnsOf(ORDER);
    assert.equal([...columns.keys()].at(-1), 'prfx_Reference');
    assert.deepEqual(get(columns, 'prfx_Reference'), dict({ label: 'Reference', type: 'text', max_length: 40 }));
  });

  test('test_tables_filter', async () => {
    const { out } = await importInto(['--tables', 'prfx_crm_customer']);
    includes(out, CUSTOMER);
    excludes(out, ORDER);
    excludes(out, CHOICES);
  });
});

describe('dvac-metadata-solution TestSkipped', () => {
  test('test_components_the_format_cannot_hold', async () => {
    withSamples();
    addAttribute(attribute('prfx_Memo', 'nvarchar', 'Memo', '<Format>textarea</Format>'));
    addAttribute(
      attribute(
        'prfx_Local', 'picklist', 'Local',
        '<optionset Name="prfx_local"><OptionSetType>picklist</OptionSetType></optionset>',
      ),
    );
    addAttribute(attribute('prfx_Total', 'decimal', 'Total', '<SourceType>2</SourceType>'));
    const { code, out } = await importInto();
    assert.equal(code, 0, out);
    includes(out, "prfx_crm_Order.prfx_Memo: text column with format 'textarea'");
    includes(out, 'prfx_crm_Order.prfx_Local: local choice');
    includes(out, 'prfx_crm_Order.prfx_Total: rollup column');
    includes(out, 'table Account: not prefixed with the publisher prefix');
  });

  test('test_polymorphic_lookup', async () => {
    editFile(
      solution, 'Other/Relationships/prfx_crm_Customer.xml', '</EntityRelationships>',
      '<EntityRelationship Name="prfx_crm_Order_prfx_CustomerId_account">' +
        '<EntityRelationshipType>OneToMany</EntityRelationshipType>' +
        '<ReferencingEntityName>prfx_crm_Order</ReferencingEntityName>' +
        '<ReferencedEntityName>Account</ReferencedEntityName>' +
        '<ReferencingAttributeName>prfx_CustomerId</ReferencingAttributeName>' +
        '</EntityRelationship></EntityRelationships>',
    );
    includes((await importInto()).out, 'prfx_crm_Order.prfx_CustomerId: lookup with 2 targets (polymorphic)');
  });
});

describe('dvac-metadata-solution TestErrors', () => {
  test('test_invalid_result_writes_nothing', async () => {
    editFile(
      solution, 'Other/Relationships/prfx_crm_Customer.xml',
      '<ReferencedEntityName>prfx_crm_Customer</ReferencedEntityName>',
      '<ReferencedEntityName>prfx_crm_Missing</ReferencedEntityName>',
    );
    const { code, err } = await importInto(['--write']);
    assert.equal(code, 1);
    includes(err, 'is not a table of the model');
    assert.ok(!fs.existsSync(model));
  });

  test('test_not_an_unpacked_solution', async () => {
    const { code, out } = await importInto([], [root]);
    assert.equal(code, 1);
    includes(out, 'STATUS: error');
    includes(out, 'not an unpacked solution');
  });

  test('test_two_solutions_that_disagree', async () => {
    const other = path.join(root, 'other');
    copyDir(SOLUTION_FIXTURE, other);
    editFile(other, STATUS_XML, 'description="Draft"', 'description="New"');
    const { code, out } = await importInto([], [solution, other]);
    assert.equal(code, 1);
    includes(out, 'choice prfx_crm_choice_OrderStatus');
  });

  test('test_two_solutions_add_columns', async () => {
    const other = path.join(root, 'other');
    copyDir(SOLUTION_FIXTURE, other);
    addAttribute(REFERENCE);
    withSamples();
    const { code, out, err } = await importInto(['--write'], [other, solution]);
    assert.equal(code, 0, out + err);
    assert.ok(columnsOf(ORDER).has('prfx_Reference'));
  });
});

describe('dvac-metadata-solution TestLanguages', () => {
  test('test_labels_become_maps_with_several_languages', async () => {
    editFile(
      solution, 'Other/Customizations.xml', '<Language>1033</Language>',
      '<Language>1033</Language><Language>1036</Language>',
    );
    const name = '<LocalizedName description="Order" languagecode="1033" />';
    editFile(solution, ORDER_XML, name, `${name}<LocalizedName description="Commande" languagecode="1036" />`);
    assert.equal((await importInto(['--write'])).code, 0);
    assert.deepEqual(get(loadYamlFile(path.join(model, META)), 'languages'), [1033, 1036]);
    const order = loadYamlFile(path.join(model, ORDER));
    assert.deepEqual(get(order, 'label'), new Map([[1033, 'Order'], [1036, 'Commande']]));
    assert.deepEqual(get(get(columnsOf(ORDER), 'prfx_Amount'), 'label'), new Map([[1033, 'Amount']]));
  });
});

describe('dvac-metadata-solution TestCompare', () => {
  test('test_samples_are_in_sync', async () => {
    withSamples();
    const before = snapshot();
    const { code, out, err } = await compare('--detailed-exitcode');
    assert.equal(code, 0, out + err);
    includes(out, 'STATUS: in-sync');
    excludes(out, 'NEXT');
    // Values the solution holds that the sample leaves unmanaged are informational.
    includes(out, '· prfx_crm_Order.prfx_OrderNumber.max_length = 100');
    includes(out, '! table Account: not prefixed with the publisher prefix');
    assert.deepEqual(snapshot(), before, 'compare writes nothing');
  });

  test('test_differences_by_section', async () => {
    withSamples();
    editFile(model, ORDER, '    label: Amount\n', '    label: Net Amount\n');
    editFile(model, ORDER, '  prfx_Attachment:', EXTRA);
    addAttribute(REFERENCE);
    const { code, out } = await compare();
    assert.equal(code, 0, out);
    includes(out, '+ column prfx_crm_Order.prfx_Reference (text)');
    includes(out, '- column prfx_crm_Order.prfx_Extra');
    includes(out, "~ prfx_crm_Order.prfx_Amount.label: model='Net Amount'  solution='Amount'");
    includes(out, 'STATUS: drift');
    includes(out, 'REASON: 3 difference(s)');
    includes(out, 'never edit the unpacked solution');
    assert.match(out, /NEXT \(only after the user confirms\): dvac metadata import .*--model /);
    excludes(out, '--write');
    assert.equal((await compare('--detailed-exitcode')).code, 2);
  });

  test('test_table_only_on_one_side', async () => {
    withSamples();
    fs.unlinkSync(path.join(model, CUSTOMER));
    editFile(model, ORDER, '    target: prfx_crm_Customer', '    target: account');
    const { out } = await compare();
    includes(out, '+ table prfx_crm_customer');
    includes(out, "~ prfx_crm_Order.prfx_CustomerId.target: model='account'  solution='prfx_crm_customer'");
  });

  test('test_value_the_model_declares_differently', async () => {
    withSamples();
    const format = '    format: "ORD-{SEQNUM:6}"\n';
    editFile(model, ORDER, format, `${format}    max_length: 50\n`);
    const { out } = await compare();
    includes(out, '~ prfx_crm_Order.prfx_OrderNumber.max_length: model=50  solution=100');
    excludes(out, '· prfx_crm_Order.prfx_OrderNumber.max_length');
  });

  test('test_choice_option', async () => {
    withSamples();
    editFile(solution, STATUS_XML, 'description="Draft"', 'description="New"');
    const { out } = await compare();
    includes(out, "~ prfx_crm_choice_OrderStatus:100000000.label: model='Draft'  solution='New'");
  });

  test('test_tables_filter', async () => {
    withSamples();
    editFile(solution, STATUS_XML, 'description="Draft"', 'description="New"');
    includes((await compare('--tables', 'prfx_crm_Customer')).out, 'STATUS: in-sync');
  });

  test('test_no_model', async () => {
    const { code, out } = await compare();
    assert.equal(code, 1);
    includes(out, 'STATUS: error');
    includes(out, 'no model to compare');
  });
});

describe('dvac-metadata-solution TestSolutionReadOnly', () => {
  test('test_no_subcommand_touches_the_solution', async () => {
    const before = digest(solution);
    await importInto();
    await importInto(['--write']);
    await compare();
    editFile(model, ORDER, '  prfx_Attachment:', EXTRA);
    await compare();
    await importInto(['--write']);
    assert.deepEqual(digest(solution), before);
  });

  test('test_model_inside_the_solution_is_refused', async () => {
    const before = digest(solution);
    for (const target of [solution, path.join(solution, 'Other', 'model')]) {
      const { code, out } = await dvac('metadata', 'import', solution, '--model', target, '--write');
      assert.equal(code, 1);
      includes(out, 'STATUS: refused');
      includes(out, 'read only');
    }
    assert.deepEqual(digest(solution), before);
  });
});
