/** Terminal output: colours, and the fixed STATUS footer that agents copy as is. */
import { ApiError, ExitError, GuardError, NetworkError, OperationError } from './errors.ts';
import { splitWords, strip } from './python.ts';

export function print(text = ''): void {
  process.stdout.write(`${text}\n`);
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
  const lines = ['', `STATUS: ${status}`];
  if (footer.reason) lines.push(`REASON: ${footer.reason}`);
  if (footer.fix) lines.push(`FIX: ${footer.fix}`);
  if (footer.planFile) lines.push(`PLAN FILE: ${footer.planFile}`);
  if (footer.confirmations) {
    lines.push(`DOUBLE CONFIRMATION:${footer.confirmations.length ? '' : ' none'}`);
    for (const c of footer.confirmations) lines.push(`  - ${c}`);
  }
  if (footer.next) lines.push(`NEXT (only after the user confirms): ${footer.next}`);
  print(lines.join('\n'));
}

/** Whether an error is one of the expected ones, whose message is enough. */
export function isReported(error: Error): boolean {
  return [GuardError, ApiError, NetworkError, OperationError, ExitError].some((type) => error instanceof type);
}

/** STATUS: error footer for a refusal or a failure; the fix follows the `→` of the message. */
export function printFailure(error: Error): void {
  let message = strip(error.message);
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
function posixQuote(arg: string): string {
  if (!arg) return "''";
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'"'"'`)}'`;
}

function windowsQuote(arg: string): string {
  if (arg && !/[ \t"]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

/** The exact command to type, for the NEXT line. */
export function commandLine(...args: string[]): string {
  return ['dvac', ...args].map(process.platform === 'win32' ? windowsQuote : posixQuote).join(' ');
}
