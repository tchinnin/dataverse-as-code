import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { beforeEach, describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { copyDir, dvac, editFile, excludes, includes, tempDir } from '../support.ts';
import { EXAMPLES, SAMPLES } from './support.ts';

const FILE = 'dataverse/plugins/X/X.dv.plugin.yaml';
const UNIT = `version: "1.0"
publisher: {prefix: prfx, solution: prfx_Core}
package: {name: prfx_X, nupkg: bin/*.nupkg}
steps:
  - {plugin: X.Late, message: Update, table: prfx_t, stage: pre-operation, rank: 5}
  - {plugin: X.B, message: Update, table: prfx_t, stage: pre-operation, rank: 2}
  - {plugin: X.A, message: Update, table: prfx_t, stage: pre-operation, rank: 2, description: 'a | b'}
  - {plugin: X.Post, message: Update, table: prfx_t, stage: post-operation, enabled: false}
  - {plugin: X.Queue2, message: Update, table: prfx_t, stage: post-operation, mode: async}
  - {plugin: X.Queue1, message: Update, table: prfx_t, stage: post-operation, mode: async}
  - {plugin: X.Validate, message: Update, table: prfx_t, stage: pre-validation, rank: 9}
  - {plugin: X.OnCreate, message: Create, table: prfx_other, stage: post-operation}
  - {plugin: X.AfterApi, message: prfx_DoIt, stage: post-operation, mode: async}
custom_apis:
  prfx_DoIt:
    plugin: X.DoItApi
    display_name: 'Do "it"'
    binding: global
    is_function: true
    allowed_steps: sync-and-async
    request: {In: {type: string, description: 'x | y'}}
    response: {Out: {type: entity-collection, table: account}}
  prfx_Bound:
    display_name: Bound
    binding: entity-collection
    bound_table: prfx_t
`;

let root: string;
let repo: string;
beforeEach((t) => {
  root = tempDir(t as TestContext);
  repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.mkdirSync(path.dirname(path.join(repo, FILE)), { recursive: true });
  fs.writeFileSync(path.join(repo, FILE), UNIT);
});
async function doc(...options: string[]): Promise<string> {
  const { code, out, err } = await dvac('plugins', 'doc', repo, ...options);
  assert.equal(code, 0, err);
  return out;
}
const section = (out: string, title: string): string => out.split(`### ${title}\n`)[1]?.split('\n### ')[0] ?? '';
const titles = (out: string): string[] => out.split('\n').filter((l) => l.startsWith('### ')).map((l) => l.slice(4));

describe('dvac-plugins-docs TestPipeline', () => {
  test('test_example_is_up_to_date', async () => {
    const samples = path.join(root, 'samples');
    copyDir(SAMPLES, samples);
    fs.mkdirSync(path.join(samples, '.git'));
    const { code, err } = await dvac('plugins', 'doc', samples, '--out', path.join(EXAMPLES, 'plugins.md'), '--check');
    assert.equal(code, 0, err);
  });

  test('test_deterministic', async () => { assert.equal(await doc(), await doc()); });

  test('test_groups_sorted_by_table_then_message', async () => {
    assert.deepEqual(titles(await doc()).slice(0, 3), ['prfx_DoIt · (any table)', 'Create · prfx_other', 'Update · prfx_t']);
  });

  test('test_execution_order', async () => {
    const rows = section(await doc(), 'Update · prfx_t').split('\n').filter((l) => /^\| \d/.test(l));
    assert.deepEqual(
      rows.map((r) => r.split(' | ')[5]), ['`X.Validate`', '`X.A`', '`X.B`', '`X.Late`', '`X.Post`', '`X.Queue1`', '`X.Queue2`'],
    );
  });

  test('test_diagram_links', async () => {
    const text = section(await doc(), 'Update · prfx_t');
    includes(text, 's2 -.- s3'); // same rank: no guaranteed order
    includes(text, 's3 --> s4'); // higher rank: runs after
    excludes(text, 's6 --> s7'); // async: no order
    excludes(text, 's6 -.- s7');
    includes(text, 'stage_pre_validation --> stage_pre_operation --> core --> stage_post_operation --> stage_async');
    includes(text, 'class s5 disabled');
    includes(text, 'Dataverse does not guarantee the order of: `X.A: Update of prfx_t`, `X.B: Update of prfx_t`');
    includes(text, 'a \\| b');
  });

  test('test_custom_api_main_operation', async () => {
    const out = await doc();
    const text = section(out, 'prfx_DoIt · (any table)');
    includes(text, 'core(["Main operation: DoItApi"])');
    includes(text, 'core --> stage_async');
    includes(section(out, 'Create · prfx_other'), 'core(["Main operation"])');
  });

  test('test_tables_filter', async () => {
    const out = await doc('--tables', 'PRFX_OTHER');
    assert.deepEqual(titles(out), ['Create · prfx_other']);
    includes(out, 'No Custom API is described.');
  });

  test('test_invalid_model_is_refused', async () => {
    editFile(repo, FILE, 'stage: pre-validation', 'stage: pre-validation, mode: async');
    const { code, out, err } = await dvac('plugins', 'doc', repo);
    assert.deepEqual([code, out], [1, '']);
    includes(err, 'invalid');
  });
});

describe('dvac-plugins-docs TestCustomApis', () => {
  test('test_overview_diagram', async () => {
    const diagram = (await doc()).split('## Custom APIs\n')[1]?.split('```mermaid\n')[1]?.split('```')[0];
    assert.equal(diagram, `flowchart LR
    a1{{"prfx_Bound"}}
    t1[("prfx_t")] -- collection --> a1
    a2{{"prfx_DoIt"}}
    a2 --> c1["X.DoItApi"]
`);
  });

  test('test_signature', async () => {
    const text = section(await doc(), 'prfx_DoIt');
    for (const row of [
      '| Display name | Do "it" |', '| Kind | function |', '| Binding | global |', '| `In` | string | — | no | — | x \\| y |',
      '| `Out` | entity-collection | account | — | — |',
    ]) includes(text, row);
  });

  test('test_source_paths_are_relative', async () => {
    const { out } = await dvac('plugins', 'doc', path.join(repo, 'dataverse', 'plugins'));
    includes(out, '| `dataverse/plugins/X/X.dv.plugin.yaml` | package | prfx_X | 9 | 2 |');
    excludes(out, root);
  });
});

describe('dvac-plugins-docs TestOutput', () => {
  test('test_write_then_check', async () => {
    const target = path.join(root, 'docs', 'plugins.md');
    const write = (...options: string[]) => dvac('plugins', 'doc', repo, '--out', target, ...options);
    assert.equal((await write()).code, 0);
    assert.match(fs.readFileSync(target, 'utf8'), /^<!-- Generated by /);
    assert.equal((await write('--check')).code, 0);
    editFile(repo, FILE, 'rank: 5', 'rank: 6');
    const { code, err } = await write('--check');
    assert.equal(code, 1);
    includes(err, 'STALE');
  });

  test('test_check_needs_out', async () => {
    assert.equal((await dvac('plugins', 'doc', repo, '--check')).code, 1);
  });
});
