import * as assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ApiError, NetworkError } from '../../src/core/errors.ts';
import type { Json } from '../../src/core/json.ts';
import { dumps } from '../../src/core/json.ts';
import type { Dict } from '../../src/core/python.ts';
import { Applier, RowFailure, UnknownOutcome, groupsOf, stepsOf } from '../../src/data/apply.ts';
import type { Step, WriteApi } from '../../src/data/apply.ts';
import { nextCommand } from '../../src/data/commands.ts';
import type { Action, Bypass, CreateRow, DeleteRow, UpdateRow } from '../../src/data/diff.ts';
import { doubleConfirmation } from '../../src/data/diff.ts';
import { dvac, excludes, includes, json } from '../support.ts';
import { SAMPLES } from './support.ts';

const TABLE = { table: 'prfx_parameter', set: 'prfx_parameters' };
const REGION_LINK = { prfx_RegionId: { set: 'prfx_regions', row: 'prfx_region[EU]' } };
const creates = (codes: string, links: CreateRow['links'] = {}): CreateRow[] =>
  Array.from(codes, (c) => ({ op: 'create', ...TABLE, row: c, body: { prfx_code: c }, links, display: {} }));
const REGION: CreateRow = { op: 'create', table: 'prfx_region', set: 'prfx_regions', row: 'EU', body: { prfx_code: 'EU' }, links: {}, display: {} };
const updates = (codes: string, unset: string[] = [], empty = ''): UpdateRow[] =>
  Array.from(codes, (c) => ({
    op: 'update', ...TABLE, row: c, id: `g${c}`, body: empty.includes(c) ? {} : { prfx_value: c }, links: {}, changes: {}, unset,
  }));
const deletes = (codes: string): DeleteRow[] =>
  Array.from(codes, (c) => ({ op: 'delete', table: 'prfx_region', set: 'prfx_regions', row: c, id: `r${c}`, cascade: [] }));

type Call = [method: string, path: string, body: unknown];
type Failure = (method: string, path: string, rows: unknown[]) => Error | null;

/** Answers which tables have the bulk messages, and records every write. */
class BulkApi implements WriteApi {
  readonly calls: Call[] = [];
  readonly headers: unknown[] = [];
  private created = 0;
  private readonly setup: { messages?: string[]; type?: string; fail?: Failure };
  constructor(setup: { messages?: string[]; type?: string; fail?: Failure } = {}) {
    this.setup = setup;
  }
  query = (path: string): string => path;
  get = (path: string): Promise<Dict> => {
    const { messages = ['CreateMultiple', 'UpdateMultiple'], type = 'Standard' } = this.setup;
    return Promise.resolve(json(path.startsWith('EntityDefinitions')
      ? { PrimaryIdAttribute: `${path.split("'")[1] ?? ''}id`, TableType: type }
      : { value: messages.map((name) => ({ sdkmessageid: { name } })) }));
  };
  private record(method: string, path: string, body: Json, options: unknown): any[] {
    const sent = body === undefined ? null : JSON.parse(dumps(body));
    const rows: any[] = sent?.Targets ?? (sent ? [sent] : []);
    this.headers.push(options);
    this.calls.push([method, path, sent]);
    const error = this.setup.fail?.(method, path, rows.map((r) => r.prfx_code));
    if (error) throw error;
    return rows;
  }
  request = (method: string, path: string, body?: Json, options?: object): Promise<Dict> => new Promise((resolve) => {
    const rows = this.record(method, path, body, options);
    resolve(json(path.endsWith('CreateMultiple') ? { Ids: rows.map(() => `id${++this.created}`) } : {}));
  });
  requestId = (method: string, path: string, body?: Json, options?: object): Promise<string> => new Promise((resolve) => {
    this.record(method, path, body, options);
    resolve(`id${++this.created}`);
  });
  /** The calls in short: message or path, then the rows of a batch. */
  get short(): unknown[][] {
    return this.calls.map(([method, path, body]) => {
      const targets = (body as { Targets?: any[] } | null)?.Targets;
      return targets ? [method, path.split('.').at(-1), targets.map((x) => x.prfx_code ?? x.prfx_parameterid)] : [method, path, body];
    });
  }
}

async function applyAll(api: BulkApi, actions: Action[], batchSize?: number, bypass: Bypass[] = []) {
  const applier = new Applier(api, { bypass }, batchSize);
  const done: string[] = [];
  await applier.run(stepsOf(actions), (op, a) => done.push(`${op} ${a.row}`));
  return { done, requests: applier.requests };
}
const badRow = (code: string): Failure => (_method, _path, rows) =>
  rows.includes(code) ? new ApiError(400, '0x80040237', `duplicate ${code}`, 'x') : null;
