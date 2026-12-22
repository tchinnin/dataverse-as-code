import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { beforeEach, describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { writeText } from '../../src/core/files.ts';
import { isKnownDev, stageEnvironment } from '../../src/data/environment.ts';
import { confirmationError } from '../../src/data/plan.ts';
import { cleanEnv, setEnv, tempDir } from '../support.ts';
import { DEV_URL, PROD_URL } from './support.ts';

describe('dvac-data TestStageGuard', () => {
  let root = '';
  beforeEach((t) => {
    root = tempDir(t as TestContext);
    cleanEnv(t as TestContext);
  });
  const dotenv = (stage: string, url: string, declared = stage): void => {
    writeText(path.join(root, `.env.${stage}`), `ENVIRONMENT_STAGE=${declared}\nDATAVERSE_URL=${url}\n`);
  };

  test('test_stage_is_required', () => {
    assert.throws(() => stageEnvironment(root, {}), /--stage is required/);
  });

  test('test_reads_the_stage_dotenv', () => {
    dotenv('dev', DEV_URL);
    dotenv('prod', PROD_URL);
    const { url, stage, source } = stageEnvironment(root, { stage: 'prod' });
    assert.deepEqual([url, stage, path.basename(source)], [PROD_URL, 'prod', '.env.prod']);
  });

  test('test_declared_stage_must_match', () => {
    dotenv('prod', PROD_URL, 'dev');
    assert.throws(() => stageEnvironment(root, { stage: 'prod' }), /declared as stage 'prod'/);
  });

  test('test_url_used_by_another_stage_is_refused', () => {
    dotenv('dev', PROD_URL);
    dotenv('prod', `${PROD_URL}/`);
    assert.throws(() => stageEnvironment(root, { stage: 'prod' }), /same as in \.env\.dev/);
  });

  test('test_flags_win_and_carry_the_stage', () => {
    dotenv('uat', 'https://contoso-uat.crm4.dynamics.com');
    const { url, source } = stageEnvironment(root, { stage: 'uat', url: 'https://other-uat.crm4.dynamics.com' });
    assert.deepEqual([url, source], ['https://other-uat.crm4.dynamics.com', 'command-line flags']);
  });

  test('test_environment_variables_must_declare_the_stage', (t) => {
    setEnv(t, { DATAVERSE_URL: DEV_URL, ENVIRONMENT_STAGE: 'dev' });
    assert.throws(() => stageEnvironment(root, { stage: 'prod' }), /declared as stage 'prod'/);
    assert.equal(stageEnvironment(root, { stage: 'dev' }).url, DEV_URL);
  });

  test('test_missing_source', () => {
    assert.throws(() => stageEnvironment(root, { stage: 'uat' }), /no environment given for stage 'uat'/);
  });
});

describe('dvac-data TestConfirmation', () => {
  const check = (stage: string, deletes: number, url?: string, count?: number): string | null => confirmationError(
    { stage, env_url: PROD_URL, actions: [{ op: 'create' }, ...Array.from({ length: deletes }, () => ({ op: 'delete' as const }))] }, url, count,
  );

  test('test_dev_needs_no_typed_confirmation', () => {
    assert.equal(check('dev', 2), null);
  });

  test('test_outside_dev_the_url_is_required', () => {
    assert.match(check('prod', 0) ?? '', /typed by the user/);
    assert.match(check('prod', 0, DEV_URL) ?? '', /typed by the user/);
    assert.equal(check('prod', 0, `${PROD_URL.toUpperCase()}/`), null);
  });

  test('test_outside_dev_deletes_need_their_count', () => {
    assert.match(check('uat', 3, PROD_URL) ?? '', /deletes 3 row\(s\)/);
    assert.match(check('uat', 3, PROD_URL, 2) ?? '', /deletes 3 row\(s\)/);
    assert.equal(check('uat', 3, PROD_URL, 3), null);
  });
});

describe('dev is the URL of .env.dev', () => {
  test('a stage named dev with another URL is confirmed like any other stage', (t) => {
    const root = tempDir(t);
    cleanEnv(t);
    const flags = { stage: 'dev', url: PROD_URL };
    assert.equal(isKnownDev(root, stageEnvironment(root, flags)), false); // no .env.dev: nothing says it is dev
    writeText(path.join(root, '.env.dev'), `ENVIRONMENT_STAGE=dev\nDATAVERSE_URL=${DEV_URL}\n`);
    assert.equal(isKnownDev(root, stageEnvironment(root, flags)), false);
    assert.equal(isKnownDev(root, stageEnvironment(root, { stage: 'dev' })), true);
    assert.equal(isKnownDev(root, stageEnvironment(root, { stage: 'dev', url: `${DEV_URL.toUpperCase()}/` })), true);

    const plan = { stage: 'dev', env_url: PROD_URL, typed_confirmation: true, actions: [] };
    assert.match(confirmationError(plan, undefined, undefined) ?? '', /not the one of the project's \.env\.dev.*typed by the user/);
    assert.equal(confirmationError(plan, PROD_URL, undefined), null);
  });
});
