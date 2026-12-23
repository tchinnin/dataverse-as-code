/**
 * External tools (`az`, `pac`).
 *
 * On Windows they are often `.cmd` files. Node refuses to start those directly (CVE-2024-27980)
 * because cmd.exe parses the command line again: an argument could then run another command.
 * They are started through cmd.exe with every argument quoted, and an argument holding a
 * character that quotes don't neutralise is refused instead of escaped.
 */
import { spawnSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import * as path from 'node:path';
import { isFile } from './files.ts';
import { GuardError, OperationError } from './errors.ts';

export interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

export interface Command {
  file: string;
  args: string[];
  verbatim: boolean;
}

/** Full path of a tool on PATH, or null. The current folder is never searched. */
export function which(name: string, env: NodeJS.ProcessEnv = process.env, platform = process.platform): string | null {
  const windows = platform === 'win32';
  const p = windows ? path.win32 : path.posix;
  const variable = Object.keys(env).find((k) => (windows ? k.toUpperCase() === 'PATH' : k === 'PATH'));
  const extensions = windows ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  for (const entry of (variable ? (env[variable] ?? '') : '').split(p.delimiter)) {
    const dir = entry.replace(/^"(.*)"$/, '$1');
    if (!p.isAbsolute(dir)) continue;
    for (const extension of extensions) {
      const file = p.join(dir, name + extension.toLowerCase());
      if (isFile(file) && (windows || isExecutable(file))) return file;
    }
  }
  return null;
}

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** How to start a tool, without letting an argument be read as a command. */
export function prepare(file: string, args: readonly string[], platform = process.platform): Command {
  if (platform !== 'win32' || !/\.(?:cmd|bat)$/i.test(file)) return { file, args: [...args], verbatim: false };
  const quoted = [file, ...args].map((arg) => {
    // `%` expands and `"` closes the quotes even inside quotes; a control character ends the line.
    // eslint-disable-next-line no-control-regex
    if (/["%!\x00-\x1f\x7f]/.test(arg)) {
      throw new GuardError(`refusing to pass ${JSON.stringify(arg)} to ${path.win32.basename(file)}: it holds a character cmd.exe would interpret`);
    }
    return `"${arg.replace(/(\\+)$/, '$1$1')}"`;
  });
  const shell = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');
  return { file: shell, args: ['/d', '/v:off', '/s', '/c', `"${quoted.join(' ')}"`], verbatim: true };
}

/**
 * Starts a tool and waits for its answer. With a limit in seconds, the tool can't read the terminal, and
 * one that never answers (a sign-in window, a prompt nobody sees) is stopped instead of blocking the command.
 */
export function run(file: string, args: readonly string[], limit?: number): Result {
  const command = prepare(file, args);
  const result = spawnSync(command.file, command.args, {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: [limit === undefined ? 'inherit' : 'ignore', 'pipe', 'pipe'],
    timeout: limit === undefined ? undefined : limit * 1000,
    windowsHide: true,
    windowsVerbatimArguments: command.verbatim,
  });
  if (result.error) {
    if (limit === undefined || (result.error as NodeJS.ErrnoException).code !== 'ETIMEDOUT') throw result.error;
    const tool = path.basename(file).replace(/\.\w+$/, '');
    throw new OperationError(
      `${tool} gave no answer in ${limit} s and was stopped: it may be waiting for a sign-in or a prompt ` +
        `→ run '${[tool, ...args].join(' ')}' in a terminal, answer what it asks, then try again`,
    );
  }
  return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
}
