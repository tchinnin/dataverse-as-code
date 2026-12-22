import * as assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { dict } from '../../src/core/python.ts';
import {
  CASCADE_PRESETS, cascadeFromApi, cascadeLabel, cascadeToApi, expandCascade, isParental,
} from '../../src/metadata/cascade.ts';

describe('dvac-metadata TestCascade', () => {
  test('test_api_round_trip_and_labels', () => {
    for (const preset of Object.keys(CASCADE_PRESETS)) {
      const configuration = cascadeToApi(expandCascade(preset));
      assert.equal(configuration.Merge, 'NoCascade');
      assert.equal(cascadeLabel(cascadeFromApi(dict(configuration))), preset);
    }
  });

  test('test_parental_detection', () => {
    assert.ok(isParental(expandCascade('parental')));
    assert.ok(isParental(expandCascade(dict({ delete: 'restrict', share: 'userowned' }))));
    assert.ok(!isParental(expandCascade('referential')));
  });

  test('test_unknown_api_value_is_kept', () => {
    assert.equal(cascadeFromApi(dict({ Delete: 'Restrict', Assign: 'Weird' })).get('assign'), 'weird');
  });
});
