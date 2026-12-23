import * as assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Api } from '../../src/core/api.ts';
import type { Dict } from '../../src/core/python.ts';
import { get, str } from '../../src/core/python.ts';
import { bypassHeaders } from '../../src/data/apply.ts';
import { diff } from '../../src/data/diff.ts';
import type { Action, DataDiff } from '../../src/data/diff.ts';
import { compose } from '../../src/data/model.ts';
import { keyAddress, readServer, typedToken } from '../../src/data/server.ts';
import type { ServerApi } from '../../src/data/server.ts';
import { sameValue } from '../../src/data/values.ts';
import { includes, json } from '../support.ts';
import {
  DEV_URL, EU, PARAMETER, REGION, SAMPLES, diffParameters, entity, modelOf, reference, resolved, serverOf, spec, tableState,
} from './support.ts';
import { referenceId } from '../../src/data/model.ts';

const only = ({ actions }: DataDiff): Action => {
  assert.equal(actions.length, 1);
  return actions[0] as Action;
};
const reason = ({ blocked }: DataDiff): string => blocked[0]?.reason ?? '';
const bodyOf = (a: Action | undefined) => (a && 'body' in a ? a.body : undefined);
const A1 = { prfx_parameterid: 'g1', prfx_code: 'A', prfx_value: '1' };

