import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { readXml } from '../../src/core/xml.ts';
import type { XmlElement } from '../../src/core/xml.ts';
import { tempDir } from '../support.ts';

function read(t: TestContext, content: string | Buffer): XmlElement {
  const file = path.join(tempDir(t), 'a.xml');
  fs.writeFileSync(file, content);
  return readXml(file);
}

describe('xml', () => {
  test('elements, attributes, text, entities and CDATA', (t) => {
    const root = read(t, '\uFEFF<?xml version="1.0" encoding="utf-8"?>\n<a n="1 &amp; 2"><!-- c --><b>x &lt; <![CDATA[<y>]]></b><b/></a>');
    assert.equal(root.get('n'), '1 & 2');
    assert.equal(root.get('absent'), null);
    assert.deepEqual([...root.iter('b')].map((b) => b.text), ['x < <y>', '']);
    assert.equal(root.findText('b'), 'x < <y>');
    assert.equal(root.findText('c'), null);
  });

  test('UTF-16', (t) => {
    assert.equal(read(t, Buffer.from('\uFEFF<a>é</a>', 'utf16le')).text, 'é');
  });

  test('a malformed file is an error that names it', (t) => {
    for (const bad of ['', '<a>', '<a></b>', '<a/><a/>', '<a>&unknown;</a>']) assert.throws(() => read(t, bad), /a\.xml/);
  });
});
