/** The checks every doctor starts with: version, runtime, Azure CLI, session, access token. */
import pkg from '../../package.json' with { type: 'json' };
import type { Api } from './api.ts';
import { azJson, azPath } from './az.ts';
import type { Environment } from './env.ts';
import { ApiError, ExitError, GuardError, OperationError } from './errors.ts';
import { bold, green, grey, print, red, yellow } from './output.ts';
import { get, lower, str } from './python.ts';

/** Prints one check of doctor. */
export type CheckLine = (passed: boolean, label: string, fix?: string) => void;

export interface Doctor {
  line: CheckLine;
  exitCode: () => number;
}

/** What to do when this version can't serve a caller written for another one, null when it can. */
export function versionGap(needed: string, version = pkg.version): string | null {
  const parse = (text: string): number[] => {
    const [, major, minor, patch, preview] = /^v?(\d+)\.(\d+)\.(\d+)(-.+)?$/.exec(text) ?? [];
    if (major === undefined) throw new ExitError(`ERROR: '${text}' is not a version (expected 1.2.3)`);
    return [Number(major), Number(minor), Number(patch), preview === undefined ? 1 : 0];
  };
  const [wanted, own] = [parse(needed), parse(version)];
  const gap = own.map((n, i) => n - (wanted[i] ?? 0)).find((n) => n !== 0) ?? 0;
  if (gap < 0) return `update the CLI in the package.json of the project to ${needed} or later`;
  return own[0] === wanted[0] ? null : 'update the agent plugin: its skills were written for an older major version of the CLI';
}

/** Prints the title, then checks what runs the tool. */
export function startDoctor(domain: string, minCli?: string): Doctor {
  const failures: string[] = [];
  const line: CheckLine = (passed, label, fix = '') => {
    print(`  ${passed ? green('✓') : red('✗')} ${label}`);
    if (passed) return;
    failures.push(label);
    if (fix) print(grey(`      → ${fix}`));
  };
  print(bold(`dvac ${domain} doctor`));
  if (minCli !== undefined) {
    const gap = versionGap(minCli);
    line(gap === null, `dvac ${pkg.version} suits the skills (written for ${minCli})`, gap ?? '');
  }
  const [major = 0] = process.versions.node.split('.').map(Number);
  line(major >= 22, `Node.js ≥ 22 (${process.versions.node})`, 'install Node.js 22+');
  line(azPath() !== null, 'Azure CLI (az) on PATH', 'install the Azure CLI');
  return { line, exitCode: () => (failures.length ? 1 : 0) };
}

/** The checks that need the environment: a refusal or an error of the Web API is a failed check. */
export async function checkAccess(
  env: Environment, open: (env: Environment) => Api, line: CheckLine, checks: (api: Api) => Promise<void>,
): Promise<void> {
  try {
    const account = azJson(['account', 'show']);
    const tenant = get(account, 'tenantId');
    line(true, `az session: ${str(get(get(account, 'user', new Map()), 'name'))} (tenant ${str(tenant)})`);
    const api = open(env);
    api.token();
    if (env.tenant && lower(get(account, 'tenantId', '')) !== env.tenant.toLowerCase()) {
      print(
        yellow(
          '      ⚠ active az tenant differs from the configured TENANT_ID — ' +
            `reusing the existing az session ${api.azSession ?? 'None'}`,
        ),
      );
    }
    line(true, `access token for the ${env.stage === null ? '' : `${env.stage} `}environment`);
    await checks(api);
  } catch (error) {
    if (!(error instanceof GuardError || error instanceof ApiError || error instanceof OperationError)) throw error;
    line(false, 'Dataverse access', error.message);
  }
}