describe('dvac-data TestDiff', () => {
  test('test_create', () => {
    const a = only(diffParameters([{ prfx_code: 'A', prfx_value: '1', prfx_tags: [2, 1], prfx_count: null }]));
    assert.deepEqual([a.op, a.row, bodyOf(a)], ['create', 'prfx_code="A"', { prfx_code: 'A', prfx_value: '1', prfx_tags: '2,1' }]);
  });

  test('test_no_change', () => {
    const existing = {
      prfx_parameterid: 'g1', prfx_code: 'a', prfx_value: '1', prfx_rate: 2.0, prfx_since: '2024-01-31T00:00:00Z', prfx_tags: '1,2',
      prfx_on: false,
    };
    const row = { prfx_code: 'a', prfx_value: '1', prfx_rate: 2, prfx_since: '2024-01-31', prfx_tags: [2, 1], prfx_on: false };
    assert.deepEqual(diffParameters([row], { state: { rows: [existing] } }).actions, []);
  });

  test('test_update_lists_old_and_new', () => {
    const a = only(diffParameters([{ prfx_code: 'A', prfx_value: '2' }], { state: { rows: [A1] } }));
    assert.deepEqual(a, {
      op: 'update', table: 'prfx_parameter', set: 'prfx_parameters', row: 'prfx_code="A"', body: { prfx_value: '2' }, links: {}, id: 'g1',
      changes: { prfx_value: ['"1"', '"2"'] }, unset: [],
    });
  });

  test('test_key_matches_case_insensitively', () => {
    const { actions } = diffParameters([{ prfx_code: 'A', prfx_value: '1' }], { state: { rows: [{ ...A1, prfx_code: 'a' }] } });
    assert.deepEqual(actions.map((a) => a.op), ['update'], 'only the case of the key differs');
  });

  test('test_date_key_matches_however_it_is_written', () => {
    const key = ['prfx_since'];
    const token = (value: string): string => typedToken(PARAMETER, new Map([['prfx_since', value]]), key);
    for (const [written, stored] of [['2024-01-31T09:00:00+01:00', '2024-01-31T08:00:00Z'], ['2024-01-31', '2024-01-31T00:00:00Z']] as const) {
      assert.equal(token(written), token(stored));
      assert.notEqual(token('2024-02-01'), token(stored));
      const model = modelOf(spec('prfx_parameter', [{ prfx_since: written }], { key }));
      const state = { ...tableState(), rows: new Map([[token(stored), json({ prfx_parameterid: 'g1', prfx_since: stored })]]) };
      assert.deepEqual(diff(model, serverOf({ prfx_parameter: state })).actions, []);
    }
  });

  test('test_reference_to_an_existing_row_is_bound_by_guid', () => {
    const references = resolved([EU, { id: 'R-EU' }]);
    const row = { prfx_code: 'A', prfx_regionid: EU };
    assert.equal(bodyOf(only(diffParameters([row], { references })))?.['prfx_RegionId@odata.bind'], '/prfx_regions(R-EU)');
    const rows = [{ prfx_parameterid: 'g1', prfx_code: 'A', _prfx_regionid_value: 'r-eu' }];
    assert.deepEqual(diffParameters([row], { references, state: { rows } }).actions, []);
  });

  test('test_reference_to_a_row_this_plan_creates_is_linked_after', () => {
    const model = modelOf(spec('prfx_parameter', [{ prfx_code: 'A', prfx_regionid: EU }]), spec('prfx_region', [{ prfx_code: 'EU' }]));
    const server = serverOf({ prfx_region: tableState(), prfx_parameter: tableState() }, resolved([EU, { id: null }]));
    const { actions } = diff(model, server);
    assert.deepEqual(actions.map((a) => a.table), ['prfx_region', 'prfx_parameter']);
    const [, a] = actions;
    assert.ok(a?.op === 'create');
    assert.deepEqual(a.links, { prfx_RegionId: { set: 'prfx_regions', row: 'prfx_region[prfx_code="EU"]' } });
    includes(a.display.prfx_regionid ?? '', 'created by this plan');
  });

  test('test_missing_reference_is_blocked', () => {
    includes(reason(diffParameters([{ prfx_code: 'A', prfx_regionid: EU }], { references: resolved([EU, { id: null }]) })), 'not found');
  });

  test('test_owner_by_match', () => {
    const team = { ref: 'team', match: { name: 'Config Admins' } };
    const plan = diffParameters([{ prfx_code: 'A', ownerid: team }], { references: resolved([team, { id: 'T1' }]) });
    assert.equal(bodyOf(only(plan))?.['ownerid@odata.bind'], '/teams(T1)');
    const other = diffParameters([{ prfx_code: 'A', ownerid: EU }], { references: resolved([EU, { id: 'R' }]) });
    includes(reason(other), 'systemuser or team');
  });

  test('test_clearing_a_lookup_removes_the_reference', () => {
    const rows = [{
      prfx_parameterid: 'g1', prfx_code: 'A', _prfx_regionid_value: 'r1',
      '_prfx_regionid_value@OData.Community.Display.V1.FormattedValue': 'Europe',
    }];
    const a = only(diffParameters([{ prfx_code: 'A', prfx_regionid: null }], { state: { rows } }));
    assert.ok(a.op === 'update');
    assert.deepEqual([a.unset, a.changes.prfx_regionid], [['prfx_RegionId'], ['Europe', 'null']]);
  });

  test('test_value_errors_are_blocked', () => {
    const row = { prfx_code: 'A', prfx_count: '3', prfx_unknown: 1, prfx_image: 'x', prfx_regionid: 'EU', prfx_value: EU };
    const { blocked } = diffParameters([row], { references: resolved([EU, { id: 'R' }]) });
    const expected = {
      prfx_count: 'expects an integer', prfx_unknown: 'not found on prfx_parameter', prfx_image: 'not supported',
      prfx_regionid: 'takes a reference', prfx_value: 'needs a lookup column',
    };
    for (const [field, part] of Object.entries(expected)) includes(blocked.find((b) => b.field === field)?.reason ?? '', part);
  });

  test('test_table_errors_block_the_table', () => {
    const plan = diffParameters([{ prfx_code: 'A' }], { state: { error: 'no alternate key' } });
    assert.deepEqual([plan.actions, reason(plan)], [[], 'no alternate key']);
  });

  test('test_deactivate_rows_missing_from_the_file', () => {
    const [kept, old, gone] = [['g1', 'A', 1], ['g2', 'OLD', 0], ['g3', 'GONE', 1]]
      .map(([id, code, state]) => ({ prfx_parameterid: id, prfx_code: code, statecode: state }));
    assert.ok(kept && old && gone);
    const { actions } = diffParameters([{ prfx_code: 'A' }], {
      settings: { deletion: 'deactivate', delete_filter: 'all' },
      state: { rows: [kept], filtered: [kept, old, gone], states: { active: [0, 1], inactive: [1, 2] } },
    });
    assert.deepEqual(actions.map((a) => [a.op, a.row, bodyOf(a)]), [
      ['activate', 'prfx_code="A"', { statecode: 0, statuscode: 1 }], ['deactivate', 'prfx_code="OLD"', { statecode: 1, statuscode: 2 }],
    ]);
  });

  const DELETE = { deletion: 'delete', delete_filter: 'all' };
  test('test_delete_rows_missing_from_the_file', () => {
    const cascade = [{ table: 'prfx_child', column: 'prfx_parameterid', behavior: 'cascade' }];
    const a = only(diffParameters([], { settings: DELETE, state: { cascade, filtered: [{ prfx_parameterid: 'g2', prfx_code: 'OLD' }] } }));
    assert.ok(a.op === 'delete');
    assert.deepEqual([a.id, a.cascade], ['g2', cascade]);
  });

  test('test_row_outside_the_filter_warns', () => {
    const { actions, warnings } = diffParameters([{ prfx_code: 'A', prfx_value: '1' }], {
      settings: { ...DELETE, delete_filter: 'prfx_origin eq 1' }, state: { rows: [A1], filtered: [] },
    });
    assert.deepEqual(actions, []);
    includes(warnings[0]?.message ?? '', 'will not delete it');
  });

  test('test_bypass_is_reported_and_needs_the_privilege', () => {
    const bypass = {
      steps: [{ name: 'Validate', message: 'Create', mode: 'sync', stage: 'pre-operation' }], workflows: [], flows: [],
    };
    const plan = (modes: string[], privilege: boolean) =>
      diffParameters([{ prfx_code: 'A' }], { settings: { bypass: modes }, state: { bypass }, privilege });
    const allowed = plan(['sync'], true);
    assert.deepEqual([allowed.bypass[0]?.steps, allowed.blocked], [bypass.steps, []]);
    includes(reason(plan(['sync'], false)), 'prvBypassCustomBusinessLogic');
    assert.deepEqual(plan(['flows'], false).blocked, [], 'flows need no privilege');
  });

  test('test_no_bypass_section_without_changes', () => {
    const plan = diffParameters([], { settings: { bypass: ['sync'] }, state: { bypass: { steps: [], workflows: [], flows: [] } } });
    assert.deepEqual(plan.bypass, []);
  });

  test('test_deletes_run_last_and_children_first', () => {
    const model = modelOf(spec('prfx_region', [], DELETE), spec('prfx_parameter', [{ prfx_code: 'A', prfx_regionid: EU }], DELETE));
    const server = serverOf({
      prfx_region: tableState({ filtered: [{ prfx_regionid: 'r1', prfx_code: 'EU' }] }),
      prfx_parameter: tableState({ filtered: [{ prfx_parameterid: 'p9', prfx_code: 'Z' }] }),
    }, resolved([EU, { id: 'r1' }]));
    assert.deepEqual(diff(model, server).actions.map((a) => [a.op, a.table]), [
      ['create', 'prfx_parameter'], ['delete', 'prfx_parameter'], ['delete', 'prfx_region'],
    ]);
  });
});

