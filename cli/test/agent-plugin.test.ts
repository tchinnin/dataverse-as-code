import * as assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { SPEC, install } from '../src/agent-plugin.ts';
import type { Tools } from '../src/agent-plugin.ts';
import { parseArgs } from '../src/core/args.ts';
import { ExitError, GuardError } from '../src/core/errors.ts';
import { capture, dvac } from './support.ts';

/** Agents on PATH, and what a call answers on stderr when its command line holds a given text. */
function tools(found: readonly string[], failing: Record<string, string> = {}): Tools & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    find: (tool) => (found.includes(tool) ? `/bin/${tool}` : null),
    run: (file, args) => {
      const line = [file, ...args].join(' ');
      calls.push(line);
      const stderr = Object.entries(failing).find(([part]) => line.includes(part))?.[1];
      return { code: stderr === undefined ? 0 : 1, stdout: '', stderr: stderr ?? '' };
    },
  };
}
const args = (...argv: string[]) => parseArgs('dvac agent-plugin install', SPEC, argv);
const ALL = ['metadata', 'plugins', 'data', 'security'].map((d) => `dataverse-${d}-as-code@dataverse-as-code`);

describe('dvac agent-plugin install', () => {
  test('installs the four plugins for the project with the agent found on PATH', async () => {
    const fake = tools(['claude']);
    const { code, out } = await capture(() => install(args(), fake));
    assert.equal(code, 0);
    assert.deepEqual(fake.calls, [
      '/bin/claude plugin marketplace add tchinnin/dataverse-as-code',
      ...ALL.map((plugin) => `/bin/claude plugin install ${plugin} --scope project`),
    ]);
    assert.ok(out.includes('Each collaborator runs this command once'), out);
  });

  test('one plugin, for the user', async () => {
    const fake = tools(['claude']);
    await capture(() => install(args('--scope', 'user', '--plugin', 'data'), fake));
    assert.deepEqual(fake.calls.slice(1), ['/bin/claude plugin install dataverse-data-as-code@dataverse-as-code --scope user']);
  });

  test('Copilot installs for the user only: skipped when found, refused when asked', async () => {
    const fake = tools(['claude', 'copilot']);
    const { out } = await capture(() => install(args(), fake));
    assert.ok(out.includes('GitHub Copilot CLI: skipped'), out);
    assert.ok(fake.calls.every((call) => call.startsWith('/bin/claude ')));
    assert.throws(() => install(args('--agent', 'copilot'), tools(['copilot'])), GuardError);

    const user = tools(['copilot']);
    await capture(() => install(args('--scope', 'user'), user));
    assert.deepEqual(user.calls, ['/bin/copilot plugin marketplace add tchinnin/dataverse-as-code', ...ALL.map((plugin) => `/bin/copilot plugin install ${plugin}`)]);
  });

  test('a marketplace already there is not a failure; a failed install is, with what the agent said', async () => {
    const known = tools(['claude'], { 'marketplace add': 'already added' });
    assert.equal((await capture(() => install(args(), known))).code, 0);
    const broken = tools(['claude'], { 'marketplace add': 'no network', 'install dataverse-metadata': 'unknown marketplace' });
    await assert.rejects(capture(() => install(args(), broken)), (error: Error) => error instanceof ExitError && error.message.includes('no network') && error.message.includes('unknown marketplace'));
  });

  test('without an agent it says so; --print needs none and runs nothing', async () => {
    assert.throws(() => install(args(), tools([])), /no supported agent found on PATH/);
    assert.throws(() => install(args('--agent', 'claude'), tools([])), /Claude Code is not on PATH/);
    const fake = tools([]);
    const { out } = await capture(() => install(args('--print', '--scope', 'user', '--plugin', 'security'), fake));
    assert.deepEqual(fake.calls, []);
    assert.deepEqual(out.trim().split('\n'), [
      'claude plugin marketplace add tchinnin/dataverse-as-code',
      'claude plugin install dataverse-security-as-code@dataverse-as-code --scope user',
      'copilot plugin marketplace add tchinnin/dataverse-as-code',
      'copilot plugin install dataverse-security-as-code@dataverse-as-code',
    ]);
  });

  test('the command line knows it', async () => {
    const { code, out } = await dvac('agent-plugin', 'install', '--print', '--agent', 'claude');
    assert.equal(code, 0);
    assert.equal(out.trim().split('\n').length, 5);
  });
});
