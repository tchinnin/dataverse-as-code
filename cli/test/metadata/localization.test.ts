import * as assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { dumps, loads } from '../../src/core/json.ts';
import { dict, equal, get } from '../../src/core/python.ts';
import type { Dict } from '../../src/core/python.ts';
import { Applier, makeLabel } from '../../src/metadata/apply.ts';
import { diff, languageBlocks } from '../../src/metadata/diff.ts';
import { loadModel } from '../../src/metadata/model.ts';
import { canonical } from '../../src/metadata/plan.ts';
import type { Plan } from '../../src/metadata/plan.ts';
import { validateModel } from '../../src/metadata/validate.ts';
import { CHOICES, META, ORDER, SampleModel } from '../support.ts';
import { columnOf, fakeApplyApi, label, mirrorServer, serverTable, tableOf } from './support.ts';

const both = (en: string, fr: string): Dict => new Map([[1033, en], [1036, fr]]);

describe('dvac-metadata TestLocalization', () => {
  let files: SampleModel;
  beforeEach((t) => {
    files = new SampleModel(t as TestContext);
  });
  const addFrench = (): void => { files.edit(META, 'locale: en', 'locale: en\nlanguages: [1033, 1036]'); };
  const orderLabel = (yaml: string): void => { files.edit(ORDER, 'label: Order\n', `label: ${yaml}\n`); };
  const report = () => validateModel(files.dir);
  const model = () => loadModel(files.dir);

  test('test_label_map_is_valid', () => {
    addFrench();
    orderLabel('{1033: Order, 1036: Commande}');
    assert.deepEqual(report().errors, []);
  });

  test('test_missing_translation_is_a_warning', () => {
    addFrench();
    assert.deepEqual(report().errors, []);
    assert.ok(report().warnings.some((w) => w.includes('missing translations') && w.includes('label [1036]')));
  });

  test('test_no_translation_warning_without_languages', () => {
    assert.ok(!report().warnings.some((w) => w.includes('missing translations')));
  });

  test('test_map_without_base_language_is_an_error', () => {
    addFrench();
    orderLabel('{1036: Commande}');
    assert.ok(report().errors.join('\n').includes('must include the base language 1033'));
  });

  test('test_undeclared_language_warns', () => {
    orderLabel('{1033: Order, 1031: Auftrag}');
    assert.ok(report().warnings.some((w) => w.includes('language 1031')));
  });

  test('test_invalid_language_key_is_an_error', () => {
    orderLabel('{en: Order}');
    assert.ok(report().errors.length);
  });

  test('test_choice_label_map_is_valid', () => {
    addFrench();
    files.edit(
      CHOICES, 'label: Order Status Choice', 'label: {1033: Order Status Choice, 1036: Statut de commande}',
    );
    assert.deepEqual(report().errors, []);
    const labels = [...loadModel(files.dir).choices.values()].map((spec) => get(spec, 'label'));
    assert.ok(labels.some((l) => equal(l, both('Order Status Choice', 'Statut de commande'))));
  });

  test('test_plan_with_short_and_long_lcids_is_not_stale', () => {
    const labels: Dict = new Map([[1033, 'Order'], [10249, 'Order (Belize)']]);
    const plan = dict({ env_url: 'u', solution: 's', blocked: [], actions: [dict({ changes: dict({ label: [new Map(), labels] }) })] });
    assert.equal(canonical(plan), canonical(loads(dumps(plan)) as Dict));
  });

  test('test_load_model_normalises_labels', () => {
    addFrench();
    orderLabel("{1033: Order, '1036': Commande}");
    assert.deepEqual(tableOf(model()).get('label'), both('Order', 'Commande'));
    assert.deepEqual(columnOf(model(), 'prfx_Amount').get('label'), label('Amount'));
  });

  test('test_diff_compares_declared_languages_only', () => {
    addFrench();
    orderLabel('{1033: Order, 1036: Commande}');
    const loaded = model();
    const server = mirrorServer(loaded);
    serverTable(server).label = both('Order', 'Commande').set(1031, 'Auftrag');
    assert.deepEqual(diff(loaded, server).actions, []);
    serverTable(server).label = both('Order', 'Ordre');
    const { actions } = diff(loaded, server);
    assert.deepEqual(actions[0]?.changes, { label: [label('Ordre', 1036), label('Commande', 1036)] });
    // A saved plan (JSON, string keys) still matches the fresh one.
    const plan = { env_url: 'u', solution: 's', actions, blocked: [] };
    assert.equal(canonical(loads(dumps(plan)) as Dict), canonical(plan as unknown as Plan));
  });

  test('test_payloads_write_every_language', async () => {
    addFrench();
    assert.equal(
      dumps(makeLabel(both('Order', 'Commande'), 1033).LocalizedLabels),
      dumps([[1033, 'Order'], [1036, 'Commande']].map(([lcid, text]) => ({
        '@odata.type': 'Microsoft.Dynamics.CRM.LocalizedLabel', Label: text, LanguageCode: lcid,
      }))),
    );
     
    const flag: any = await new Applier(fakeApplyApi().api, model()).attributePayload(
      'prfx_IsUrgent', dict({ label: label('Urgent'), type: 'boolean', true_label: both('Urgent', 'Urgent') }),
    );
    const no = flag.OptionSet.FalseOption.Label.LocalizedLabels as { LanguageCode: number; Label: string }[];
    assert.deepEqual(no.map((l) => [l.LanguageCode, l.Label]), [[1033, 'No'], [1036, 'Non']]);
  });

  test('test_unprovisioned_language_is_blocked', () => {
    addFrench();
    assert.deepEqual(
      languageBlocks(model(), new Set([1033])).map((b) => [b.kind, b.name]), [['language', '1036']],
    );
  });
});
