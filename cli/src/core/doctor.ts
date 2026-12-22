/** The checks every doctor starts with: runtime, Azure CLI, session, access token. */
import type { Api } from './api.ts';
import { azJson, azPath } from './az.ts';
import type { Environment } from './env.ts';
import { ApiError, GuardError, OperationError } from './errors.ts';
import { bold, green, grey, print, red, yellow } from './output.ts';
import { get, lower, str } from './python.ts';

/** Prints one check of doctor. */
export type CheckLine = (passed: boolean, label: string, fix?: string) => void;

export interface Doctor {
  line: CheckLine;
  exitCode: () => number;
}

/** Prints the title, then checks what runs the tool. */
export function startDoctor(domain: string): Doctor {
  const failures: string[] = [];
  const line: CheckLine = (passed, label, fix = '') => {
    print(`  ${passed ? green('✓') : red('✗')} ${label}`);
    if (passed) return;
    failures.push(label);
    if (fix) print(grey(`      → ${fix}`));
  };
  print(bold(`dvac ${domain} doctor`));
  const [major = 0] = process.versions.node.split('.').map(Number);
  line(major >= 22, `Node.js ≥ 22 (${process.versions.node})`, 'install Node.js 22+');
  line(azPath() !== null, 'Azure CLI (az) on PATH', 'install the Azure CLI');
  return { line, exitCode: () => (failures.length ? 1 : 0) };
}

/** The checks that need the environment: a refusal or an error of the Web API is a failed check. */
export async function checkAccess(
  env: Environment, stage: string, open: (env: Environment) => Api, line: CheckLine, checks: (api: Api) => Promise<void>,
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
    line(true, `access token for the ${stage} environment`);
    await checks(api);
  } catch (error) {
    if (!(error instanceof GuardError || error instanceof ApiError || error instanceof OperationError)) throw error;
    line(false, 'Dataverse access', error.message);
  }
}
