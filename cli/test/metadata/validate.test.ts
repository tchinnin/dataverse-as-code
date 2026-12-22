import * as assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { validateModel } from '../../src/metadata/validate.ts';
import { META, ORDER, SAMPLES, SampleModel } from '../support.ts';

describe('dvac-metadata TestValidate', () => {
  let model: SampleModel;
  beforeEach((t) => {
    model = new SampleModel(t as TestContext);
  });
  const errors = (): string => validateModel(model.dir).errors.join('\n');
  const warnings = (): string => validateModel(model.dir).warnings.join('\n');
  const includes = (text: string, part: string): void => { assert.ok(text.includes(part), `${part}\nnot in:\n${text}`); };

  test('test_samples_are_valid', () => {
    assert.deepEqual(validateModel(SAMPLES).errors, []);
  });

  test('test_wrong_table_prefix', () => {
    model.edit(ORDER, 'key: prfx_crm_Order', 'key: other_Order');
    includes(errors(), "must start with the publisher prefix 'prfx_'");
  });

  test('test_naming_conventions_are_not_enforced', () => {
    model.edit(ORDER, '  prfx_HasPriority:', '  prfx_crm_SourceId:');
    assert.equal(errors(), '');
    assert.ok(!warnings().includes('SourceId'));
  });

  test('test_scope_must_start_with_the_prefix', () => {
    model.edit(META, 'scope: prfx_crm_', 'scope: other_');
    includes(errors(), "publisher.scope must start with 'prfx_'");
  });

  test('test_missing_choice_reference', () => {
    model.edit(ORDER, 'choice: prfx_crm_choice_OrderStatus', 'choice: prfx_crm_choice_Missing');
    includes(errors(), 'is not defined');
  });

  test('test_two_primary_columns', () => {
    model.edit(ORDER, '    precision: 2', '    precision: 2\n    primary: true');
    includes(errors(), 'exactly one column');
  });

  test('test_key_must_match_file_name', () => {
    model.edit(ORDER, 'key: prfx_crm_Order', 'key: prfx_crm_Orders');
    includes(errors(), 'must equal the file name');
  });

  test('test_lookup_requires_cascade', () => {
    model.edit(ORDER, '    cascade: restrict', '');
    includes(errors(), "'cascade' is a required property");
  });

  test('test_on_delete_is_rejected_with_migration', () => {
    model.edit(ORDER, '    cascade: restrict', '    on_delete: removelink');
    includes(errors(), "use 'cascade: referential'");
  });

  test('test_custom_cascade_mapping_is_valid', () => {
    model.edit(
      ORDER, '    cascade: restrict',
      '    cascade:\n      delete: removelink\n      share: active\n      reparent: userowned',
    );
    assert.equal(errors(), '');
  });

  test('test_invalid_cascade_values', () => {
    for (const body of [
      '      delete: none', '      delete: restrict\n      assign: removelink', '      share: all',
      '      delete: restrict\n      merge: all',
    ]) {
      model.reset();
      model.edit(ORDER, '    cascade: restrict', `    cascade:\n${body}`);
      includes(errors().toLowerCase(), 'prfx_customerid');
    }
  });

  test('test_parental_delete_warns', () => {
    model.edit(ORDER, '    cascade: restrict', '    cascade: parental');
    includes(warnings(), 'cascade delete wipes child rows');
  });

  test('test_two_parental_relationships_are_rejected', () => {
    model.edit(
      ORDER, '    cascade: restrict',
      '    cascade: parental\n  prfx_OwnerCustomerId:\n    label: Owner\n    type: lookup\n' +
        '    target: prfx_crm_Customer\n    description: Owner.\n    cascade: {delete: restrict, share: active}',
    );
    includes(errors(), 'only one parental relationship');
  });

  test('test_money_precision_needs_fixed_source', () => {
    model.edit(ORDER, '    type: decimal', '    type: money');
    includes(errors(), "'precision' is ignored unless 'precision_source: fixed'");
    model.edit(ORDER, '    precision: 2', '    precision: 5\n    precision_source: fixed');
    includes(errors(), 'money precision cannot exceed 4');
  });

  test('test_boolean_labels_are_valid', () => {
    model.edit(ORDER, '    default: false', '    default: false\n    true_label: Urgent\n    false_label: Normal');
    assert.equal(errors(), '');
  });

  test('test_display_applies_to_datetime_only', () => {
    model.edit(ORDER, '    behavior: userlocal', '    behavior: userlocal\n    display: date');
    assert.equal(errors(), '');
    model.edit(ORDER, '    type: datetime\n    behavior: userlocal', '    type: date');
    includes(errors(), "'display' does not apply to type 'date'");
  });

  test('test_two_primary_images_are_rejected', () => {
    model.edit(
      ORDER, '    max_size_kb: 10240',
      '    max_size_kb: 10240\n  prfx_Photo:\n    label: Photo\n    type: image\n    primary_image: true\n' +
        '  prfx_Logo:\n    label: Logo\n    type: image\n    primary_image: true',
    );
    includes(errors(), 'only one primary image');
  });

  test('test_primary_image_false_is_rejected', () => {
    model.edit(
      ORDER, '    max_size_kb: 10240',
      '    max_size_kb: 10240\n  prfx_Photo:\n    label: Photo\n    type: image\n    primary_image: false',
    );
    includes(errors().toLowerCase(), 'prfx_photo');
  });

  test('test_active_on_org_owned_table_warns', () => {
    model.edit(ORDER, 'ownership: user', 'ownership: org');
    model.edit(ORDER, '    cascade: restrict', '    cascade: {delete: restrict, share: active}');
    includes(warnings(), 'no effect on an org-owned table');
  });

  test('test_attribute_not_applicable', () => {
    model.edit(ORDER, '    precision: 2', '    precision: 2\n    max_length: 10');
    includes(errors(), "'max_length' does not apply to type 'decimal'");
  });
});
