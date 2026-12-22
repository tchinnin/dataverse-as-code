import * as assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { equal, get, elements } from '../../src/core/python.ts';
import { compose, loadData } from '../../src/data/model.ts';
import type { TableSpec } from '../../src/data/model.ts';
import { validatePath, validateRoot } from '../../src/data/validate.ts';
import { json } from '../support.ts';
import { SAMPLES, dataFolder } from './support.ts';

const REGION = 'prfx_region.dv.data.yaml';
const BASE = 'table: prfx_region\nkey: prfx_code\n';
const found = (messages: string[], part: string): void => { assert.ok(messages.some((m) => m.includes(part)), `${part}\nnot in: ${messages.join('\n')}`); };

describe('dvac-data TestValidate', () => {
  test('test_samples_are_valid', () => {
    const { errors, warnings } = validateRoot(SAMPLES);
    assert.deepEqual([errors, warnings], [[], []]);
  });

  test('test_yaml_dates_become_iso_strings', (t) => {
    const { root, write } = dataFolder(t);
    const file = write('prfx_event.dv.data.yaml', 'table: prfx_event\nkey: prfx_code\nrows:\n' +
      '  - {prfx_code: A, prfx_on: 2024-01-31, prfx_at: 2024-01-31 08:00:00, prfx_far: 2023-03-01T02:00:00+05:30}\n');
    assert.deepEqual(validateRoot(root).errors, []);
    const [row] = elements(get(loadData(file), 'rows'));
    assert.deepEqual(['prfx_on', 'prfx_at', 'prfx_far'].map((c) => get(row, c)), ['2024-01-31', '2024-01-31T08:00:00Z', '2023-02-28T20:30:00Z']);
  });

  /** The errors of one base file. */
  const invalid: [name: string, text: string, ...expected: string[]][] = [
    ['test_base_needs_key', 'table: prfx_region\nrows:\n  - {prfx_code: EU}\n', 'key is required'],
    ['test_logical_names_are_lowercase', `${BASE}rows:\n  - {prfx_Code: EU}\n`, 'prfx_Code'],
    ['test_row_must_set_the_key', `${BASE}rows:\n  - {prfx_name: X}\n`, 'missing prfx_code'],
    ['test_duplicate_keys_ignore_case', `${BASE}rows:\n  - {prfx_code: EU}\n  - {prfx_code: eu}\n`, 'duplicate key'],
    ['test_no_guid_and_no_statecode',
      `${BASE}rows:\n  - {prfx_code: EU, prfx_regionid: 00000000-0000-0000-0000-000000000001, statecode: 1}\n`, 'primary GUID', 'statecode is not set'],
    ['test_unknown_deletion_value', `${BASE}deletion: purge\n`, 'purge'],
  ];
  const check = (name: string) => (t: Parameters<typeof dataFolder>[0]): void => {
    const [, text = '', ...expected] = invalid.find(([n]) => n === name) ?? [];
    const { root, write } = dataFolder(t);
    write(REGION, text);
    const { errors } = validateRoot(root);
    for (const part of expected) found(errors, part);
  };
  test('test_base_needs_key', check('test_base_needs_key'));
  test('test_logical_names_are_lowercase', check('test_logical_names_are_lowercase'));
  test('test_row_must_set_the_key', check('test_row_must_set_the_key'));
  test('test_duplicate_keys_ignore_case', check('test_duplicate_keys_ignore_case'));
  test('test_no_guid_and_no_statecode', check('test_no_guid_and_no_statecode'));
  test('test_unknown_deletion_value', check('test_unknown_deletion_value'));

  test('test_file_name_is_the_table', (t) => {
    const { root, write } = dataFolder(t);
    write('region.dv.data.yaml', BASE);
    found(validateRoot(root).errors, `file name must be ${REGION}`);
  });

  test('test_deletion_needs_a_filter', (t) => {
    const { root, write } = dataFolder(t);
    write(REGION, `${BASE}deletion: delete\n`);
    found(validateRoot(root).errors, 'needs delete_filter');
    write(REGION, `${BASE}deletion: delete\ndelete_filter: all\n`);
    assert.deepEqual(validateRoot(root).errors, []);
  });

  test('test_overlay_can_turn_deletion_on_only_with_a_filter', (t) => {
    const { root, write } = dataFolder(t);
    write(REGION, BASE);
    write(`prod/${REGION}`, 'table: prfx_region\ndeletion: deactivate\n');
    found(validateRoot(root).errors, 'needs delete_filter');
  });

  test('test_filter_without_deletion_is_a_warning', (t) => {
    const { root, write } = dataFolder(t);
    write(REGION, `${BASE}delete_filter: all\n`);
    write(`prod/${REGION}`, 'table: prfx_region\n');
    const { warnings } = validateRoot(root);
    found(warnings, 'ignored');
    assert.equal(warnings.length, 2, 'once for the base, once for the overlay');
  });

  test('test_overlay_key_must_match_base', (t) => {
    const { root, write } = dataFolder(t);
    write(REGION, BASE);
    write(`uat/${REGION}`, 'table: prfx_region\nkey: prfx_name\n');
    found(validateRoot(root).errors, "key ['prfx_name'] differs from the base file ['prfx_code']");
  });

  test('test_overlay_without_base_needs_key', (t) => {
    const { root, write } = dataFolder(t);
    write(`uat/${REGION}`, 'table: prfx_region\nrows:\n  - {prfx_code: EU}\n');
    found(validateRoot(root).errors, 'without a base file declares key');
  });

  test('test_reference_value_shape', (t) => {
    const { root, write } = dataFolder(t);
    write('prfx_city.dv.data.yaml', 'table: prfx_city\nkey: prfx_code\nrows:\n  - {prfx_code: P, prfx_regionid: {ref: prfx_region}}\n');
    assert.ok(validateRoot(root).errors.length);
  });

  test('test_reference_to_a_row_missing_from_the_model_warns', (t) => {
    const { root, write } = dataFolder(t);
    write(REGION, `${BASE}rows:\n  - {prfx_code: EU}\n`);
    write('prfx_city.dv.data.yaml',
      'table: prfx_city\nkey: prfx_code\nrows:\n  - {prfx_code: P, prfx_regionid: {ref: prfx_region, key: {prfx_code: AS}}}\n');
    const { errors, warnings } = validateRoot(root);
    assert.deepEqual(errors, []);
    found(warnings, 'must already exist on the server');
  });

  test('test_validate_path_finds_the_data_root_from_a_stage_file', (t) => {
    const { write } = dataFolder(t);
    write(REGION, BASE);
    assert.deepEqual(validatePath(write(`prod/${REGION}`, 'table: prfx_region\nrows:\n  - {prfx_code: EU}\n')).errors, []);
  });

  test('test_a_path_that_does_not_exist_is_an_error', (t) => {
    const { root, write } = dataFolder(t);
    write(REGION, BASE);
    for (const missing of ['typo', 'prfx_city.dv.data.yaml']) assert.throws(() => validatePath(`${root}/${missing}`), /does not exist/);
  });
});

