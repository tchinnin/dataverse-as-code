import assert from 'node:assert/strict';
import { suite, test } from 'node:test';
import { get } from '../../src/core/python.ts';
import { normaliseColumn } from '../../src/metadata/server.ts';
import { json } from '../support.ts';

suite('metadata: what Dataverse returns', () => {
  const read = (optionSet: object) => normaliseColumn(
    json({ LogicalName: 'prfx_channel', AttributeTypeName: { Value: 'PicklistType' } }),
    json({ OptionSet: { Options: [{ Value: 1, Label: { LocalizedLabels: [{ LanguageCode: 1033, Label: 'Web' }] } }] }, GlobalOptionSet: optionSet }),
  );

  test('a local Choice has a generated name and is not a global one', () => {
    const column = read({ Name: 'prfx_order_prfx_channel', IsGlobal: false });
    assert.notEqual(get(column, 'choice'), 'prfx_order_prfx_channel');
    assert.deepEqual([...(get(column, 'options') as Map<unknown, unknown>).keys()], [1]);
  });

  test('a global Choice keeps its name', () => {
    assert.equal(get(read({ Name: 'prfx_Channel', IsGlobal: true }), 'choice'), 'prfx_channel');
  });
});