const SYNC: Bypass = { table: 'prfx_parameter', modes: ['sync'] };
const BYPASSED = { 'MSCRM.BypassBusinessLogicExecution': 'CustomSync' };

describe('dvac-data TestApplier', () => {
  test('test_creates_then_links_then_removals_with_bypass_headers', async () => {
    const api = new BulkApi();
    await applyAll(api, [REGION, ...creates('A', REGION_LINK), ...deletes('X')], undefined, [SYNC]);
    assert.deepEqual(api.calls, [
      ['POST', 'prfx_regions', { prfx_code: 'EU' }], ['POST', 'prfx_parameters', { prfx_code: 'A' }],
      ['PATCH', 'prfx_parameters(id2)', { 'prfx_RegionId@odata.bind': '/prfx_regions(id1)' }],
      ['DELETE', 'prfx_regions(rX)', null],
    ]);
    assert.deepEqual(api.headers, [{ headers: {} }, { headers: BYPASSED }, { headers: { ...BYPASSED, 'If-Match': '*' } }, { headers: {} }]);
  });
});

describe('dvac-data TestBulkApply', () => {
  test('test_creates_go_in_one_create_multiple_then_links_in_one_update_multiple', async () => {
    const api = new BulkApi();
    const { done, requests } = await applyAll(api, [REGION, ...creates('ABC', REGION_LINK)]);
    assert.deepEqual(api.short, [
      ['POST', 'prfx_regions', { prfx_code: 'EU' }], ['POST', 'CreateMultiple', ['A', 'B', 'C']],
      ['POST', 'UpdateMultiple', ['id2', 'id3', 'id4']],
    ]);
    assert.equal(requests, 3);
    assert.deepEqual(done, ['create EU', 'create A', 'create B', 'create C', 'link A', 'link B', 'link C']);
  });

  test('the links of a key are sent with the row, never after', async () => {
    const api = new BulkApi();
    const rows = creates('AB').map((a): CreateRow => ({ ...a, key_links: REGION_LINK }));
    await applyAll(api, [REGION, ...rows]);
    const bind = { 'prfx_RegionId@odata.bind': '/prfx_regions(id1)' };
    assert.deepEqual((api.calls[1]?.[2] as { Targets: object[] }).Targets.map((r) => bind['prfx_RegionId@odata.bind'] === (r as typeof bind)['prfx_RegionId@odata.bind']), [true, true]);
    assert.equal(api.calls.length, 2);
    await assert.rejects(applyAll(new BulkApi(), rows.slice(0, 1)), RowFailure);
  });

  test('test_targets_carry_the_odata_type_and_the_primary_key', async () => {
    const api = new BulkApi();
    await applyAll(api, updates('AB'), undefined, [SYNC]);
    const [[, path, body] = []] = api.calls;
    assert.equal(path, 'prfx_parameters/Microsoft.Dynamics.CRM.UpdateMultiple');
    assert.deepEqual((body as { Targets: unknown[] }).Targets[0], {
      '@odata.type': 'Microsoft.Dynamics.CRM.prfx_parameter', prfx_parameterid: 'gA', prfx_value: 'A',
    });
    assert.deepEqual(api.headers[0], { headers: BYPASSED });
  });

  test('test_a_failed_batch_is_halved_until_the_failing_row_is_alone', async () => {
    const api = new BulkApi({ fail: badRow('C') });
    await assert.rejects(applyAll(api, creates('ABCD')), (e) => e instanceof RowFailure && e.action.row === 'C' && !e.unknown);
    assert.deepEqual(api.short, [
      ['POST', 'CreateMultiple', ['A', 'B', 'C', 'D']], // rolled back
      ['POST', 'CreateMultiple', ['A', 'B']], // written
      ['POST', 'CreateMultiple', ['C', 'D']], // rolled back
      ['POST', 'prfx_parameters', { prfx_code: 'C' }], // alone: the real error, then stop
    ]);
  });

  test('test_rows_after_the_failing_one_are_not_sent', async () => {
    const api = new BulkApi({ fail: badRow('A') });
    await assert.rejects(applyAll(api, creates('ABCD')), RowFailure);
    assert.deepEqual(api.short.at(-1), ['POST', 'prfx_parameters', { prfx_code: 'A' }]);
  });

  test('test_batches_follow_the_batch_size', async () => {
    const api = new BulkApi();
    await applyAll(api, creates('ABCDE'), 2);
    assert.deepEqual(api.short, [
      ['POST', 'CreateMultiple', ['A', 'B']], ['POST', 'CreateMultiple', ['C', 'D']], ['POST', 'prfx_parameters', { prfx_code: 'E' }],
    ]);
  });

  const paths = (api: BulkApi): string[] => api.calls.map(([, path]) => path);
  test('test_batch_size_one_is_row_by_row', async () => {
    const api = new BulkApi();
    await applyAll(api, creates('AB'), 1);
    assert.deepEqual(paths(api), ['prfx_parameters', 'prfx_parameters']);
  });

  test('test_unsupported_or_elastic_tables_go_row_by_row', async () => {
    for (const api of [new BulkApi({ messages: [] }), new BulkApi({ type: 'Elastic' })]) {
      await applyAll(api, creates('AB'));
      assert.deepEqual(paths(api), ['prfx_parameters', 'prfx_parameters']);
    }
  });

  test('test_a_message_that_never_works_in_bulk_is_dropped', async () => {
    const api = new BulkApi({ fail: (_m, path) => (path.includes('Multiple') ? new ApiError(400, null, 'bulk refused', path) : null) });
    const { done } = await applyAll(api, creates('ABCDEF'), 2);
    assert.equal(done.length, 6);
    assert.equal(paths(api).filter((p) => p.includes('CreateMultiple')).length, 1);
  });

  test('test_no_answer_stops_without_splitting', async () => {
    for (const error of [new NetworkError('timed out'), new ApiError(504, null, 'gateway timeout', 'x'), new ApiError(0, null, 'retries exhausted', 'x')]) {
      const api = new BulkApi({ fail: () => error });
      await assert.rejects(applyAll(api, creates('ABC')), (e) => e instanceof UnknownOutcome && e.actions.length === 3);
      assert.equal(api.calls.length, 1);
    }
  });

  test('test_lookup_removals_and_deletes_stay_row_by_row', async () => {
    const api = new BulkApi();
    const { done } = await applyAll(api, [...updates('ABC', ['prfx_RegionId'], 'C'), ...deletes('XY')]);
    assert.deepEqual(api.short, [
      ['DELETE', 'prfx_parameters(gC)/prfx_RegionId/$ref', null],
      ['POST', 'UpdateMultiple', ['gA', 'gB']],
      ['DELETE', 'prfx_parameters(gA)/prfx_RegionId/$ref', null],
      ['DELETE', 'prfx_parameters(gB)/prfx_RegionId/$ref', null],
      ['DELETE', 'prfx_regions(rX)', null],
      ['DELETE', 'prfx_regions(rY)', null],
    ]);
    assert.equal(done.length, 5);
  });

  test('test_no_answer_to_a_lookup_removal_is_an_unknown_outcome', async () => {
    const api = new BulkApi({ fail: (method) => (method === 'DELETE' ? new NetworkError('timed out') : null) });
    await assert.rejects(applyAll(api, updates('AB', ['prfx_RegionId'])), (e) => e instanceof RowFailure && e.action.row === 'A' && e.unknown);
  });

  test('test_groups_keep_the_apply_order', () => {
    const steps = ([
      ['activate', 't1'], ['create', 't1'], ['update', 't1'], ['create', 't1'], ['create', 't2'], ['link', 't1'], ['delete', 't2'],
    ] as const).map(([op, table]) => ({ op, action: { table } }) as Step);
    assert.deepEqual(groupsOf(steps).map(({ op, table, actions }) => [op, table, actions.length]), [
      ['activate', 't1', 1], ['create', 't1', 2], ['update', 't1', 1], ['create', 't2', 1], ['link', 't1', 1], ['delete', 't2', 1],
    ]);
  });
});

describe('dvac-data TestFailures', () => {
  test('test_missing_plan_file', async () => {
    const { code, out } = await dvac('data', 'apply', SAMPLES, '--plan-file', `${SAMPLES}/absent.json`, '--stage', 'dev');
    assert.equal(code, 1);
    includes(out, 'STATUS: error\nREASON: no plan file at ');
  });
});

describe('dvac-data TestPlanFooter', () => {
  test('test_outside_dev_the_confirmations_are_placeholders', () => {
    const next = nextCommand('data', { stage: 'prod', actions: deletes('X') }, 'p.json', {});
    includes(next, '--stage prod');
    includes(next, '--confirm-url <URL TYPED BY THE USER> --confirm-deletes <COUNT TYPED BY THE USER>');
    assert.deepEqual(doubleConfirmation(deletes('X')), ['delete prfx_region[X]']);
  });

  test('test_dev_needs_no_typed_confirmation', () => {
    const actions = creates('A');
    excludes(nextCommand('data', { stage: 'dev', actions }, 'p.json', {}), '--confirm-url');
    assert.deepEqual(doubleConfirmation(actions), []);
  });
});
