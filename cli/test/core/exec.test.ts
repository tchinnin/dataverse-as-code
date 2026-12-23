import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, test } from 'node:test';
import { GuardError, OperationError } from '../../src/core/errors.ts';
import { prepare, run, which } from '../../src/core/exec.ts';
import { tempDir } from '../support.ts';

describe('exec', () => {
  test('a tool that is not a script is started directly', () => {
    const command = { file: '/usr/bin/az', args: ['a b', '"%PATH%"'], verbatim: false };
    assert.deepEqual(prepare('/usr/bin/az', ['a b', '"%PATH%"'], 'linux'), command);
    assert.equal(prepare('C:\\az.exe', ['%PATH%'], 'win32').file, 'C:\\az.exe');
  });

  test('a .cmd file goes through cmd.exe with every argument quoted', () => {
    const { file, args, verbatim } = prepare('C:\\Program Files\\az.cmd', ['--resource', 'https://x/?a=1&calc', 'end\\'], 'win32');
    assert.match(file, /cmd\.exe$/);
    assert.equal(args.at(-1), '""C:\\Program Files\\az.cmd" "--resource" "https://x/?a=1&calc" "end\\\\""');
    assert.equal(verbatim, true);
  });

  test('an argument that quotes do not protect is refused', () => {
    for (const bad of ['a" & calc & "', '%PATH%', 'a!b!', 'a\nb', 'a\0b']) {
      assert.throws(() => prepare('C:\\az.CMD', [bad], 'win32'), GuardError);
    }
  });

  test('the current folder is never searched', (t) => {
    const dir = tempDir(t);
    const windows = process.platform === 'win32';
    const name = windows ? 'tool.cmd' : 'tool';
    fs.writeFileSync(path.join(dir, name), windows ? '@echo off\r\necho %1\r\n' : '#!/bin/sh\necho "\\"$1\\""\n', { mode: 0o755 });
    const here = process.cwd();
    process.chdir(dir);
    try {
      assert.equal(which('tool', { PATH: ['', '.'].join(path.delimiter) }), null);
    } finally {
      process.chdir(here);
    }
    const found = which('tool', { ...process.env, PATH: dir });
    assert.equal(found?.toLowerCase(), path.join(dir, name).toLowerCase());
    // The argument arrives whole and starts nothing else.
    const { code, stdout } = run(path.join(dir, name), ['a b & echo injected | more > x ^ (c)']);
    assert.equal(code, 0);
    assert.equal(stdout.trim(), '"a b & echo injected | more > x ^ (c)"');
    assert.deepEqual(fs.readdirSync(dir), [name]);
  });

  test('a tool that never answers is stopped', () => {
    assert.throws(
      () => run(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], 1),
      (e) => e instanceof OperationError && /gave no answer in 1 s/.test(e.message),
    );
    // It can't wait for someone to type.
    assert.equal(run(process.execPath, ['-e', 'process.stdin.on("end", () => console.log("end")).resume()'], 30).stdout.trim(), 'end');
  });
});
