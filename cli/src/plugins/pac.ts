/** Power Platform CLI: it is the supported way to send a new content of a package or assembly. */
import { GuardError, OperationError } from '../core/errors.ts';
import { run, which } from '../core/exec.ts';
import { splitLines, strip } from '../core/python.ts';
import type { UnitKind } from './model.ts';

/** Seconds: a sign-in check, and the upload of a large package. */
const CHECK_LIMIT = 120;
const PUSH_LIMIT = 900;

const CONNECT = 'authenticate the PAC CLI (official skill: dataverse:dv-connect)';
const ABSENT = 'PAC CLI (pac) not found — install it and authenticate (official skill: dataverse:dv-connect)';

export const pacPath = (): string | null => which('pac');

/** pac may print an error and exit with 0. */
const failed = (code: number, output: string): boolean => code !== 0 || /^\s*Error:/m.test(output);

/** Name and tenant of the active profile, as pac prints them. */
export function pacProfile(): { found: boolean; lines: string[] } {
  const pac = pacPath();
  if (!pac) return { found: false, lines: [] };
  const { code, stdout, stderr } = run(pac, ['auth', 'who'], CHECK_LIMIT);
  const found = !failed(code, stdout + stderr) && !/no profiles were found/i.test(stdout + stderr);
  return { found, lines: found ? splitLines(stdout).filter((l) => l.includes(':')).slice(0, 6).map((l) => strip(l)) : [] };
}

/** The active profile reaches the environment: pac may be signed in to another tenant. Read-only. */
export function checkPac(envUrl: string): void {
  const pac = pacPath();
  if (!pac) throw new GuardError(ABSENT.replace(' — ', ' → '));
  const { code, stdout, stderr } = run(pac, ['org', 'who', '--environment', envUrl], CHECK_LIMIT);
  const output = strip(stdout + stderr);
  if (!failed(code, output)) return;
  const [detail = output] = splitLines(output).filter((l) => /^\s*Error:/.test(l));
  throw new GuardError(`the active pac profile has no access to ${envUrl}: ${strip(detail).replace(/^Error:\s*/, '')} → ${CONNECT} for this environment, then re-run plan`);
}

/** Always names the dev URL: never the active environment of pac. */
export const pushArguments = (envUrl: string, id: string, file: string, kind: UnitKind): string[] => [
  'plugin', 'push', '--pluginId', id, '--pluginFile', file, '--type', kind === 'package' ? 'Nuget' : 'Assembly', '--environment', envUrl,
];

export type Push = (envUrl: string, id: string, file: string, kind: UnitKind) => void;

export const pacPush: Push = (envUrl, id, file, kind) => {
  const pac = pacPath();
  if (!pac) throw new OperationError(ABSENT);
  const { code, stdout, stderr } = run(pac, pushArguments(envUrl, id, file, kind), PUSH_LIMIT);
  const output = strip(stdout + stderr);
  if (failed(code, output)) throw new OperationError(`pac plugin push failed:\n${output}`);
};
