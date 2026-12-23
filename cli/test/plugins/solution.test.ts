import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { beforeEach, describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { loadYamlFile } from '../../src/core/model.ts';
import { elements, get, has, item } from '../../src/core/python.ts';
import type { Value } from '../../src/core/python.ts';
import { validatePath } from '../../src/plugins/validate.ts';
import { copyDir, digest, dvac, editFile, excludes, filesOf, includes, json, tempDir } from '../support.ts';
import type { Output } from '../support.ts';
import { ASSEMBLY_FILE, LEGACY_STEP, PACKAGE_FILE, SAMPLES, SOLUTION_FIXTURE, found } from './support.ts';

const CONTOSO = `src/Contoso.Crm.Plugins/${PACKAGE_FILE}`;
const LEGACY = `src/Legacy.Plugins/${ASSEMBLY_FILE}`;
const CREATE_STEP = 'SdkMessageProcessingSteps/{0b0a0001-0000-4000-8000-000000000011}.xml';
const NAME = 'Name="Contoso.Crm.Plugins.OrderPreCreate: Create of prfx_crm_order"';

let root: string;
let solution: string;
/** The repo, with the .csproj a new file goes next to. */
let repo: string;
const addProject = (folder: string, project: string): void => {
  fs.mkdirSync(path.join(repo, folder), { recursive: true });
  fs.writeFileSync(path.join(repo, folder, `${project}.csproj`), '<Project />');
};
beforeEach((t) => {
  root = tempDir(t as TestContext);
  solution = path.join(root, 'solution');
  repo = path.join(root, 'repo');
  copyDir(SOLUTION_FIXTURE, solution);
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  for (const project of ['Contoso.Crm.Plugins', 'Legacy.Plugins', 'Other']) addProject(`src/${project}`, project);
});

const copySample = (name: string, target: string): void => {
  fs.mkdirSync(path.dirname(path.join(repo, target)), { recursive: true });
  fs.copyFileSync(path.join(SAMPLES, name), path.join(repo, target));
};
const withSamples = (): void => {
  copySample(PACKAGE_FILE, CONTOSO);
  copySample(ASSEMBLY_FILE, LEGACY);
};
const importFrom = (from: string, ...options: string[]): Promise<Output> => dvac('plugins', 'import', from, '--model', repo, ...options);
const imported = (...options: string[]): Promise<Output> => importFrom(solution, ...options);
const compare = (...options: string[]): Promise<Output> => dvac('plugins', 'compare', solution, '--model', repo, ...options);
const both = async (): Promise<Output[]> => [await imported(), await compare()];
const load = (file: string): Value => loadYamlFile(path.join(repo, file));
const models = (): string[][] =>
  filesOf(repo).filter((f) => f.endsWith('.yaml')).map((f) => [f, fs.readFileSync(f, 'utf8')]);
const setRank = (rank: number): void => { editFile(solution, CREATE_STEP, '<Rank>1</Rank>', `<Rank>${rank}</Rank>`); };
const stepOf = (file: string, field: string, value: string): Value =>
  found(elements(item(load(file), 'steps')).find((s) => get(s, field) === value));
/** A solution inside the repo. */
const solutionInRepo = (): string => {
  const inside = path.join(repo, 'solutions', 'core');
  copyDir(SOLUTION_FIXTURE, inside);
  return inside;
};

describe('dvac-plugins-solution TestRoundTrip', () => {
  test('test_samples_already_match', async () => {
    withSamples();
    const before = models();
    const { code, out, err } = await imported();
    assert.equal(code, 0, out + err);
    includes(out, `= ${CONTOSO}`);
    includes(out, `= ${LEGACY}`);
    assert.deepEqual(models(), before);
  });

  test('test_import_into_empty_repo', async () => {
    const preview = await imported();
    assert.equal(preview.code, 0);
    for (const part of ['STATUS: changes-pending', `+ ${CONTOSO}`, `+ ${LEGACY}`]) includes(preview.out, part);
    assert.deepEqual(models(), [], 'nothing is written without --write');
    const { code, out, err } = await imported('--write');
    assert.equal(code, 0, out + err);
    assert.deepEqual(validatePath(repo).errors, []);
    assert.deepEqual(get(load(CONTOSO), 'package'), json({ name: 'prfx_Contoso.Crm.Plugins', nupkg: 'bin/Release/*.nupkg', id: null }));
    const changed = stepOf(CONTOSO, 'plugin', 'Contoso.Crm.Plugins.OrderStatusChanged');
    assert.equal(get(changed, 'mode'), 'async');
    assert.deepEqual(get(elements(get(changed, 'images'))[0] ?? null, 'attributes'), ['prfx_customerid', 'prfx_statuscode']);
    assert.equal(get(stepOf(CONTOSO, 'plugin', 'Contoso.Crm.Plugins.OrderPreCreate'), 'description'), 'Sets the order number and the default status.');
    assert.ok(!has(item(item(load(CONTOSO), 'custom_apis'), 'prfx_crm_RecalculateOrder'), 'plugin'));
    includes(out, 'custom API prfx_crm_RecalculateOrder: plug-in class unknown');
    const legacy = stepOf(LEGACY, 'name', LEGACY_STEP);
    assert.deepEqual([get(legacy, 'plugin'), get(legacy, 'configuration')], ['Legacy.Plugins.AccountAddressSync', '{"country": "FR"}']);
    // The same import again changes nothing.
    const before = models();
    assert.equal((await imported()).code, 0);
    assert.deepEqual(models(), before);
  });
});

describe('dvac-plugins-solution TestAlign', () => {
  beforeEach(withSamples);

  test('test_diff_shows_lines_that_look_like_a_header', async () => {
    const file = path.join(repo, CONTOSO);
    fs.writeFileSync(file, `---\n${fs.readFileSync(file, 'utf8')}`);
    setRank(3);
    includes((await imported()).out, '    ----\n');
  });

  test('test_value_of_the_wrong_type_is_a_model_error', async () => {
    fs.writeFileSync(path.join(repo, CONTOSO), 'package: {name: prfx_Contoso.Crm.Plugins}\nsteps: 3\n');
    const { code, out } = await imported();
    assert.equal(code, 1);
    assert.match(out, /STATUS: error\nREASON: the model is invalid \(\d+ error\(s\): /);
  });

  test('test_invalid_xml_names_the_file', async () => {
    fs.writeFileSync(path.join(solution, 'Other', 'Solution.xml'), '<a>');
    for (const { code, out } of await both()) {
      assert.equal(code, 1);
      assert.match(out, /STATUS: error\nREASON: \S*Solution\.xml is not valid XML: /);
    }
  });

  test('test_solution_without_manifest_is_refused', async () => {
    fs.writeFileSync(path.join(solution, 'Other', 'Solution.xml'), '<ImportExportXml />');
    for (const { code, out } of await both()) {
      assert.equal(code, 1);
      includes(out, 'no <SolutionManifest> in Other/Solution.xml — not an unpacked solution');
    }
  });

  test('test_invalid_yaml_is_an_error_status', async () => {
    fs.writeFileSync(path.join(repo, CONTOSO), 'a: [');
    for (const { code, out } of await both()) {
      assert.equal(code, 1);
      includes(out, 'STATUS: error\nREASON: invalid YAML: ');
    }
  });

  test('test_values_the_solution_lacks_are_kept', async () => {
    const id = '11111111-2222-4333-8444-555555555555';
    editFile(repo, CONTOSO, '  id: null ', `  id: ${id} `);
    editFile(
      repo, CONTOSO, '    description: Sets the order number and the default status.',
      '    description: Sets the order number and the default status.\n    enabled: false',
    );
    setRank(3);
    const { code, out } = await imported('--write');
    assert.equal(code, 0, out);
    assert.equal(item(item(load(CONTOSO), 'package'), 'id'), id);
    const step = found(elements(item(load(CONTOSO), 'steps'))[0]);
    assert.deepEqual([get(step, 'rank'), get(step, 'enabled')], [3, false]);
    const api = item(item(load(CONTOSO), 'custom_apis'), 'prfx_crm_RecalculateOrder');
    assert.equal(get(api, 'plugin'), 'Contoso.Crm.Plugins.RecalculateOrderApi');
    assert.equal(get(item(item(api, 'request'), 'Reason'), 'display_name'), 'Reason');
  });

  test('test_model_only_step_is_kept', async () => {
    fs.rmSync(path.join(solution, CREATE_STEP));
    const { code, out } = await imported();
    assert.equal(code, 0, out);
    includes(out, 'step Contoso.Crm.Plugins.OrderPreCreate: Create of prfx_crm_order (not in the solution)');
  });

  /** A step with its own name: its class comes from another step of the same export key. */
  test('test_class_learned_from_another_step', async () => {
    const xml = fs.readFileSync(path.join(solution, CREATE_STEP), 'utf8');
    fs.writeFileSync(
      path.join(solution, CREATE_STEP.replace('0b0a0001', '0b0a0009')),
      xml.replace(NAME, 'Name="Order - default values"').replaceAll('0b0a0001', '0b0a0009'),
    );
    assert.equal((await imported('--write')).code, 0);
    const step = stepOf(CONTOSO, 'name', 'Order - default values');
    assert.deepEqual([get(step, 'plugin'), get(step, 'message')], ['Contoso.Crm.Plugins.OrderPreCreate', 'Create']);
  });

  test('test_unknown_class_is_skipped', async () => {
    for (const file of [CONTOSO, LEGACY]) fs.rmSync(path.join(repo, file));
    editFile(solution, CREATE_STEP, NAME, 'Name="Order - default values"');
    const { code, out } = await imported();
    assert.equal(code, 0);
    includes(out, 'STATUS: changes-pending');
    includes(out, 'step Order - default values: plug-in class or message unknown');
  });

  test('test_two_packages_need_the_existing_files', async () => {
    fs.mkdirSync(path.join(solution, 'pluginpackages', 'prfx_Other'));
    fs.writeFileSync(path.join(solution, 'pluginpackages', 'prfx_Other', 'pluginpackage.xml'), '<pluginpackage uniquename="prfx_Other" />');
    const { out } = await imported();
    excludes(out.split('custom API')[0] ?? '', 'cannot tell');
    includes(out, '+ src/Other/Other.dv.plugin.yaml');
    for (const file of [CONTOSO, LEGACY]) fs.rmSync(path.join(repo, file));
    includes((await imported()).out, "cannot tell which package or assembly holds 'Contoso.Crm.Plugins.OrderPreCreate'");
  });
});

describe('dvac-plugins-solution TestErrors', () => {
  test('test_invalid_result_writes_nothing', async () => {
    editFile(solution, CREATE_STEP, '<Mode>0</Mode>', '<Mode>1</Mode>'); // async in pre-operation
    const { code, err } = await imported('--write');
    assert.equal(code, 1);
    includes(err, 'async steps run only in post-operation');
    assert.deepEqual(models(), []);
  });

  test('test_not_an_unpacked_solution', async () => {
    const { code, out } = await importFrom(root);
    assert.equal(code, 1);
    includes(out, 'STATUS: error');
    includes(out, 'not an unpacked solution');
  });
});

/** The only rule: a new file sits next to the .csproj of its project. */
describe('dvac-plugins-solution TestNewFileLocation', () => {
  const remove = (folder: string): void => { fs.rmSync(path.join(repo, folder), { recursive: true }); };

  test('test_new_file_goes_next_to_the_csproj', async () => {
    remove('src/Legacy.Plugins');
    addProject('app/legacy', 'Legacy.Plugins');
    const { code, out } = await imported();
    assert.equal(code, 0, out);
    includes(out, `+ app/legacy/${ASSEMBLY_FILE}`);
  });

  test('test_no_csproj_stops_with_a_fix', async () => {
    remove('src/Legacy.Plugins');
    const { code, out } = await imported();
    assert.equal(code, 1);
    for (const part of ['STATUS: error', 'no Legacy.Plugins.csproj below', 'FIX: pass --projects-dir <folder>']) includes(out, part);
  });

  test('test_projects_dir_for_a_project_not_created_yet', async () => {
    remove('src');
    const { code, out } = await imported('--projects-dir', 'dataverse/plugins', '--write');
    assert.equal(code, 0, out);
    assert.ok(fs.existsSync(path.join(repo, 'dataverse/plugins/Contoso.Crm.Plugins', PACKAGE_FILE)));
  });

  test('test_existing_files_are_found_wherever_they_are', async () => {
    copySample(PACKAGE_FILE, `elsewhere/${PACKAGE_FILE}`);
    const { code, out } = await imported();
    assert.equal(code, 0, out);
    includes(out, `= elsewhere/${PACKAGE_FILE}`);
  });
});

describe('dvac-plugins-solution TestCompare', () => {
  test('test_samples_are_in_sync', async () => {
    withSamples();
    const before = models();
    const { code, out, err } = await compare('--detailed-exitcode');
    assert.equal(code, 0, out + err);
    includes(out, 'STATUS: in-sync');
    includes(out, 'Not compared (the solution does not carry it)');
    assert.deepEqual(models(), before);
  });

  test('test_differences_by_section', async () => {
    withSamples();
    setRank(3);
    fs.rmSync(path.join(solution, 'SdkMessageProcessingSteps', '{0b0a0003-0000-4000-8000-000000000013}.xml'));
    editFile(repo, CONTOSO, '    description: Sets the order number and the default status.\n', '');
    const { code, out } = await compare();
    assert.equal(code, 0, out);
    const step = 'prfx_Contoso.Crm.Plugins / step Contoso.Crm.Plugins.OrderPreCreate: Create of prfx_crm_order';
    includes(out, `~ ${step}.rank: model=1  solution=3`);
    assert.match(out, /- step [^\n]+\(prfx_Contoso\.Crm\.Plugins\)/);
    includes(out, `· ${step}.description = 'Sets the order number and the default status.'`);
    includes(out, 'STATUS: drift');
    includes(out, 'REASON: 2 difference(s)');
    includes(out, 'NEXT (only after the user confirms): npx --no-install dvac plugins import ');
    excludes(out, '--write');
    assert.equal((await compare('--detailed-exitcode')).code, 2);
  });

  test('test_unit_only_in_the_solution', async () => {
    copySample(PACKAGE_FILE, CONTOSO);
    includes((await compare()).out, '+ assembly Legacy.Plugins (1 step(s), 0 custom API(s))');
  });

  test('test_unknown_class_is_not_reported_as_missing', async () => {
    withSamples();
    editFile(solution, CREATE_STEP, NAME, 'Name="Order - default values"');
    includes((await compare()).out, '! step Order - default values: plug-in class or message unknown');
  });
});

describe('dvac-plugins-solution TestSolutionReadOnly', () => {
  const changeModel = (): void => {
    editFile(repo, CONTOSO, '    stage: pre-operation\n', '    stage: pre-operation\n    rank: 2\n');
  };

  test('test_no_subcommand_touches_the_solution', async () => {
    const before = digest(solution);
    await imported();
    await imported('--write');
    await compare();
    changeModel();
    await compare();
    await imported('--write');
    assert.deepEqual(digest(solution), before);
  });

  test('test_projects_dir_inside_the_solution_is_refused', async () => {
    fs.rmSync(path.join(repo, 'src'), { recursive: true });
    const inside = solutionInRepo();
    const before = digest(inside);
    const { code, out } = await importFrom(inside, '--projects-dir', 'solutions/core/plugins', '--write');
    assert.equal(code, 1);
    includes(out, 'STATUS: refused');
    assert.deepEqual(digest(inside), before);
  });

  test('test_plugin_file_inside_the_solution_is_ignored', async () => {
    withSamples();
    const inside = solutionInRepo();
    fs.copyFileSync(path.join(SAMPLES, PACKAGE_FILE), path.join(inside, PACKAGE_FILE));
    changeModel();
    const before = digest(inside);
    const { code, out } = await importFrom(inside, '--write');
    assert.equal(code, 0, out);
    includes(out, `~ ${CONTOSO}`);
    excludes(out, 'solutions/core/Contoso');
    assert.deepEqual(digest(inside), before);
  });
});
