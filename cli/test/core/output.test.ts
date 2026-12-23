import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, test } from 'node:test';
import { Api } from '../../src/core/api.ts';
import { parseArgs } from '../../src/core/args.ts';
import { tokenAccount } from '../../src/core/az.ts';
import { ExitError, GuardError } from '../../src/core/errors.ts';
import { commandLine, printFailure, printStatus } from '../../src/core/output.ts';
import { planExitCode } from '../../src/core/plan.ts';
import { planCommand } from '../../src/core/reconcile.ts';
import { metadata, tool } from '../../src/metadata/commands.ts';
import { ACCOUNT, ORDER, SampleModel, capture, cleanEnv, fakeHttp, json } from '../support.ts';

const windows = process.platform === 'win32';

/** Agent-facing runtime: account, STATUS footer, exit codes. */
describe('dvac-metadata TestRuntime', () => {
  test('test_footer_lists_status_plan_file_confirmations_and_next', async () => {
    const { out } = await capture(() => { printStatus('changes-pending', {
        planFile: '/r/.dvac/metadata/plan.json', confirmations: ['create organization-owned table X'],
        next: 'npx --no-install dvac metadata apply',
      }); },
    );
    assert.equal(
      out,
      '\nSTATUS: changes-pending\nPLAN FILE: /r/.dvac/metadata/plan.json\nDOUBLE CONFIRMATION:\n' +
        '  - create organization-owned table X\nNEXT (only after the user confirms): npx --no-install dvac metadata apply\n',
    );
  });

  test('test_footer_without_confirmations_says_none', async () => {
    const { out } = await capture(() => { printStatus('no-changes', { confirmations: [] }); });
    assert.ok(out.includes('DOUBLE CONFIRMATION: none'));
  });

  test('test_error_footer_takes_the_fix_after_the_arrow', async () => {
    const { out } = await capture(() => { printFailure(new GuardError('az account failed: boom\n  → run: az login --tenant T')); },
    );
    assert.equal(out, '\nSTATUS: error\nREASON: az account failed: boom\nFIX: az login --tenant T\n');
  });

  test('test_error_footer_for_a_model_error', async () => {
    const { out } = await capture(() => { printFailure(new ExitError('ERROR: the model is invalid (2 error(s))')); });
    assert.ok(out.includes('REASON: the model is invalid (2 error(s))'));
  });

  test('test_token_account_reads_the_claims', () => {
    const claims = Buffer.from(JSON.stringify({ upn: 'dev@contoso.com', tid: 't1' })).toString('base64url');
    assert.equal(tokenAccount(`h.${claims}.s`), 'dev@contoso.com (tenant t1)');
    assert.equal(tokenAccount('not-a-jwt'), '?');
  });

  test('test_plan_exit_code', () => {
    const none = { actions: [], blocked: [] };
    const pending = { ...none, actions: [{ op: 'create', kind: 'table', name: 'x' } as const] };
    const blocked = { ...none, blocked: [{ kind: 'table', name: 'x', field: 'f', server: 1, model: 2, reason: 'r' }] };
    assert.deepEqual([planExitCode(pending), planExitCode(blocked)], [0, 0]);
    assert.deepEqual([planExitCode(pending, true), planExitCode(blocked, true), planExitCode(none, true)], [2, 1, 0]);
  });

  test('test_command_line_is_absolute_and_quoted', () => {
    assert.equal(
      commandLine('metadata', 'apply', '/a b/model'),
      windows ? 'npx --no-install dvac metadata apply "/a b/model"' : "npx --no-install dvac metadata apply '/a b/model'",
    );
  });

  test('test_plan_prints_the_footer_and_exits_0', async (t) => {
    cleanEnv(t);
    const model = new SampleModel(t);
    // The fake environment has no table at all, and an existing one must be there.
    fs.rmSync(path.join(model.dir, ACCOUNT));
    model.edit(ORDER, 'target: [Account, prfx_crm_Customer]', 'target: prfx_crm_Customer');
    const file = path.join(model.root, 'p.json');
    const url = 'https://a-dev.crm4.dynamics.com';
    const spec = metadata.commands.plan?.spec;
    assert.ok(spec);
    const plan = (...options: string[]) =>
      capture(() =>
        planCommand(
          tool,
          parseArgs('plan', spec, [model.dir, '--out', file, '--env-url', url, '--stage', 'dev', ...options]),
          (env) =>
            new Api(env, {
              agent: 'dvac-test', debugVariable: 'DVAC_TEST_DEBUG', getToken: () => [json({ accessToken: 't' }), 'fake'],
              send: fakeHttp(({ url }) => ({
                body: JSON.stringify(
                  url.includes('/RetrieveProvisionedLanguages')
                    ? { RetrieveProvisionedLanguages: [1033] }
                    : { value: url.includes('/solutions?') ? [{ solutionid: 's1', ismanaged: false }] : [] },
                ),
              })).send,
            }),
        ),
      );
    const { code, out } = await plan();
    assert.equal(code, 0);
    assert.ok(out.includes('STATUS: changes-pending'));
    assert.ok(out.includes(`PLAN FILE: ${file}\n`));
    assert.match(
      out,
      /NEXT \(only after the user confirms\): npx --no-install dvac metadata apply .* --plan-file .* --env-url https:\/\/a-dev\.crm4\.dynamics\.com --stage dev\n/,
    );
    assert.ok(fs.existsSync(file));
    assert.equal((await plan('--detailed-exitcode')).code, 2);
  });
});
