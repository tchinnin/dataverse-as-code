import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { beforeEach, describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { copyDir, dvac, excludes, includes, tempDir } from '../support.ts';
import { EXAMPLES, META, SAMPLES } from './support.ts';

const CLERK = `name: Clerk
description: 'Handles | orders'
member_inheritance: team_only
tables:
  prfx_order: {create: user, read: business_unit, write: user, delete: none}
  account: {read: organization}
  contact: {read: organization}
  prfx_empty: {read: none}
privileges:
  prvExportToExcel: organization
  prvBulkDelete: none
`;
const ADMIN = `name: 'Admin "A"'
tables:
  prfx_order: {read: parent_child, write: parent_child}
`;

let root: string;
let model: string;
beforeEach((t) => {
  root = tempDir(t as TestContext);
  fs.mkdirSync(path.join(root, 'repo', '.git'), { recursive: true });
  model = path.join(root, 'repo', 'dataverse', 'security');
  fs.mkdirSync(path.join(model, 'roles'), { recursive: true });
  fs.writeFileSync(path.join(model, META), 'version: "1.0"\nsolution: prfx_Core\n');
  for (const [name, text] of Object.entries({ clerk: CLERK, admin: ADMIN, nobody: 'name: Nobody\n' })) write(name, text);
});
const write = (name: string, text: string): void => { fs.writeFileSync(path.join(model, 'roles', `${name}.dv.security.yaml`), text); };
const run = (...options: string[]) => dvac('security', 'doc', model, ...options);
async function doc(...options: string[]): Promise<string> {
  const { code, out, err } = await run(...options);
  assert.equal(code, 0, err);
  return out;
}
const section = (out: string, title: string): string => out.split(`### ${title}\n`)[1]?.split('\n### ')[0] ?? '';

describe('dvac-security-docs TestDocument', () => {
  test('test_example_is_up_to_date', async () => {
    const repo = path.join(root, 'samples');
    copyDir(SAMPLES, path.join(repo, 'dataverse', 'security'));
    fs.mkdirSync(path.join(repo, '.git'));
    const { code, err } = await dvac(
      'security', 'doc', path.join(repo, 'dataverse', 'security'), '--out', path.join(EXAMPLES, 'security-roles.md'), '--check',
    );
    assert.equal(code, 0, err);
  });

  test('test_deterministic', async () => {
    assert.equal(await doc(), await doc());
  });

  test('test_summary', async () => {
    const out = await doc();
    assert.deepEqual([...out.matchAll(/^### (.*)$/gm)].map((m) => m[1]), ['Access levels', 'Admin "A"', 'Clerk', 'Nobody']);
    includes(out, '| [Clerk](#clerk) | Handles \\| orders | Team privileges only | 3 | 1 | `dataverse/security/roles/clerk.dv.security.yaml` |');
    excludes(out, root);
  });

  test('test_matrix', async () => {
    const matrix = (await doc()).split('## Access by table\n')[1]?.split('\n## ')[0] ?? '';
    includes(matrix, '| Table | Admin "A" | Clerk | Nobody |');
    includes(matrix, '| `prfx_order` | 🔴 read, write | 🔵 read<br>⚪ create, write | - |');
    includes(matrix, '| `account` | - | 🟢 read | - |');
    excludes(matrix, 'prfx_empty'); // no role has access
  });

  test('test_role_diagram', async () => {
    const out = await doc();
    const clerk = section(out, 'Clerk');
    includes(clerk, 'role --> l_organization["🟢 All records"]');
    includes(clerk, 'l_organization --> n1["<b>read</b><br/>account<br/>contact"]'); // same verbs: one node
    includes(clerk, 'l_organization --> n2["<b>other privileges</b><br/>prvExportToExcel"]');
    includes(clerk, 'l_business_unit --> n3["<b>read</b><br/>prfx_order"]');
    includes(clerk, 'l_user --> n4["<b>create, write</b><br/>prfx_order"]');
    excludes(clerk, 'prvBulkDelete'); // none = not held
    excludes(clerk, 'l_parent_child');
    includes(section(out, 'Admin "A"'), 'role(["Admin #quot;A#quot;"])');
  });

  test('test_role_grid', async () => {
    const clerk = section(await doc(), 'Clerk');
    includes(clerk, '| `prfx_order` | ⚪ | 🔵 | ⚪ | - | - | - | - | - |');
    includes(clerk, '| `prvExportToExcel` | 🟢 Organization |');
    includes(clerk, "| Member's privilege inheritance | Team privileges only |");
    excludes(clerk, 'prfx_empty');
  });

  test('test_empty_role', async () => {
    const nobody = section(await doc(), 'Nobody');
    includes(nobody, 'role --> empty["No privilege"]');
    includes(nobody, 'The role holds no privilege.');
    includes(nobody, "| Member's privilege inheritance | not managed by the model |");
  });

  test('test_file_path_finds_model', async () => {
    const { out } = await dvac('security', 'doc', path.join(model, 'roles', 'clerk.dv.security.yaml'));
    assert.equal(out, await doc());
  });
});

describe('dvac-security-docs TestFilters', () => {
  test('test_roles_filter', async () => {
    const out = await doc('--roles', 'clerk');
    includes(out, '| Table | Clerk |');
    excludes(out, 'Nobody');
  });

  test('test_unknown_role_is_an_error', async () => {
    const { code, err } = await run('--roles', 'Clerk,Ghost');
    assert.equal(code, 1);
    includes(err, 'ghost');
  });

  test('test_tables_filter', async () => {
    const clerk = section(await doc('--tables', 'ACCOUNT'), 'Clerk');
    includes(clerk, 'n1["<b>read</b><br/>account"]');
    excludes(clerk, 'prfx_order');
    includes(clerk, 'prvExportToExcel'); // other privileges are always shown
  });
});

describe('dvac-security-docs TestModel', () => {
  test('test_invalid_model_is_refused', async () => {
    write('admin', ADMIN.replace('parent_child', 'everyone'));
    const { code, out, err } = await run();
    assert.deepEqual([code, out], [1, '']);
    includes(err, 'invalid');
  });

  test('test_no_model', async () => {
    const { code, err } = await dvac('security', 'doc', path.join(root, 'repo', '.git'));
    assert.equal(code, 1);
    includes(err, META);
  });

  test('test_no_role', async () => {
    fs.rmSync(path.join(model, 'roles'), { recursive: true });
    includes(await doc(), 'No security role is described.');
  });
});

describe('dvac-security-docs TestOutput', () => {
  test('test_write_then_check', async () => {
    const target = path.join(root, 'docs', 'security-roles.md');
    assert.equal((await run('--out', target)).code, 0);
    assert.ok(fs.readFileSync(target, 'utf8').startsWith('<!-- Generated by '));
    assert.equal((await run('--out', target, '--check')).code, 0);
    write('admin', ADMIN.replace('write: parent_child', 'write: user'));
    const { code, err } = await run('--out', target, '--check');
    assert.equal(code, 1);
    includes(err, 'STALE');
  });

  test('test_check_needs_out', async () => {
    assert.equal((await run('--check')).code, 1);
  });
});