/** Answers the reads of readServer from table definitions and rows. */
class FakeApi implements ServerApi {
  readonly paths: string[] = [];
  private readonly entities: Record<string, Dict>;
  private readonly rows: Record<string, Dict[]>;
  constructor(entities: Record<string, Dict>, rows: Record<string, Dict[]> = {}) {
    this.entities = entities;
    this.rows = rows;
  }
  query = (path: string, options: Record<string, string>): string => new Api({ url: DEV_URL, tenant: null }, { agent: '', debugVariable: '' }).query(path, options);
  get = (): Promise<Dict> => Promise.resolve(new Map());
  getOrNull = (path: string): Promise<Dict | null> => {
    this.paths.push(path);
    const [name = '', code = ''] = path.split("'").filter((_, i) => i < 2);
    if (name.startsWith('EntityDefinitions')) return Promise.resolve(this.entities[code] ?? null);
    return Promise.resolve(this.rows[name.split('(')[0] ?? '']?.find((r) => get(r, 'prfx_code') === code) ?? null);
  };
  getAll = (path: string): Promise<Dict[]> => {
    if (!path.startsWith('http')) return Promise.resolve([]);
    const address = decodeURIComponent(path);
    this.paths.push(address);
    const rows = this.rows[/v9\.2\/(\w+)/.exec(address)?.[1] ?? ''] ?? [];
    return Promise.resolve(rows.filter((r) => !address.includes('$filter') || address.includes(`'${str(get(r, 'prfx_code'))}'`)));
  };
}

