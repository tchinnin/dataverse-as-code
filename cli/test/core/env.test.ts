import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { beforeEach, describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { checkSolution } from '../../src/core/api.ts';
import { devEnvironment, findRepoRoot, readDotenv } from '../../src/core/env.ts';
import { GuardError } from '../../src/core/errors.ts';
import { cleanEnv, json, setEnv, tempDir } from '../support.ts';

const refuses = (run: () => unknown, message: RegExp): void => { assert.throws(run, (error) => error instanceof GuardError && message.test(error.message)); };

describe('dvac-metadata TestDevGuard', () => {
  let root: string;
  beforeEach((t) => {
    root = tempDir(t as TestContext);
    cleanEnv(t as TestContext);
  });
  const write = (name: string, stage: string, url: string, more = ''): void => { fs.writeFileSync(path.join(root, name), `ENVIRONMENT_STAGE=${stage}\nDATAVERSE_URL=${url}\n${more}`); };

  test('test_missing_env_dev', () => {
    refuses(() => devEnvironment(root), /no dev environment given/);
  });

  test('test_stage_must_be_dev', () => {
    write('.env.dev', 'uat', 'https://a.crm4.dynamics.com');
    refuses(() => devEnvironment(root), /stage 'dev'/);
  });

  test('test_same_url_as_prod', () => {
    write('.env.dev', 'dev', 'https://a.crm4.dynamics.com/');
    write('.env.prod', 'prod', 'https://A.crm4.dynamics.com');
    refuses(() => devEnvironment(root), /\.env\.prod/);
  });

  test('test_valid_dev', () => {
    write('.env.dev', 'dev', '"https://a-dev.crm4.dynamics.com"', '# dev\nTENANT_ID=t1\n');
    write('.env.prod', 'prod', 'https://a.crm4.dynamics.com');
    const env = devEnvironment(root);
    assert.deepEqual([env.url, env.tenant], ['https://a-dev.crm4.dynamics.com', 't1']);
  });

  test('test_missing_inputs_lists_every_method', () => {
    refuses(() => devEnvironment(root), /--env-url.*DATAVERSE_URL.*\.env\.dev/);
  });

  test('test_flags_without_env_dev', () => {
    const env = devEnvironment(root, { url: 'https://a-dev.crm4.dynamics.com/', stage: 'dev', tenant: 't1' });
    assert.deepEqual(env, { url: 'https://a-dev.crm4.dynamics.com', tenant: 't1', source: 'command-line flags' });
  });

  test('test_flag_url_never_borrows_the_stage_of_env_dev', () => {
    write('.env.dev', 'dev', 'https://a-dev.crm4.dynamics.com');
    refuses(() => devEnvironment(root, { url: 'https://a.crm4.dynamics.com' }), /stage 'dev'/);
  });

  test('test_environment_variables_win_over_env_dev', (t) => {
    write('.env.dev', 'dev', 'https://file.crm4.dynamics.com');
    setEnv(t, { DATAVERSE_URL: 'https://vars.crm4.dynamics.com', ENVIRONMENT_STAGE: 'dev' });
    const env = devEnvironment(root);
    assert.deepEqual([env.url, env.source], ['https://vars.crm4.dynamics.com', 'environment variables']);
  });

  test('test_flags_are_checked_against_prod', () => {
    write('.env.prod', 'prod', 'https://a.crm4.dynamics.com');
    refuses(() => devEnvironment(root, { url: 'https://a.crm4.dynamics.com', stage: 'dev' }), /\.env\.prod/);
  });

  test('test_tenant_flag_overrides_env_dev', () => {
    write('.env.dev', 'dev', 'https://a-dev.crm4.dynamics.com', 'TENANT_ID=t1\n');
    assert.equal(devEnvironment(root, { tenant: 't2' }).tenant, 't2');
  });

  test('test_repo_root_falls_back_to_cwd', () => {
    assert.equal(findRepoRoot(path.join(root, 'nowhere'), root), root);
  });

  test('test_managed_solution_is_refused', async () => {
    const api = {
      url: 'https://a-dev.crm4.dynamics.com',
      getAll: () => Promise.resolve([json({ solutionid: 's1', uniquename: 'x', ismanaged: true })]),
    };
    await assert.rejects(() => checkSolution(api, 'x'), (e) => e instanceof GuardError && e.message.includes('MANAGED'));
  });
});

describe('core .env files', () => {
  test('comments, export, quotes and blank lines', (t) => {
    const file = path.join(tempDir(t), '.env');
    fs.writeFileSync(file, '\r\n# c=1\r\nexport A = "x y" # note\r\nB=\'z\'\nnothing\nC=a=b#c\n');
    assert.deepEqual([...readDotenv(file)], [['A', 'x y'], ['B', 'z'], ['C', 'a=b#c']]);
  });
});
