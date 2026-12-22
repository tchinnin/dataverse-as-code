import * as assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { proxyFor, send } from '../../src/core/http.ts';
import { NetworkError } from '../../src/core/errors.ts';

const url = new URL('https://org.crm4.dynamics.com/api');

describe('proxy', () => {
  test('HTTPS_PROXY is used', () => {
    assert.equal(proxyFor(url, {}), null);
    assert.equal(proxyFor(url, { HTTPS_PROXY: 'http://proxy:8080' })?.host, 'proxy:8080');
    assert.equal(proxyFor(url, { https_proxy: 'proxy:8080', HTTPS_PROXY: 'other:1' })?.host, 'proxy:8080');
  });

  test('NO_PROXY excludes a host, a domain or everything', () => {
    for (const no of ['*', 'org.crm4.dynamics.com', '.dynamics.com', 'x, dynamics.com', '*.dynamics.com', 'org.crm4.dynamics.com:443']) {
      assert.equal(proxyFor(url, { HTTPS_PROXY: 'http://proxy', NO_PROXY: no }), null, no);
    }
    for (const no of ['', 'ics.com', 'crm4.dynamics.com.evil', 'org.crm4.dynamics.com:444']) {
      assert.ok(proxyFor(url, { HTTPS_PROXY: 'http://proxy', NO_PROXY: no }), no);
    }
  });
});

test('an environment that cannot be reached is a network error', async () => {
  const before = { ...process.env };
  for (const name of ['HTTPS_PROXY', 'https_proxy']) delete process.env[name];
  try {
    await assert.rejects(send({ method: 'GET', url: 'https://127.0.0.1:1/', headers: {}, body: null }), NetworkError);
  } finally {
    Object.assign(process.env, before);
  }
});
