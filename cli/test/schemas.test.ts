import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { CLI, DOMAINS, pluginFiles } from './support.ts';

test('the schemas are those of the plugins', () => {
  const read = (folder: string): unknown[] =>
    fs.readdirSync(folder).sort().map((name) => [name, JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8'))]);
  for (const domain of DOMAINS) assert.deepEqual(read(path.join(CLI, 'schemas', domain)), read(pluginFiles(domain).schemas));
});
