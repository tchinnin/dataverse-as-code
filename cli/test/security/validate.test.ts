import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { beforeEach, describe, test } from 'node:test';
import type { Dict } from '../../src/core/python.ts';
import { Report } from '../../src/core/report.ts';
import { loadYaml } from '../../src/core/yaml/load.ts';
import { validateModel, validatePath, validateRole } from '../../src/security/validate.ts';
import { dvac, includes } from '../support.ts';
import type { SampleModel } from '../support.ts';
import { CLERK, MANAGER, SAMPLES, inModel, sampleModel } from './support.ts';

let model: SampleModel;
beforeEach((t) => { model = sampleModel(t); });
const errors = (): string => validateModel(model.dir).errors.join('\n');

describe('dvac-security TestValidate', () => {
  test('test_samples_are_valid', () => {
    const { errors, warnings } = validateModel(SAMPLES);
    assert.deepEqual([errors, warnings], [[], []]);
  });

  test('test_duplicate_role_name_case_insensitive', () => {
    model.edit(MANAGER, 'name: Order Manager', 'name: order CLERK');
    includes(errors(), 'already described');
  });

  test('test_unknown_level', () => {
    model.edit(CLERK, 'read: business_unit', 'read: global');
    includes(errors(), 'global');
  });

  test('test_unknown_verb', () => {
    model.edit(CLERK, '    write: user', '    update: user');
    includes(errors(), 'update');
  });

  test('test_table_key_must_be_a_logical_name', () => {
    model.edit(CLERK, '  account:', '  Account:');
    includes(errors(), 'Account');
  });

  test('test_privilege_name_pattern', () => {
    model.edit(CLERK, 'prvExportToExcel', 'ExportToExcel');
    includes(errors(), 'ExportToExcel');
  });

  test('test_names_must_be_text', () => {
    model.edit(CLERK, '  prvExportToExcel: organization', '  prvExportToExcel: organization\n  null: user\n  12: user');
    model.edit(CLERK, '  account:', '  7:\n    read: user\n  account:');
    for (const name of ['None', '12', '7']) includes(errors(), `${name} is not of type 'string'`);
  });

  test('test_privilege_listed_twice_with_other_case', () => {
    model.edit(CLERK, '  prvExportToExcel: organization', '  prvExportToExcel: organization\n  prvexporttoexcel: organization');
    includes(errors(), 'listed twice');
  });

  test('test_name_with_spaces_around', () => {
    model.edit(CLERK, 'name: Order Clerk', 'name: " Order Clerk"');
    includes(errors(), 'spaces');
  });

  test('test_role_file_outside_roles_dir', () => {
    fs.copyFileSync(inModel(model, CLERK), inModel(model, 'stray.dv.security.yaml'));
    includes(errors(), 'belong in roles/');
  });

  test('test_single_file_without_meta', () => {
    const file = path.join(model.root, 'lonely.dv.security.yaml');
    fs.copyFileSync(path.join(SAMPLES, CLERK), file);
    const { errors, warnings } = validatePath(file);
    assert.deepEqual(errors, []);
    includes(warnings[0] ?? '', 'cross-file checks skipped');
  });
});

/** A failure is a STATUS footer and exit code 1, never a stack trace. */
describe('dvac-security TestFailures', () => {
  test('test_missing_plan_file', async () => {
    const { code, out } = await dvac('security', 'apply', SAMPLES, '--plan-file', path.join(SAMPLES, 'absent.json'));
    assert.equal(code, 1);
    includes(out, 'STATUS: error\nREASON: no plan file at ');
  });

  test('test_value_of_the_wrong_type_is_reported_by_the_schema', () => {
    for (const text of ['name: Clerk\nprivileges: 3\n', 'name: 4\ntables: [a]\n']) {
      const report = new Report();
      validateRole(report, loadYaml(text) as Dict, 'x');
      assert.ok(report.errors.length, text);
    }
  });
});