describe('dvac-data TestReadServer', () => {
  test('test_reads_rows_and_references_then_diffs', async () => {
    const text = { prfx_code: 'StringType', prfx_name: 'StringType' };
    const api = new FakeApi({
      prfx_region: entity('prfx_region', 'prfx_regions', text),
      prfx_parameter: entity('prfx_parameter', 'prfx_parameters', {
        prfx_code: 'StringType', prfx_value: 'StringType', prfx_origin: 'PicklistType', prfx_regionid: 'LookupType',
      }, [['prfx_regionid', 'prfx_region', 'prfx_RegionId']]),
    }, {
      prfx_regions: [json({ prfx_regionid: 'R-EU', prfx_code: 'EU', prfx_name: 'Europe' })],
      prfx_parameters: [json({ prfx_parameterid: 'P1', prfx_code: 'MAX_RETRY', prfx_value: '3', prfx_origin: 100000000, _prfx_regionid_value: 'r-eu' })],
    });
    const model = { stage: 'dev', tables: compose(SAMPLES, 'dev') };
    Object.assign(model.tables.get('prfx_parameter') ?? {}, { deletion: 'none', bypass: [] });
    const server = await readServer(api, model, 'U1');
    assert.deepEqual(server.references.get(referenceId(reference(EU))), { id: 'R-EU' });
    const { actions, blocked } = diff(model, server);
    assert.deepEqual(blocked, []);
    assert.deepEqual(actions.map((a) => [a.op, a.table, a.row]), [
      ['create', 'prfx_region', 'prfx_code="NA"'], ['create', 'prfx_parameter', 'prfx_code="SUPPORT_EMAIL"'],
    ]);
    assert.ok(api.paths.some((p) => p.includes("prfx_regions(prfx_code='EU')")));
    const selected = api.paths.filter((p) => p.includes('/prfx_parameters?')).map((p) => /\$select=([^&]*)/.exec(p)?.[1]?.split(',') ?? []);
    assert.ok(selected.some((columns) => columns.includes('_prfx_regionid_value')));
    assert.ok(!selected.some((columns) => columns.includes('prfx_regionid')));
  });

  test('test_missing_table_and_inactive_key_block', async () => {
    const api = new FakeApi({ prfx_region: entity('prfx_region', 'prfx_regions', { prfx_code: 'StringType' }, [], 'Failed') });
    const { tables } = await readServer(api, { stage: 'dev', tables: compose(SAMPLES, 'dev') }, 'U1');
    includes(tables.get('prfx_region')?.error ?? '', 'Failed, not Active');
    includes(tables.get('prfx_parameter')?.error ?? '', 'not found in the environment');
  });
});

describe('dvac-data TestHelpers', () => {
  test('test_key_segment_quotes_and_encodes', () => {
    assert.equal(keyAddress(REGION, new Map([['prfx_code', "O'Neil & co"]])), "prfx_code='O''Neil%20%26%20co'");
  });

  test('test_query_options_are_encoded', () => {
    const api = new Api({ url: DEV_URL, tenant: null }, { agent: '', debugVariable: '' });
    assert.equal(
      api.query('prfx_regions', { select: 'a,b', filter: "prfx_code eq 'A&B'", top: '' }),
      `${DEV_URL}/api/data/v9.2/prfx_regions?$select=a,b&$filter=prfx_code%20eq%20'A%26B'`,
    );
  });

  test('test_bypass_headers_combine', () => {
    assert.deepEqual(bypassHeaders(['sync', 'async', 'flows']), {
      'MSCRM.BypassBusinessLogicExecution': 'CustomSync,CustomAsync', 'MSCRM.SuppressCallbackRegistrationExpanderJob': 'true',
    });
  });

  test('test_datetimes_compare_in_utc', () => {
    assert.ok(sameValue('2024-01-31T09:00:00+01:00', '2024-01-31T08:00:00Z', 'DateTimeType'));
    assert.ok(!sameValue('2024-01-31T09:00:00Z', '2024-01-31T08:00:00Z', 'DateTimeType'));
    assert.ok(!sameValue('2024-13-31T09:00:00Z', '2024-01-31T08:00:00Z', 'DateTimeType'), 'not a date');
    assert.ok(sameValue(null, '', 'StringType'));
  });
});
