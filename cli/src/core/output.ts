/** Terminal output: colours, and the fixed STATUS footer that agents copy as is. */
import * as path from 'node:path';
import { ApiError, ExitError, GuardError, NetworkError, OperationError } from './errors.ts';
import { PyError, splitWords, strip } from './python.ts';
import { YamlError } from './yaml/nodes.ts';

// Every control character but the line break, the tab and the colours this module writes.
// eslint-disable-next-line no-control-regex
const CONTROL = /\x1b(?!\[\d{1,2}m)|[\x00-\x08\x0b-\x1a\x1c-\x1f\x7f\x85\u2028\u2029]/g;
const FOOTER_WORD = /^(\s*)(?=(?:STATUS|REASON|FIX|PLAN FILE|DOUBLE CONFIRMATION|NEXT)\b)/gm;

const escaped = (character: string): string => JSON.stringify(character).slice(1, -1);

/** Text as it may be shown: names and values from a model or a server can't move the cursor or,
 * in the footer, start a line of their own. */
const shown = (text: string, lineBreaks: boolean): string => {
  const safe = text.replace(CONTROL, escaped);
  return lineBreaks ? safe : safe.replace(/\s*[\n\t]\s*/g, ' ');
};

/** Prints text. Only `printStatus` writes the lines of the footer: anywhere else they are marked. */
export function print(text = ''): void {
  process.stdout.write(`${shown(text, true).replace(FOOTER_WORD, '$1| ')}\n`);
}

export function printError(text: string): void {
  process.stderr.write(`${text}\n`);
}

const colour = (code: string) => (text: string): string =>
  process.stdout.isTTY && process.env.NO_COLOR === undefined ? `\x1b[${code}m${text}\x1b[0m` : text;

export const green = colour('92');
export const yellow = colour('93');
export const red = colour('91');
export const grey = colour('90');
export const cyan = colour('96');
export const bold = colour('1');

export type Status =
  | 'changes-pending' | 'no-changes' | 'blocked' | 'error' | 'applied' | 'stale-plan' | 'refused' | 'written'
  | 'in-sync' | 'drift';

export interface Footer {
  reason?: string | undefined;
  fix?: string | undefined;
  planFile?: string | undefined;
  confirmations?: readonly string[] | undefined;
  next?: string | undefined;
}

/** STATUS first, then what to do next. */
export function printStatus(status: Status, footer: Footer = {}): void {
  const one = (text: string): string => shown(text, false);
  const lines = ['', `STATUS: ${status}`];
  if (footer.reason) lines.push(`REASON: ${one(footer.reason)}`);
  if (footer.fix) lines.push(`FIX: ${one(footer.fix)}`);
  if (footer.planFile) lines.push(`PLAN FILE: ${one(footer.planFile)}`);
  if (footer.confirmations) {
    lines.push(`DOUBLE CONFIRMATION:${footer.confirmations.length ? '' : ' none'}`);
    for (const c of footer.confirmations) lines.push(`  - ${one(c)}`);
  }
  if (footer.next) lines.push(`NEXT (only after the user confirms): ${one(footer.next)}`);
  process.stdout.write(`${lines.join('\n')}\n`);
}

/** What went wrong, in words: the message of an expected error, a description of any other. */
export function errorText(error: Error): string {
  if ([GuardError, ApiError, NetworkError, OperationError, ExitError].some((type) => error instanceof type)) return error.message;
  if (error instanceof YamlError) return `invalid YAML: ${error.message}`;
  if (error instanceof PyError && error.kind === 'UnicodeDecodeError') return 'a file is not UTF-8 text';
  if ('syscall' in error) {
    const { code, path } = error as NodeJS.ErrnoException;
    if (path !== undefined) return code === 'ENOENT' ? `file not found: ${path}` : `cannot read or write ${path}`;
  }
  return `unexpected ${error.name}: ${error.message} → set DVAC_DEBUG=1 to see where it comes from, and report it at https://github.com/tchinnin/dataverse-as-code/issues`;
}

/** STATUS: error footer for a refusal or a failure; the fix follows the `→` of the message. */
export function printFailure(error: Error): void {
  let message = strip(errorText(error));
  if (message.startsWith('ERROR: ')) message = message.slice(7);
  const arrow = message.indexOf('→');
  const reason = arrow < 0 ? message : message.slice(0, arrow);
  let fix = arrow < 0 ? '' : message.slice(arrow + 1);
  if (!fix) {
    if (error instanceof GuardError) {
      fix = 'change what the reason names, then re-run plan — never work around the guard';
    } else if (error instanceof ApiError) {
      fix = "see 'Common Dataverse errors' in references/plan-apply.md, then re-run plan";
    } else if (error instanceof NetworkError) {
      fix = 'check the environment URL with the user and the network, then re-run plan';
    } else fix = 'fix what the reason names, then re-run plan';
  }
  const oneLine = (text: string): string => splitWords(text).join(' ');
  printStatus('error', { reason: oneLine(reason), fix: oneLine(fix.replaceAll('run:', '')) });
}

// ------------------------------------------------------------------------- //
// Commands shown to the user
// ------------------------------------------------------------------------- //
/** Quoted for the shells that agents and users run: sh, PowerShell and cmd. */
function shellQuote(arg: string): string {
  if (/^[\w@+=:,./-]+$/.test(arg)) return arg;
  if (process.platform !== 'win32') return `'${arg.replaceAll("'", `'"'"'`)}'`;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

/** A path as the command needs it from the current folder: relative when it is inside, and with `/`,
 * which every shell and Windows itself read the same way. */
function shownPath(arg: string): string {
  if (!path.isAbsolute(arg)) return arg;
  const relative = path.relative(process.cwd(), arg);
  const inside = relative && !relative.startsWith('..') && !path.isAbsolute(relative);
  return (inside ? relative : arg).replaceAll(path.sep, '/');
}

/** The exact command to type, for the NEXT line: the version the project pins, never a download. */
export function commandLine(...args: string[]): string {
  return ['npx', '--no-install', 'dvac', ...args.map(shownPath)].map(shellQuote).join(' ');
}
