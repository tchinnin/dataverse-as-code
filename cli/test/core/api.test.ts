import * as assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Api, quoteQuery, retryAfter } from '../../src/core/api.ts';
import { ApiError, NetworkError } from '../../src/core/errors.ts';
import type { HttpRequest, HttpResponse } from '../../src/core/http.ts';
import type { Value } from '../../src/core/python.ts';
import { Applier } from '../../src/metadata/apply.ts';
import { readServer } from '../../src/metadata/server.ts';
import { loadSamples } from '../metadata/support.ts';
import { fakeHttp, json } from '../support.ts';

function open(answer: (request: HttpRequest) => Partial<HttpResponse>) {
  const waits: number[] = [];
  const { sent, send } = fakeHttp(answer);
  const api = new Api({ url: 'https://a-dev.crm4.dynamics.com', tenant: null }, {
    agent: 'dvac-test', debugVariable: 'DVAC_TEST_DEBUG', send,
    sleep: (seconds) => (waits.push(seconds), Promise.resolve()),
    getToken: () => [json({ accessToken: 't' }), 'fake'],
  });
  return { api, sent, waits };
}
const failure = (status: number, code: string, headers: Record<string, string> = {}): Partial<HttpResponse> => ({
  status, headers, body: JSON.stringify({ error: { code, message: 'x' } }),
});

/** Regression: a 404 must never be retried (it used to stall plan ~150 s per new table). */
describe('dvac-metadata TestApiPerformance', () => {
  test('test_not_found_is_not_retried', async () => {
    const { api, sent, waits } = open(() => failure(404, '0x80060888'));
    assert.equal(await api.getOrNull("EntityDefinitions(LogicalName='prfx_x')"), null);
    assert.deepEqual([sent.length, waits], [1, []]);
  });

  test('test_lock_contention_is_retried', async () => {
    const { api, sent, waits } = open(() => ({ status: 400, body: '{"error": {"message": "Cannot start another customization"}}' }));
    await assert.rejects(() => api.get('EntityDefinitions'), ApiError);
    assert.equal(sent.length, 6);
    assert.deepEqual(waits, [10, 20, 30, 40, 50]);
  });

  test('test_retry_after_in_seconds_or_as_a_date', () => {
    const wait = retryAfter(new Date(Date.now() + 60_000).toUTCString());
    assert.ok(wait >= 58 && wait <= 60, String(wait));
    const cases: [string | undefined, number][] = [
      [undefined, 0], ['', 0], ['0', 0], ['7', 7], ['2.5', 3], ['soon', 0], ['-4', 0], ['Wed, 21 Oct 2015 07:28:00 GMT', 0],
    ];
    for (const [value, seconds] of cases) assert.equal(retryAfter(value), seconds, value);
  });

  test('test_solution_and_consistency_headers', async () => {
    const { api, sent } = open(() => ({
      status: 204, headers: { 'odata-entityid': 'https://x/api/data/v9.2/GlobalOptionSetDefinitions(abc)' },
    }));
    const applier = new Applier(api, loadSamples());
    const name = 'prfx_crm_choice_Industry';
    await applier.run({ op: 'create', kind: 'choice', name });
    assert.equal(await applier.choiceId(name), 'abc'); // the id of the response: no read after the write
    assert.equal(sent.length, 1);
    const headers = sent[0]?.headers ?? {};
    assert.equal(headers['MSCRM.SolutionUniqueName'], 'prfx_crm_Core');
    assert.ok(!('MSCRM.SolutionName' in headers));
    assert.ok(!('Consistency' in headers));
    api.strong = true;
    await api.get('EntityDefinitions');
    assert.equal(sent[1]?.headers.Consistency, 'Strong');
  });

  test('test_missing_custom_table_costs_no_request', async () => {
    const requested: string[] = [];
    const answer = (path: string, value: Value): Promise<Value> => (requested.push(path), Promise.resolve(value));
    const state = await readServer(
      {
        url: 'https://a-dev.crm4.dynamics.com',
        query: (path) => path,
        get: (path) => answer(path, null),
        getOrNull: (path) => answer(path, null),
        getAll: async (path) =>
          (await answer(path, path.startsWith('solutions') ? [json({ solutionid: 's1', ismanaged: false })] : [])) as Value[],
      },
      loadSamples(),
    );
    assert.equal(state.tables.size, 0);
    // solution, components, choices list, tables list, many-to-many relationships, and the one table that isn't the publisher's
    assert.equal(requested.length, 6);
  });
});

