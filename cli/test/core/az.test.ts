import * as assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { azAnswer, azToken, refusedAccount } from '../../src/core/az.ts';
import { GuardError, MissingToolError } from '../../src/core/errors.ts';
import { get } from '../../src/core/python.ts';
import type { Value } from '../../src/core/python.ts';
import { json } from '../support.ts';

const TENANT = '11111111-1111-1111-1111-111111111111';
const OTHER = '22222222-2222-2222-2222-222222222222';

const account = (id: string, tenantId: string, user: string, isDefault = false): Value =>
  json({ id, name: id, tenantId, isDefault, state: 'Enabled', user: { name: user } });

/** azToken with a fake `az`; a call that contains a word of `fail` is refused. */
function run(accounts: Value[], fail: string[] = [], tenant: string | null = TENANT) {
  const calls: (readonly string[])[] = [];
  const [data, session, others] = azToken('https://a-dev.crm4.dynamics.com', tenant, (args) => {
    calls.push(args);
    if (args[1] === 'list') return accounts;
    if (fail.some((f) => args.includes(f))) throw new GuardError('az failed');
    return json({ accessToken: 'tok', expires_on: 0 });
  });
  return { last: calls.at(-1) ?? [], data, session, others };
}

/** A wrong active az tenant must not force a new login when a session in the target tenant
 * already exists in `az account list`. */
describe('dvac-metadata TestAzToken', () => {
  test('test_no_tenant_uses_active_account', () => {
    assert.deepEqual(
      run([], [], null).last, ['account', 'get-access-token', '--resource', 'https://a-dev.crm4.dynamics.com'],
    );
  });

  test('test_active_account_in_tenant_uses_tenant', () => {
    assert.deepEqual(run([account('s1', TENANT, 'me@a', true)]).last.slice(-2), ['--tenant', TENANT]);
  });

  test('test_existing_session_in_other_account_is_reused', () => {
    const { last, data, session } = run([account('s0', OTHER, 'me@b', true), account('s1', TENANT, 'me@a')]);
    assert.deepEqual(last.slice(-2), ['--subscription', 's1']);
    assert.equal(get(data, 'accessToken'), 'tok');
    assert.ok(session.includes('me@a'));
  });

  test('test_falls_back_to_tenant_then_explains', () => {
    const accounts = [account('s0', OTHER, 'me@b', true)];
    assert.deepEqual(run(accounts).last.slice(-2), ['--tenant', TENANT]);
    assert.throws(
      () => run(accounts, ['--tenant']),
      (e) => e instanceof GuardError && /az account list.*\n.*\n.*az login --tenant/.test(e.message),
    );
  });
});

describe('az sessions', () => {
  test('a warning around the JSON does not hide it', () => {
    for (const text of ['{"a": 1}', 'WARNING: update az\n{"a": 1}\n', '{"a": 1}\nA new version is available.\n']) {
      assert.deepEqual(azAnswer(text, ['account']), json({ a: 1 }));
    }
    assert.throws(
      () => azAnswer('{"accessToken": "secret', ['account', 'show']),
      (e) => e instanceof GuardError && /did not answer in JSON/.test(e.message) && !e.message.includes('secret'),
    );
  });

  test('without az, a sign-in is not the advice', () => {
    const absent = (): never => { throw new MissingToolError('az not found'); };
    assert.throws(() => azToken('https://a-dev.crm4.dynamics.com', TENANT, absent), (e) => e instanceof MissingToolError);
  });

  test('the other users of the tenant are listed once', () => {
    const { others } = run([
      account('s1', TENANT, 'me@a', true), account('s2', TENANT, 'me@a'), account('s3', TENANT, 'you@a'), account('s4', OTHER, 'me@b'),
    ]);
    assert.deepEqual(others, [`you@a (tenant ${TENANT}, subscription s3)`]);
  });

  test('a refused account is named with what to do', () => {
    const claims = Buffer.from(JSON.stringify({ upn: 'me@b', tid: OTHER })).toString('base64url');
    const token = `h.${claims}.s`;
    const challenge = `Bearer authorization_uri=https://login.microsoftonline.com/${TENANT}/oauth2/authorize`;
    assert.match(
      refusedAccount({ token, challenge, tenant: null, others: [] }),
      new RegExp(`me@b \\(tenant ${OTHER}\\): it belongs to tenant ${TENANT} → set TENANT_ID=${TENANT}`),
    );
    assert.match(refusedAccount({ token, tenant: null, others: [] }), /set TENANT_ID=<TENANT_ID>/);
    assert.match(refusedAccount({ token, tenant: OTHER, others: ['you@b'] }), /another az session exists in this tenant: you@b/);
    assert.match(refusedAccount({ token, unknownUser: true, tenant: null, others: [] }), /ask an administrator .* az login$/);
    assert.match(refusedAccount({ token, tenant: OTHER, others: [] }), /ask an administrator/);
  });
});