describe('dvac-data TestCompose', () => {
  const tableOf = (root: string, stage: string, table: string): TableSpec => {
    const spec = compose(root, stage).get(table);
    assert.ok(spec);
    return spec;
  };
  const codes = ({ rows }: TableSpec) => new Map([...rows.values()].map((r) => [r.get('prfx_code'), r]));

  test('test_overlay_merges_rows_by_key', () => {
    const spec = tableOf(SAMPLES, 'prod', 'prfx_parameter');
    const row = codes(spec).get('SUPPORT_EMAIL');
    assert.equal(row?.get('prfx_value'), 'support@contoso.com');
    assert.equal(row.get('prfx_origin'), 100000000, 'kept from the base');
    assert.ok(equal(row.get('ownerid'), json({ ref: 'team', match: { name: 'Config Admins' } })));
    assert.equal(spec.deletion, 'deactivate', 'inherited');
    assert.deepEqual(spec.files, ['prfx_parameter.dv.data.yaml', 'prod/prfx_parameter.dv.data.yaml']);
  });

  test('test_other_stages_get_the_base_only', () => {
    const row = codes(tableOf(SAMPLES, 'uat', 'prfx_parameter')).get('SUPPORT_EMAIL');
    assert.equal(row?.get('prfx_value'), 'support-test@contoso.com');
    assert.ok(!row.has('ownerid'));
  });

  test('test_overlay_adds_rows_and_overrides_settings', (t) => {
    const { root, write } = dataFolder(t);
    write(REGION, `${BASE}deletion: delete\ndelete_filter: all\nrows:\n  - {prfx_code: EU}\n`);
    write(`prod/${REGION}`, 'table: prfx_region\ndeletion: deactivate\nrows:\n  - {prfx_code: AS}\n');
    const spec = tableOf(root, 'prod', 'prfx_region');
    assert.deepEqual([...codes(spec).keys()], ['EU', 'AS']);
    assert.deepEqual([spec.deletion, spec.delete_filter], ['deactivate', 'all']);
  });
});
