import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { describe, test } from 'node:test';
import { CLI, META, ORDER, SampleModel, pluginFiles } from './support.ts';

function run(input: string) {
  const { status, stdout, stderr } = spawnSync(
    process.execPath, [path.join(CLI, 'src', 'main.ts'), 'hook', 'validate'], { input, encoding: 'utf8' },
  );
  return { code: status, out: stdout, err: stderr };
}
const edited = (file: string) => run(JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: file } }));

describe('dvac-metadata TestHook', () => {
  test('test_ignores_other_files', () => {
    assert.deepEqual(edited('/somewhere/app.tsx'), { code: 0, out: '', err: '' });
  });

  test('test_blocks_invalid_model', (t) => {
    const model = new SampleModel(t);
    model.edit(ORDER, 'key: prfx_crm_Order', 'key: wrong_Order');
    const { code, err } = edited(path.join(model.dir, ORDER));
    assert.equal(code, 2);
    assert.ok(err.includes('must equal the file name'), err);
  });
});

describe('dvac-security TestHook', () => {
  test('test_ignores_other_files', () => {
    assert.deepEqual(edited('/somewhere/app.dv.metadata.yaml'), { code: 0, out: '', err: '' });
  });

  test('test_blocks_invalid_model', (t) => {
    const model = new SampleModel(t, 'security');
    model.edit('roles/order-clerk.dv.security.yaml', 'read: business_unit', 'read: everyone');
    const { code, err } = edited(path.join(model.dir, 'roles', 'order-clerk.dv.security.yaml'));
    assert.equal(code, 2);
    assert.match(err, /^dv-security model invalid after editing order-clerk\.dv\.security\.yaml/);
    assert.ok(err.includes('everyone'), err);
  });
});

describe('dvac-plugins TestHook', () => {
  const FILE = 'Contoso.Crm.Plugins.dv.plugin.yaml';

  test('test_ignores_other_files', () => {
    assert.deepEqual(edited('/somewhere/Plugin.cs'), { code: 0, out: '', err: '' });
  });

  test('test_blocks_invalid_model', (t) => {
    const model = new SampleModel(t, 'plugins');
    model.edit(FILE, '    stage: post-operation\n    mode: async', '    stage: pre-operation\n    mode: async');
    const { code, err } = edited(path.join(model.dir, FILE));
    assert.equal(code, 2);
    assert.ok(err.includes('async steps run only in post-operation'), err);
  });

  test('test_warnings_are_returned_as_context', () => {
    const { code, out } = edited(path.join(pluginFiles('plugins').samples, 'Legacy.Plugins.dv.plugin.yaml'));
    assert.equal(code, 0);
    assert.ok(out.includes('no build output matches'), out);
  });
});

describe('dvac-data TestHook', () => {
  const FILE = 'prfx_region.dv.data.yaml';

  test('test_ignores_other_files', () => {
    assert.deepEqual(edited('/somewhere/region.yaml'), { code: 0, out: '', err: '' });
  });

  test('test_blocks_invalid_model', (t) => {
    const model = new SampleModel(t, 'data');
    model.edit(FILE, 'deletion: none', 'deletion: delete');
    const { code, err } = edited(path.join(model.dir, FILE));
    assert.equal(code, 2);
    assert.match(err, /^dv-data model invalid after editing prfx_region\.dv\.data\.yaml/);
    assert.ok(err.includes('needs delete_filter'), err);
  });

  test('test_valid_sample_passes', () => {
    const { code, err } = edited(path.join(pluginFiles('data').samples, 'prod', 'prfx_parameter.dv.data.yaml'));
    assert.deepEqual([code, err], [0, '']);
  });
});

describe('hook', () => {
  test('gives warnings as context, and never blocks on an unknown event', (t) => {
    const model = new SampleModel(t);
    model.edit(META, 'locale: en', 'locale: en\nlanguages: [1033, 1036]');
    const { code, out } = edited(path.join(model.dir, META));
    assert.equal(code, 0);
    assert.match(out, /"additionalContext": "dv-metadata model valid with warnings:\\n- /);
    assert.deepEqual(run('not json'), { code: 0, out: '', err: '' });
  });

  test('a malformed file is an error', (t) => {
    const model = new SampleModel(t);
    model.edit(META, 'locale: en', 'locale: [en');
    const { code, err } = edited(path.join(model.dir, META));
    assert.equal(code, 2);
    assert.match(err, /^dv-metadata validation failed on _meta\.dv\.metadata\.yaml: while parsing/);
  });
});
