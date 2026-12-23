import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { beforeEach, describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { loadYamlFile } from '../../src/core/model.ts';
import { get, item } from '../../src/core/python.ts';
import type { Dict } from '../../src/core/python.ts';
import { validateModel } from '../../src/security/validate.ts';
import { copyDir, digest, dvac, editFile, excludes, includes, json, snapshot, tempDir } from '../support.ts';
import { CLERK, MANAGER, META, SAMPLES, SOLUTION_FIXTURE } from './support.ts';

const CLERK_XML = 'Roles/Order Clerk.xml';

let root: string;
let solution: string;
let model: string;
beforeEach((t) => {
  root = tempDir(t as TestContext);
  solution = path.join(root, 'solution');
  model = path.join(root, 'dataverse', 'security');
  copyDir(SOLUTION_FIXTURE, solution);
});

const withSamples = (): void => { copyDir(SAMPLES, model); };
const importInto = (...options: string[]) => dvac('security', 'import', solution, '--model', model, ...options);
const compare = (...options: string[]) => dvac('security', 'compare', solution, '--model', model, ...options);
const clerk = (): Dict => loadYamlFile(path.join(model, CLERK)) as Dict;
const readForAll = (): void => {
  editFile(solution, CLERK_XML, 'name="prvReadprfx_crm_Order" level="Local"', 'name="prvReadprfx_crm_Order" level="Global"');
};
const addPrivilege = (name: string, level: string): void => {
  editFile(solution, CLERK_XML, '  </RolePrivileges>', `    <RolePrivilege name="${name}" level="${level}" />\n  </RolePrivileges>`);
};

describe('dvac-security-solution TestImport', () => {
  test('test_diff_shows_lines_that_look_like_a_header', async () => {
    withSamples();
    fs.writeFileSync(path.join(model, CLERK), `---\n${fs.readFileSync(path.join(model, CLERK), 'utf8')}`);
    readForAll();
    includes((await importInto()).out, '    ----\n');
  });

  test('test_value_of_the_wrong_type_is_a_model_error', async () => {
    withSamples();
    fs.writeFileSync(path.join(model, CLERK), 'name: Order Clerk\ntables: 3\n');
    const { code, out } = await importInto();
    assert.equal(code, 1);
    assert.match(out, /STATUS: error\nREASON: the model is invalid \(\d+ error\(s\): /);
  });

  test('test_invalid_xml_names_the_file', async () => {
    withSamples();
    fs.writeFileSync(path.join(solution, 'Other', 'Solution.xml'), '<a>');
    for (const { code, out } of [await importInto(), await compare()]) {
      assert.equal(code, 1);
      assert.match(out, /STATUS: error\nREASON: \S*Solution\.xml is not valid XML: /);
    }
  });

  test('test_solution_without_manifest_is_refused', async () => {
    withSamples();
    fs.writeFileSync(path.join(solution, 'Other', 'Solution.xml'), '<ImportExportXml />');
    for (const { code, out } of [await importInto(), await compare()]) {
      assert.equal(code, 1);
      includes(out, 'no <SolutionManifest> in Other/Solution.xml — not an unpacked solution');
    }
  });

  test('test_invalid_yaml_is_an_error_status', async () => {
    withSamples();
    fs.writeFileSync(path.join(model, CLERK), 'a: [');
    for (const { code, out } of [await importInto(), await compare()]) {
      assert.equal(code, 1);
      includes(out, 'STATUS: error\nREASON: invalid YAML: ');
    }
  });

  test('test_samples_already_match', async () => {
    withSamples();
    const before = snapshot(model);
    const { code, out, err } = await importInto();
    assert.equal(code, 0, out + err);
    includes(out, 'STATUS: no-changes');
    assert.deepEqual(snapshot(model), before);
  });

  test('test_import_into_empty_model', async () => {
    const preview = await importInto();
    assert.equal(preview.code, 0);
    includes(preview.out, 'STATUS: changes-pending');
    assert.ok(!fs.existsSync(model), 'nothing is written without --write');
    const { code, out, err } = await importInto('--write');
    assert.equal(code, 0, out + err);
    assert.deepEqual(validateModel(model).errors, []);
    assert.deepEqual(loadYamlFile(path.join(model, META)), json({ version: '1.0', solution: 'prfx_crm_Core' }));
    assert.equal(get(clerk(), 'member_inheritance'), 'direct_and_team');
    assert.equal(get(item(item(clerk(), 'tables'), 'prfx_crm_order'), 'read'), 'business_unit');
    // account is not a table of the solution: its privilege is kept by name.
    assert.deepEqual(get(clerk(), 'privileges'), json({ prvExportToExcel: 'organization', prvReadAccount: 'organization' }));
    const before = snapshot(model);
    includes((await importInto()).out, 'STATUS: no-changes');
    assert.deepEqual(snapshot(model), before);
  });

  test('test_level_change_keeps_the_layout', async () => {
    withSamples();
    readForAll();
    const { code, out } = await importInto('--write');
    assert.equal(code, 0, out);
    includes(out, '-    read: business_unit');
    includes(out, '+    read: organization');
    assert.deepEqual(item(item(clerk(), 'tables'), 'account'), json({ read: 'organization' }));
    assert.ok(fs.readFileSync(path.join(model, CLERK), 'utf8').startsWith('# Example role.'));
  });

  test('test_model_only_privilege_is_kept', async () => {
    withSamples();
    editFile(solution, CLERK_XML, '    <RolePrivilege name="prvExportToExcel" level="Global" />\n', '');
    const { code, out } = await importInto();
    assert.equal(code, 0, out);
    includes(out, 'STATUS: no-changes');
    includes(out, 'role Order Clerk: prvExportToExcel: organization (not in the solution)');
  });

  test('test_new_privilege_on_a_known_table', async () => {
    withSamples();
    addPrivilege('prvDeleteprfx_crm_Order', 'Basic');
    assert.equal((await importInto('--write')).code, 0);
    assert.deepEqual([...(item(item(clerk(), 'tables'), 'prfx_crm_order') as Dict).keys()], [
      'create', 'read', 'write', 'append', 'append_to', 'delete',
    ]);
  });

  test('test_roles_filter', async () => {
    const { out } = await importInto('--roles', 'order manager');
    includes(out, 'order-manager.dv.security.yaml');
    excludes(out, 'order-clerk');
  });

  test('an encoding that does not exist is an XML error, after a byte order mark too', async () => {
    withSamples();
    const file = path.join(solution, 'Roles', 'Order Clerk.xml');
    fs.writeFileSync(file, `\ufeff${fs.readFileSync(file, 'utf8').replace('\ufeff', '').replace('encoding="utf-8"', 'encoding="nope"')}`);
    includes((await compare()).out, 'Order Clerk.xml is not valid XML');
  });

  test('a privilege name that is not a text stops the command', async () => {
    withSamples();
    editFile(model, CLERK, '  prvExportToExcel: organization', '  prvExportToExcel: organization\n  null: user');
    for (const { code, out } of [await importInto('--write'), await compare()]) {
      assert.equal(code, 1);
      includes(out, 'STATUS: error');
    }
  });

  test('test_not_an_unpacked_solution', async () => {
    const { code, out } = await dvac('security', 'import', root, '--model', model);
    assert.equal(code, 1);
    includes(out, 'not an unpacked solution');
  });
});

describe('dvac-security-solution TestCompare', () => {
  test('test_samples_are_in_sync', async () => {
    withSamples();
    const before = snapshot(model);
    const { code, out, err } = await compare('--detailed-exitcode');
    assert.equal(code, 0, out + err);
    includes(out, 'STATUS: in-sync');
    excludes(out, 'Order Manager.description'); // not carried by this role XML: not compared
    assert.deepEqual(snapshot(model), before, 'compare writes nothing');
  });

  test('test_differences_by_section', async () => {
    withSamples();
    readForAll();
    addPrivilege('prvBulkDelete', 'Global');
    editFile(model, CLERK, '    append_to: organization\n', '    append_to: organization\n    write: user\n');
    const { code, out } = await compare();
    assert.equal(code, 0, out);
    includes(out, '~ role Order Clerk: prfx_crm_order.read: model=business_unit  solution=organization');
    includes(out, '+ role Order Clerk: prvBulkDelete: organization');
    includes(out, '- role Order Clerk: prfx_crm_customer.write: user');
    includes(out, 'STATUS: drift');
    includes(out, 'REASON: 3 difference(s)');
    assert.match(out, /NEXT \(only after the user confirms\): npx --no-install dvac security import /);
    assert.equal((await compare('--detailed-exitcode')).code, 2);
  });

  test('test_role_only_on_one_side', async () => {
    withSamples();
    fs.rmSync(path.join(solution, 'Roles', 'Order Manager.xml'));
    const auditor = 'roles/auditor.dv.security.yaml';
    fs.copyFileSync(path.join(model, MANAGER), path.join(model, auditor));
    editFile(model, auditor, 'name: Order Manager', 'name: Auditor');
    const { out } = await compare();
    includes(out, '- role Auditor');
    includes(out, '- role Order Manager');
  });

  test('test_table_outside_the_solution_is_not_guessed', async () => {
    withSamples();
    editFile(model, CLERK, '  account:\n    read: organization\n', '  systemuser:\n    read: organization\n');
    editFile(solution, CLERK_XML, 'name="prvReadAccount"', 'name="prvReadUser"');
    const { out } = await compare();
    includes(out, "! role Order Clerk: systemuser.read — the privilege name of 'systemuser' is not known");
    includes(out, '! role Order Clerk: prvReadUser: organization — may be one of the table privileges the role file lists');
    includes(out, 'STATUS: in-sync');
    const imported = (await importInto()).out; // written under `privileges:`, plan would find it granted twice
    includes(imported, 'prvReadUser: organization — may be one of the table privileges the role file lists');
    includes(imported, 'STATUS: no-changes');
  });

  test('test_no_model', async () => {
    const { code, out } = await compare();
    assert.equal(code, 1);
    includes(out, 'no model to compare');
  });
});

/** Description and IsInherited are compared only when the role XML holds them. */
describe('dvac-security-solution TestOptionalRoleFields', () => {
  test('test_undeclared_and_different', async () => {
    withSamples();
    editFile(model, CLERK, 'member_inheritance: direct_and_team\n', '');
    editFile(model, CLERK, 'description: Creates', 'description: Opens');
    const { out } = await compare();
    includes(out, "· role Order Clerk.member_inheritance = 'direct_and_team'");
    includes(out, "~ role Order Clerk.description: model='Opens");
  });

  test('test_not_carried_keeps_the_file', async () => {
    withSamples();
    editFile(model, MANAGER, 'description: Manages', 'description: Runs');
    includes((await importInto()).out, 'STATUS: no-changes');
  });
});

describe('dvac-security-solution TestSolutionReadOnly', () => {
  test('test_no_subcommand_touches_the_solution', async () => {
    const before = digest(solution);
    await importInto();
    await importInto('--write');
    await compare();
    editFile(model, CLERK, 'prvExportToExcel: organization', 'prvExportToExcel: organization\n  prvBulkDelete: organization');
    await compare();
    await importInto('--write');
    assert.deepEqual(digest(solution), before);
  });

  test('test_model_inside_the_solution_is_refused', async () => {
    const before = digest(solution);
    for (const inside of [solution, path.join(solution, 'Roles', 'model')]) {
      const { code, out } = await dvac('security', 'import', solution, '--model', inside, '--write');
      assert.equal(code, 1);
      includes(out, 'STATUS: refused');
    }
    assert.deepEqual(digest(solution), before);
  });
});
