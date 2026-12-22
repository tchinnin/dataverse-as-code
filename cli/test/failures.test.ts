import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { beforeEach, describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { NetworkError } from '../src/core/errors.ts';
import { errorText } from '../src/core/output.ts';
import { PyError } from '../src/core/python.ts';
import { validateModel } from '../src/metadata/validate.ts';
import { META, ORDER, SampleModel, dvac } from './support.ts';

let model: SampleModel;
beforeEach((t) => { model = new SampleModel(t as TestContext); });

const write = (file: string, text: string): void => { fs.writeFileSync(path.join(model.dir, file), text); };

async function failing(...argv: string[]): Promise<string> {
  const { code, out } = await dvac('metadata', ...argv);
  assert.equal(code, 1);
  return out;
}

/** A failure is a STATUS footer and exit code 1, never a stack trace. */
describe('dvac-metadata TestFailures', () => {
  test('test_invalid_yaml', async () => {
    write(ORDER, 'key: [a\nb: c');
    for (const command of ['validate', 'plan']) {
      const out = await failing(command, model.dir);
      assert.ok(out.includes('STATUS: error\nREASON: invalid YAML: '), out);
      assert.ok(out.includes(path.basename(ORDER)), out);
    }
  });

  test('test_missing_path', async () => {
    assert.match(await failing('validate', path.join(model.root, 'absent.yaml')), /REASON: file not found: /);
  });

  test('test_missing_or_invalid_plan_file', async () => {
    const plan = path.join(model.root, 'plan.json');
    assert.match(await failing('apply', model.dir, '--plan-file', plan), /REASON: no plan file at /);
    for (const text of ['{', '[]', '']) {
      fs.writeFileSync(plan, text);
      assert.match(await failing('apply', model.dir, '--plan-file', plan), /is not a plan file\nFIX: run plan again/);
    }
  });

  test('test_value_of_the_wrong_type_is_reported_by_the_schema', () => {
    for (const text of ['key: prfx_crm_Order\ncolumns: [a]\n', 'key: 3\ncolumns: {a: b}\n', 'key: prfx_crm_Order\nkeys: 4\n']) {
      write(ORDER, text);
      assert.ok(validateModel(model.dir).errors.length, text);
    }
    write(META, 'publisher: prfx\n');
    assert.ok(validateModel(model.dir).errors.length);
  });

  test('test_unexpected_error_and_lost_connection', () => {
    assert.match(errorText(new PyError('KeyError', "'x'")), /^unexpected KeyError: 'x' → set DVAC_DEBUG=1 /);
    assert.equal(errorText(new NetworkError('timed out')), 'timed out');
  });
});
