import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { CLI, PLUGIN_SCHEMAS } from '../support.ts';

test('the schemas are those of the plugin', () => {
  const own = path.join(CLI, 'schemas', 'metadata');
  assert.deepEqual(fs.readdirSync(own).sort(), fs.readdirSync(PLUGIN_SCHEMAS).sort());
  for (const name of fs.readdirSync(own)) {
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(own, name), 'utf8')), JSON.parse(fs.readFileSync(path.join(PLUGIN_SCHEMAS, name), 'utf8')), name);
  }
});
