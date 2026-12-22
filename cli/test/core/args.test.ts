import * as assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parseArgs } from '../../src/core/args.ts';
import type { Args, CommandSpec } from '../../src/core/args.ts';
import { dvac } from '../support.ts';

const SPEC: CommandSpec = {
  help: 'test',
  positionals: [{ name: 'path', help: 'a path', count: 'many' }],
  options: [
    { flag: '--out', type: 'text', help: '' },
    { flag: '--lang', type: 'int', help: '' },
    { flag: '--format', type: 'text', choices: ['a', 'b'], default: 'a', help: '' },
    { flag: '--force', help: '' },
  ],
};
const parse = (...argv: string[]): Args => parseArgs('t', SPEC, argv);

describe('command line', () => {
  test('options are read as argparse does', () => {
    const args = parse('x', 'y', '--out=a=b', '--lang', '-5', '--forc');
    assert.deepEqual(args.list('path'), ['x', 'y']);
    assert.equal(args.text('out'), 'a=b');
    assert.equal(args.int('lang'), -5);
    assert.equal(args.flag('force'), true);
    assert.equal(args.text('format'), 'a');
    assert.deepEqual(parse('--', '--out').list('path'), ['--out']);
  });

  test('a wrong usage exits with code 2 and says why', async () => {
    const cases: [string[], string][] = [
      [[], 'the following arguments are required: command'],
      [['nope'], "invalid choice: 'nope'"],
      [['metadata'], 'the following arguments are required: command'],
      [['metadata', 'apply', 'x'], 'the following arguments are required: --plan-file'],
      [['metadata', 'plan', 'x', '--force'], 'unrecognized arguments: --force'],
      [['metadata', 'plan', 'x', '--out'], 'argument --out: expected one argument'],
      [['metadata', 'doc', 'x', '--format', 'pdf'], "invalid choice: 'pdf'"],
      [['metadata', 'doc', 'x', '--lang', 'fr'], "invalid int value: 'fr'"],
    ];
    for (const [argv, message] of cases) {
      const { code, err } = await dvac(...argv);
      assert.equal(code, 2, argv.join(' '));
      assert.ok(err.includes(message), err);
    }
  });

  test('help and version', async () => {
    assert.match((await dvac('--version')).out, /^\d+\.\d+\.\d+(?:-[\w.]+)?\n$/);
    for (const argv of [['--help'], ['metadata', '-h'], ['metadata', 'plan', '--help']]) {
      const { code, out } = await dvac(...argv);
      assert.equal(code, 0);
      assert.match(out, /usage: dvac/);
    }
  });

  test('no option goes around a guard', async () => {
    for (const command of ['plan', 'apply']) {
      const { out } = await dvac('metadata', command, '--help');
      assert.doesNotMatch(out, /--(?:force|yes|no-|skip|auto|bypass)/);
    }
  });
});
