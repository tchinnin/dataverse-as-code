import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { beforeEach, describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { checkSolution } from '../../src/core/api.ts';
import { versionGap } from '../../src/core/doctor.ts';
import { customizationEnvironment, findRepoRoot, readDotenv, targetEnvironment } from '../../src/core/env.ts';
import { GuardError } from '../../src/core/errors.ts';
import { cleanEnv, json, setEnv, tempDir } from '../support.ts';

const refuses = (run: () => unknown, message: RegExp): void => { assert.throws(run, (error) => error instanceof GuardError && message.test(error.message)); };

describe('target environment', () => {
  let root: string;
  beforeEach((t) => {
    root = tempDir(t as TestContext);
    cleanEnv(t as TestContext);
  });
  const write = (name: string, stage: string, url: string, more = ''): void => { fs.writeFileSync(path.join(root, name), `ENVIRONMENT_STAGE=${stage}\nDATAVERSE_URL=${url}\n${more}`); };

  test('without any source, the message lists every method', () => {
    refuses(() => targetEnvironment(root), /no environment given for stage 'dev'.*--env-url.*DATAVERSE_URL.*\.env\.<stage>/);
  });

  test('.env.dev is the default', () => {
    write('.env.dev', 'dev', '"https://a-dev.crm4.dynamics.com"', '# dev\nTENANT_ID=t1\n');
    write('.env.prod', 'prod', 'https://a.crm4.dynamics.com');
    const env = targetEnvironment(root);
    assert.deepEqual([env.url, env.tenant, env.stage], ['https://a-dev.crm4.dynamics.com', 't1', 'dev']);
  });

  test('--stage reads the file of any stage', () => {
    write('.env.dev', 'dev', 'https://a-dev.crm4.dynamics.com');
    write('.env.sandbox', 'sandbox', 'https://a-box.crm4.dynamics.com');
    const env = targetEnvironment(root, { stage: 'Sandbox' });
    assert.deepEqual([env.url, env.stage], ['https://a-box.crm4.dynamics.com', 'sandbox']);
    refuses(() => targetEnvironment(root, { stage: 'uat' }), /no environment given for stage 'uat'/);
    refuses(() => targetEnvironment(root, { stage: '../x' }), /not a stage name/);
  });

  test('a file must declare its stage', () => {
    write('.env.dev', 'uat', 'https://a.crm4.dynamics.com');
    refuses(() => targetEnvironment(root), /declared as stage 'dev' \(found 'uat'/);
  });

  test('two stages never share a URL', () => {
    write('.env.dev', 'dev', 'https://a.crm4.dynamics.com/');
    write('.env.prod', 'prod', 'https://A.crm4.dynamics.com');
    refuses(() => targetEnvironment(root), /\.env\.prod/);
    refuses(() => targetEnvironment(root, { url: 'https://a.crm4.dynamics.com', stage: 'uat' }), /\.env\.dev/);
  });

  test('a URL alone is enough, and never borrows the stage of a file', () => {
    write('.env.dev', 'dev', 'https://a-dev.crm4.dynamics.com');
    const env = targetEnvironment(root, { url: 'https://b.crm4.dynamics.com/', tenant: 't1' });
    assert.deepEqual(env, { url: 'https://b.crm4.dynamics.com', tenant: 't1', source: 'command-line flags', stage: null });
  });

  test('environment variables win over a file, and must match --stage', (t) => {
    write('.env.dev', 'dev', 'https://file.crm4.dynamics.com');
    setEnv(t, { DATAVERSE_URL: 'https://vars.crm4.dynamics.com', ENVIRONMENT_STAGE: 'ci' });
    const env = targetEnvironment(root);
    assert.deepEqual([env.url, env.source, env.stage], ['https://vars.crm4.dynamics.com', 'environment variables', 'ci']);
    refuses(() => targetEnvironment(root, { stage: 'dev' }), /declared as stage 'dev' \(found 'ci'/);
  });

  test('--tenant overrides the file', () => {
    write('.env.dev', 'dev', 'https://a-dev.crm4.dynamics.com', 'TENANT_ID=t1\n');
    assert.equal(targetEnvironment(root, { tenant: 't2' }).tenant, 't2');
  });

  test('the repo root falls back to the current folder', () => {
    assert.equal(findRepoRoot(path.join(root, 'nowhere'), root), root);
  });
});

describe('solution guard', () => {
  const api = (...rows: object[]): Parameters<typeof checkSolution>[0] => ({ url: 'https://a.crm4.dynamics.com', getAll: () => Promise.resolve(rows.map((r) => json(r))) });
  const row = { solutionid: 's1', uniquename: 'x' };

  test('unmanaged goes, managed and unknown are refused', async () => {
    assert.equal(await checkSolution(api({ ...row, ismanaged: false }), 'x'), 's1');
    await assert.rejects(() => checkSolution(api({ ...row, ismanaged: true }), 'x'), (e) => e instanceof GuardError && e.message.includes('MANAGED'));
    await assert.rejects(() => checkSolution(api(), 'x'), (e) => e instanceof GuardError && e.message.includes('not found'));
  });

  test('the solutions built into every environment are refused', async () => {
    for (const name of ['Default', 'Active']) {
      await assert.rejects(() => checkSolution(api({ ...row, ismanaged: false }), name), /built into every environment/);
    }
  });
});

describe('version the skills were written for', () => {
  test('older or another major is a gap', () => {
    assert.equal(versionGap('1.2.0', '1.2.0'), null);
    assert.equal(versionGap('1.2.0', '1.10.0'), null);
    assert.match(versionGap('1.2.0', '1.1.9') ?? '', /update the CLI/);
    assert.match(versionGap('1.0.0', '1.0.0-alpha.0') ?? '', /update the CLI/);
    assert.match(versionGap('1.2.0', '2.0.0') ?? '', /update the agent plugin/);
    assert.throws(() => versionGap('latest'), /not a version/);
  });
});

describe('core .env files', () => {
  test('comments, export, quotes and blank lines', (t) => {
    const file = path.join(tempDir(t), '.env');
    fs.writeFileSync(file, '\r\n# c=1\r\nexport A = "x y" # note\r\nB=\'z\'\nnothing\nC=a=b#c\n');
    assert.deepEqual([...readDotenv(file)], [['A', 'x y'], ['B', 'z'], ['C', 'a=b#c']]);
  });
});

describe('customizations never reach UAT or production', () => {
  test('refused by stage, and by the URL of .env.uat or .env.prod under any other name', (t) => {
    const root = tempDir(t);
    cleanEnv(t);
    const write = (stage: string, url: string): void => { fs.writeFileSync(path.join(root, `.env.${stage}`), `ENVIRONMENT_STAGE=${stage}\nDATAVERSE_URL=${url}\n`); };
    write('dev', 'https://a-dev.crm4.dynamics.com');
    write('sandbox', 'https://a-box.crm4.dynamics.com');
    write('uat', 'https://a-uat.crm4.dynamics.com');
    write('prod', 'https://a.crm4.dynamics.com');
    assert.equal(customizationEnvironment(root).stage, 'dev');
    assert.equal(customizationEnvironment(root, { stage: 'sandbox' }).stage, 'sandbox');
    assert.equal(customizationEnvironment(root, { url: 'https://other.crm4.dynamics.com' }).stage, null);
    refuses(() => customizationEnvironment(root, { stage: 'uat' }), /the target is the uat environment.*never through dvac/);
    refuses(() => customizationEnvironment(root, { stage: 'prod' }), /the target is the prod environment/);
    refuses(() => customizationEnvironment(root, { url: 'https://A.crm4.dynamics.com/' }), /is the prod environment of \.env\.prod/);
    refuses(() => customizationEnvironment(root, { stage: 'prod', url: 'https://x.crm4.dynamics.com' }), /the target is the prod environment/);
  });
});
