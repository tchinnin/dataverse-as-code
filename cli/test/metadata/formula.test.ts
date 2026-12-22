import * as assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { SOLUTION_HEADER } from '../../src/core/api.ts';
import { OperationError } from '../../src/core/errors.ts';
import { dict } from '../../src/core/python.ts';
import { Applier } from '../../src/metadata/apply.ts';
import { diff } from '../../src/metadata/diff.ts';
import type { Action } from '../../src/metadata/diff.ts';
import { formulaRefs, normaliseFormula } from '../../src/metadata/formula.ts';
import type { Model } from '../../src/metadata/model.ts';
import { emptyState, normaliseColumn } from '../../src/metadata/server.ts';
import type { ServerState } from '../../src/metadata/server.ts';
import { validateModel } from '../../src/metadata/validate.ts';
import { ORDER, SampleModel, json } from '../support.ts';
import { columnOf, columnsOf, fakeApplyApi, label, loadSamples, mirrorServer, serverColumn, serverTable } from './support.ts';

const FORMULA = '    formula: "If(prfx_amount > 0, prfx_amount * 1.2)"';

describe('dvac-metadata TestFormula', () => {
  let files: SampleModel;
  let model: Model;
  let server: ServerState;
  beforeEach((t) => {
    files = new SampleModel(t as TestContext);
    model = loadSamples();
    server = mirrorServer(model);
  });
  const edit = (before: string, after: string): void => { files.edit(ORDER, before, after); };
  const hasError = (part: string): void => {
    const errors = validateModel(files.dir).errors.join('\n');
    assert.ok(errors.includes(part), `${part}\nnot in:\n${errors}`);
  };

  test('test_normalise_collapses_whitespace_outside_strings', () => {
    assert.equal(
      normaliseFormula('=If(prfx_a > 0,\n   prfx_b  &  "x  y")\n'), 'If(prfx_a > 0, prfx_b & "x  y")',
    );
  });

  test('test_refs_skip_strings_and_related_columns', () => {
    assert.deepEqual(
      formulaRefs('If("prfx_s" = prfx_Parent.prfx_name, prfx_a, \'prfx_q\')'), ['If', 'prfx_Parent', 'prfx_a'],
    );
  });

  test('test_unknown_column_in_formula', () => {
    edit(FORMULA, '    formula: "prfx_amount * prfx_rate"');
    hasError("references 'prfx_rate', which is not a column of the table");
  });

  test('test_result_type_is_required', () => {
    edit('    result_type: decimal             # attributes below follow the decimal rules\n', '');
    hasError("needs 'result_type'");
  });

  test('test_empty_formula', () => {
    edit(FORMULA, '    formula: "  "');
    hasError("non-empty 'formula'");
  });

  test('test_required_default_primary_are_refused', () => {
    for (const attribute of ['required: true', 'default: 1', 'primary: true', 'required_level: recommended']) {
      files.reset();
      edit(FORMULA, `${FORMULA}\n    ${attribute}`);
      hasError(`'${attribute.split(':')[0] ?? ''}' does not apply to a formula column`);
    }
  });

  test('test_money_result_is_refused', () => {
    edit('    result_type: decimal', '    result_type: money');
    hasError("result_type 'money' is not supported");
  });

  test('test_attributes_follow_the_result_type', () => {
    edit('    result_type: decimal', '    result_type: text');
    hasError("'precision' does not apply to type 'text'");
  });

  test('test_logical_names_must_be_lowercase', () => {
    edit(FORMULA, '    formula: "prfx_Amount * 1.2"');
    hasError("write 'prfx_amount'");
  });

  test('test_self_reference_and_cycle', () => {
    edit(FORMULA, '    formula: "prfx_amountwithtax * 2"');
    hasError('references its own column');
    files.reset();
    edit(
      FORMULA,
      '    formula: "prfx_net * 2"\n  prfx_Net:\n    label: Net\n    type: formula\n    result_type: decimal\n' +
        '    formula: "prfx_amountwithtax / 2"',
    );
    hasError('in a cycle');
  });

  test('test_formula_only_on_formula_type', () => {
    edit('    behavior: userlocal', '    behavior: userlocal\n    formula: x');
    hasError("apply only to type 'formula'");
  });

  test('test_create', () => {
    serverTable(server).columns.delete('prfx_amountwithtax');
    assert.deepEqual(diff(model, server).actions.map((a) => [a.op, a.kind, a.name, a.detail]), [
      ['create', 'formula', 'prfx_AmountWithTax', 'decimal = If(prfx_amount > 0, prfx_amount * 1.2)'],
    ]);
  });

  test('test_formula_change_is_an_update', () => {
    serverColumn(server, 'prfx_amountwithtax').set('formula', 'prfx_amount * 1.1').set('label', label('Gross'));
    const [action] = diff(model, server).actions;
    assert.deepEqual([action?.op, action?.kind, action?.type], ['update', 'formula', 'decimal']);
    assert.deepEqual(action?.changes?.formula, ['prfx_amount * 1.1', 'If(prfx_amount > 0, prfx_amount * 1.2)']);
    assert.ok(action.changes.label);
  });

  test('test_whitespace_difference_is_no_change', () => {
    columnOf(model, 'prfx_AmountWithTax').set('formula', 'If(prfx_amount > 0,\n    prfx_amount * 1.2)\n');
    assert.deepEqual(diff(model, server).actions, []);
  });

  test('test_result_type_change_is_blocked', () => {
    serverColumn(server, 'prfx_amountwithtax').set('result_type', 'integer');
    const plan = diff(model, server);
    assert.deepEqual(plan.actions, []);
    assert.deepEqual(plan.blocked.map((b) => [b.kind, b.field]), [['formula', 'result_type']]);
  });

  test('test_simple_to_formula_is_blocked_once', () => {
    serverColumn(server, 'prfx_amountwithtax').set('type', 'decimal');
    assert.deepEqual(diff(model, server).blocked.map((b) => b.field), ['type']);
  });

  test('test_server_formula_is_read_and_unmanaged_when_absent', () => {
    const col = normaliseColumn(
      json({ AttributeTypeName: { Value: 'DecimalType' }, SourceType: 3, RequiredLevel: { Value: 'None' } }),
      json({ Precision: 2, FormulaDefinition: 'If(prfx_amount > 0,\r\n prfx_amount * 1.2)' }),
    );
    assert.deepEqual(
      [col.get('type'), col.get('result_type'), col.get('formula')],
      ['formula', 'decimal', 'If(prfx_amount > 0, prfx_amount * 1.2)'],
    );
    assert.ok(!col.has('required_level'));
  });

  test('test_apply_order', () => {
    // Declared before the formula it reads: it must still be created after it.
    const columns = columnsOf(model);
    const others = [...columns];
    columns.clear();
    columns.set(
      'prfx_Net',
      dict({ label: 'Net', type: 'formula', result_type: 'decimal', formula: 'prfx_amountwithtax / 1.2' }),
    );
    for (const [name, spec] of others) columns.set(name, spec);
    const { actions } = diff(model, emptyState());
    const all = actions.map((a) => a.kind);
    const order = actions.filter((a) => a.table === 'prfx_crm_Order');
    const kinds = order.map((a) => a.kind);
    assert.ok(kinds.indexOf('lookup') < kinds.indexOf('formula'));
    assert.deepEqual(order.filter((a) => a.kind === 'formula').map((a) => a.name), ['prfx_AmountWithTax', 'prfx_Net']);
    assert.ok(all.lastIndexOf('formula') < all.indexOf('key'));
  });

  test('test_payload', async () => {
    const p = await new Applier(fakeApplyApi().api, model)
      .attributePayload('prfx_AmountWithTax', columnOf(model, 'prfx_AmountWithTax'));
    assert.equal(p['@odata.type'], 'Microsoft.Dynamics.CRM.DecimalAttributeMetadata');
    assert.deepEqual(
      [p.SourceType, p.FormulaDefinition, p.Precision], [3, 'If(prfx_amount > 0, prfx_amount * 1.2)', 2],
    );
    assert.ok(!('RequiredLevel' in p));
  });

  const create: Action = { op: 'create', kind: 'formula', table: 'prfx_crm_Order', name: 'prfx_AmountWithTax' };

  test('test_create_posts_in_solution_and_checks_the_formula', async () => {
    const { api, calls } = fakeApplyApi({
      getOrNull: () => json({ SourceType: 3, FormulaDefinition: 'If(prfx_amount > 0,\n prfx_amount * 1.2)' }),
    });
    await new Applier(api, model).run(create);
    assert.equal(calls[0]?.method, 'POST');
    assert.deepEqual(calls[0].headers, { [SOLUTION_HEADER]: 'prfx_crm_Core' });
    assert.ok(calls[1]?.path.includes('DecimalAttributeMetadata'));
  });

  test('test_rejected_formula_fails_explicitly', async () => {
    const { api, calls, waits } = fakeApplyApi({ getOrNull: () => json({ SourceType: 3, FormulaDefinition: null }) });
    await assert.rejects(
      () => new Applier(api, model).run(create),
      (error) => error instanceof OperationError && error.message.includes('was not accepted by Dataverse'),
    );
    assert.deepEqual(waits, [0, 2, 4, 8, 15, 30]);
    assert.equal(calls.filter((c) => c.method === 'GET').length, 6);
  });
});
