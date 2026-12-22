/** Power Platform CLI: it is the supported way to send a new content of a package or assembly. */
import { OperationError } from '../core/errors.ts';
import { run, which } from '../core/exec.ts';
import { strip } from '../core/python.ts';
import type { UnitKind } from './model.ts';

export const pacPath = (): string | null => which('pac');

/** Always names the dev URL: never the active environment of pac. */
export const pushArguments = (envUrl: string, id: string, file: string, kind: UnitKind): string[] => [
  'plugin', 'push', '--pluginId', id, '--pluginFile', file, '--type', kind === 'package' ? 'Nuget' : 'Assembly', '--environment', envUrl,
];

export type Push = (envUrl: string, id: string, file: string, kind: UnitKind) => void;

export const pacPush: Push = (envUrl, id, file, kind) => {
  const pac = pacPath();
  if (!pac) throw new OperationError('PAC CLI (pac) not found — install it and authenticate (official skill: dataverse:dv-connect)');
  const { code, stdout, stderr } = run(pac, pushArguments(envUrl, id, file, kind));
  const output = strip(stdout + stderr);
  if (code !== 0 || /^\s*Error:/m.test(output)) throw new OperationError(`pac plugin push failed:\n${output}`);
};
