import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { beforeEach, describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { loadYamlFile } from '../../src/core/model.ts';
import { locateArtifact } from '../../src/plugins/artifact.ts';
import { validatePath } from '../../src/plugins/validate.ts';
import { SampleModel, dvac, excludes, includes, tempDir } from '../support.ts';
import { PACKAGE_FILE, SAMPLES, makePackage } from './support.ts';

let model: SampleModel;
beforeEach((t) => { model = new SampleModel(t as TestContext, 'plugins'); });
const edit = (before: string, after: string): void => { model.edit(PACKAGE_FILE, before, after); };
const write = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(path.join(model.dir, file)), { recursive: true });
  fs.writeFileSync(path.join(model.dir, file), text);
};
const errors = (): string => validatePath(model.dir).errors.join('\n');
const warnings = (): string => validatePath(model.dir).warnings.join('\n');

const NEW_STEP = `    plugin: Contoso.Crm.Plugins.OrderPreCreate
    message: Create
    table: prfx_crm_order
    stage: post-operation
`;

describe('dvac-plugins TestValidate', () => {
  test('test_samples_are_valid', () => { assert.deepEqual(validatePath(SAMPLES).errors, []); });

  test('test_custom_api_name_must_be_text', () => {
    edit('custom_apis:\n', 'custom_apis:\n  12: {display_name: A}\n');
    includes(errors(), "12 is not of type 'string'");
    edit('  12: {display_name: A}\n', '  12: A\n  prfx_New: B\n');
    includes(errors(), "'A' is not of type 'object' (at custom_apis > 12)");
  });

  test('test_assembly_is_not_discouraged', () => { excludes(warnings(), 'prefer'); });

  test('test_package_needs_prefix', () => {
    edit('name: prfx_Contoso.Crm.Plugins', 'name: Contoso.Crm.Plugins');
    includes(errors(), "must start with the publisher prefix 'prfx_'");
  });

  test('test_exactly_one_of_package_or_assembly', () => {
    edit('steps:\n', 'assembly:\n  name: X\n  dll: x.dll\n\nsteps:\n');
    includes(errors(), "exactly one of 'package' or 'assembly'");
  });

  /** Dataverse columns: 300 characters for the API and its request parameters, only 100 for a response property. */
  test('test_custom_api_description_lengths', () => {
    const of = (letter: string, length: number): string => `description: ${letter.repeat(length)}`;
    edit('description: Recalculates the order total from its lines.', of('a', 300));
    edit('        display_name: Reason', `        display_name: Reason\n        ${of('r', 300)}`);
    edit('        display_name: Total', `        display_name: Total\n        ${of('t', 100)}`);
    assert.equal(errors(), '');
    for (const [letter, length] of [['t', 100], ['r', 300], ['a', 300]] as const) {
      edit(of(letter, length), of(letter, length + 1));
      includes(errors(), 'is too long');
      edit(of(letter, length + 1), of(letter, length));
    }
  });

  test('test_async_only_in_post_operation', () => {
    edit('    stage: post-operation\n    mode: async', '    stage: pre-operation\n    mode: async');
    includes(errors(), 'async steps run only in post-operation');
  });

  test('test_update_without_filtering_attributes_is_allowed', () => {
    edit('    filtering_attributes: [prfx_statuscode]    # only these columns trigger the step\n', '');
    assert.equal(errors(), '');
  });

  test('test_image_rules', () => {
    edit(
      '      - name: PreImage\n        type: pre\n        attributes: [prfx_ordernumber',
      '      - name: PreImage\n        type: post\n        attributes: [prfx_ordernumber',
    );
    includes(errors(), 'Delete has no post-image');
    includes(errors(), 'post-images exist only in post-operation');
  });

  test('test_image_may_capture_every_column', () => {
    edit('        attributes: [prfx_statuscode, prfx_customerid]\n', '');
    assert.equal(errors(), '');
    edit('        type: pre\n', '        type: pre\n        attributes: []\n');
    assert.equal(errors(), '');
  });

  test('test_duplicate_step_name', () => {
    edit('steps:\n', `steps:\n  -${NEW_STEP.slice(3)}`);
    includes(errors(), 'duplicate step name');
  });

  test('test_explicit_name_solves_duplicates', () => {
    edit('steps:\n', `steps:\n  - name: Order post create\n${NEW_STEP}`);
    assert.equal(errors(), '');
  });

  test('test_async_auto_delete_needs_async', () => {
    edit('    description: Sets the order number', '    async_auto_delete: true\n    description: Sets the order number');
    includes(errors(), 'async_auto_delete applies only to async steps');
  });

  test('test_main_operation_stage_points_to_custom_apis', () => {
    edit('    stage: pre-operation\n', '    stage: main-operation\n');
    includes(errors(), 'set the plug-in in custom_apis.<name>.plugin');
  });

  test('test_custom_api_rules', () => {
    edit('    bound_table: prfx_crm_order      # immutable once created\n', '');
    includes(errors(), 'binding entity requires bound_table');
  });

  test('test_custom_api_prefix', () => {
    edit('  prfx_crm_RecalculateOrder:', '  crm_RecalculateOrder:');
    includes(errors(), "Custom API unique name must start with 'prfx_'");
  });

  test('test_function_needs_a_response', () => {
    edit('    is_function: false               # immutable once created\n', '    is_function: true\n');
    assert.equal(errors(), '');
    edit('    response:\n      Total:\n        type: money\n        display_name: Total\n', '');
    includes(errors(), 'a function must have at least one response property');
  });

  test('test_param_table_only_for_entity_types', () => {
    edit('        type: string\n', '        type: string\n        table: account\n');
    includes(errors(), "'table' applies only to");
  });

  test('test_steps_on_custom_api_respect_allowed_steps', () => {
    edit('steps:\n', 'steps:\n  - plugin: Contoso.Crm.Plugins.OrderPreCreate\n    message: prfx_crm_RecalculateOrder\n    stage: post-operation\n');
    includes(errors(), 'allows async steps only');
    edit('allowed_steps: async-only', 'allowed_steps: none');
    includes(errors(), 'allows no custom processing steps');
  });

  test('test_duplicate_unit_across_files', () => {
    fs.copyFileSync(path.join(model.dir, PACKAGE_FILE), path.join(model.dir, 'Copy.dv.plugin.yaml'));
    includes(errors(), 'is already described by');
  });

  test('test_source_scan', () => {
    write('OrderPlugins.cs', `namespace Contoso.Crm.Plugins
{
    public abstract class OrderBase : PluginBase { }
    public class OrderPreCreate : OrderBase { }
    public class OrderStatusChanged : IPlugin { }
    public class OrderPreDelete : PluginBase { }
    public class RecalculateOrderApi { }
}
`); // OrderPreCreate is a plug-in through its base class, RecalculateOrderApi is not one
    write('Legacy.cs', 'namespace Legacy.Plugins;\npublic sealed class AccountAddressSync : PluginBase { }\n');
    assert.equal(errors(), '');
    includes(warnings(), "'Contoso.Crm.Plugins.RecalculateOrderApi' does not implement IPlugin");
    edit('plugin: Contoso.Crm.Plugins.OrderPreDelete', 'plugin: Contoso.Crm.Plugins.OrderPreDeleteX');
    includes(errors(), 'is not a class of this project');
  });

  test('test_sources_under_bin_are_ignored', () => {
    write('bin/Generated.cs', 'namespace X { class Y : PluginBase { } }');
    assert.equal(errors(), '');
  });

  test('test_source_with_a_byte_order_mark', () => {
    write('Legacy.cs', '\ufeffnamespace Legacy.Plugins;\npublic class AccountAddressSync : PluginBase { }\n');
    excludes(errors(), "'Legacy.Plugins.AccountAddressSync' is not a class");
  });

  test('test_nupkg_id_mismatch_warns', () => {
    makePackage(path.join(model.dir, 'bin', 'Release', 'Other.1.0.0.nupkg'), 'Other', '1.0.0');
    includes(warnings(), "differs from 'prfx_Other'");
  });
});

describe('dvac-plugins TestArtifact', () => {
  const locate = () => {
    const file = path.join(model.dir, PACKAGE_FILE);
    return locateArtifact(file, loadYamlFile(file));
  };

  test('test_missing_build_output', () => { assert.equal(locate(), null); });

  test('test_highest_version_wins', () => {
    for (const version of ['1.0.10', '1.0.9']) {
      makePackage(path.join(model.dir, 'bin', 'Release', `Contoso.Crm.Plugins.${version}.nupkg`), 'Contoso.Crm.Plugins', version);
    }
    const artifact = locate();
    assert.deepEqual([artifact?.version, artifact?.nuspecId, artifact?.sha256.length], ['1.0.10', 'Contoso.Crm.Plugins', 64]);
  });
});

/** A failure is a STATUS footer and exit code 1, never a stack trace. */
describe('dvac-plugins TestFailures', () => {
  test('test_missing_plan_file', async (t) => {
    const { code, out } = await dvac('plugins', 'apply', SAMPLES, '--plan-file', path.join(tempDir(t), 'absent.json'));
    assert.equal(code, 1);
    includes(out, 'STATUS: error\nREASON: no plan file at ');
  });
});