describe('core Web API client', () => {
  test('waits what Retry-After asks', async () => {
    let calls = 0;
    const { api, waits } = open(() => (calls++ ? { body: '{"a": 1}' } : failure(429, 'x', { 'retry-after': '7' })));
    assert.deepEqual(await api.get('x'), json({ a: 1 }));
    assert.deepEqual(waits, [7]);
  });

  test('a service that is away for a moment is asked again for a read, never for a write', async () => {
    const { api, waits } = open(() => ({ status: 503, body: '<html><title>Away</title></html>' }));
    await assert.rejects(() => api.request('POST', 'x', {}), /503 {2}x: a web page \(Away\)/);
    assert.deepEqual(waits, []);
    await assert.rejects(() => api.get('x'), ApiError);
    assert.equal(waits.length, 5);
  });

  test('a read whose connection is lost is sent once more, a write is not', async () => {
    let calls = 0;
    const lossy = (failures: number): Api => {
      calls = 0;
      return open(() => {
        if (calls++ < failures) throw new NetworkError('timed out', true);
        return { body: '{"a": 1}' };
      }).api;
    };
    assert.deepEqual(await lossy(1).get('x'), json({ a: 1 }));
    await assert.rejects(() => lossy(2).get('x'), NetworkError);
    assert.equal(calls, 2);
    await assert.rejects(() => lossy(1).request('POST', 'x', {}), NetworkError);
    assert.equal(calls, 1);
  });

  test('a deadlock is retried, another SQL error is not', async () => {
    const sql = (number: number): Partial<HttpResponse> => ({
      status: 500, body: JSON.stringify({ error: { code: '0x80044150', message: `Sql error: Generic SQL error. Sql Number: ${number}` } }),
    });
    let calls = 0;
    const deadlock = open(() => (calls++ ? { body: '{"a": 1}' } : sql(1205)));
    assert.deepEqual(await deadlock.api.request('POST', 'x', {}), json({ a: 1 }));
    assert.deepEqual(deadlock.waits, [10]);
    const other = open(() => sql(2627));
    await assert.rejects(() => other.api.request('POST', 'x', {}), ApiError);
    assert.equal(other.sent.length, 1);
  });

  test('a user who is not in the environment is an answer, not a lock', async () => {
    const { api, sent, waits } = open(() => failure(403, '0x80072560'));
    await assert.rejects(() => api.get('x'), /refuses the account/);
    assert.deepEqual([sent.length, waits], [1, []]);
  });

  test('a web page instead of JSON is explained', async () => {
    const { api } = open(() => ({ body: '<!DOCTYPE html><title>Sign in</title>' }));
    await assert.rejects(() => api.get('x'), (e) => e instanceof NetworkError && /a web page \(Sign in\).*proxy/.test(e.message));
  });

  test('a next page elsewhere is not followed', async () => {
    const { api, sent } = open(() => ({ body: JSON.stringify({ value: [1], '@odata.nextLink': 'https://a-dev.crm4.dynamics.com.evil.example/x' }) }));
    await assert.rejects(() => api.getAll('x'), /refusing to follow/);
    assert.equal(sent.length, 1);
  });

  test('reads every page', async () => {
    const next = 'https://a-dev.crm4.dynamics.com/api/data/v9.2/x?$skiptoken=%3Ccookie%3E';
    const { api, sent } = open(({ url }) => ({
      body: url === next ? '{"value": [2]}' : JSON.stringify({ value: [1], '@odata.nextLink': next }),
    }));
    assert.deepEqual(await api.getAll('x?$select=a b'), [1, 2]);
    assert.deepEqual(sent.map((r) => r.url), ['https://a-dev.crm4.dynamics.com/api/data/v9.2/x?$select=a%20b', next]);
  });

  test('encodes a query as the Python tool did', () => {
    assert.equal(quoteQuery("$filter=n eq 'É+a/b;c' and x:y"), "$filter=n%20eq%20'%C3%89%2Ba/b;c'%20and%20x%3Ay");
  });
});
