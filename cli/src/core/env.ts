/** Which environment a command targets, and the guard that keeps customizations in dev. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { GuardError } from './errors.ts';
import { isFile, readText, resolvePath, withParents } from './files.ts';
import { splitLines, strip } from './python.ts';

const ENV_HELP =
  'provide the dev environment with --env-url <url> --stage dev [--tenant <id>], ' +
  'or the DATAVERSE_URL / ENVIRONMENT_STAGE=dev / TENANT_ID environment variables, ' +
  'or a <repo-root>/.env.dev file with the same keys';

/** The `--env-url`, `--stage` and `--tenant` flags. */
export interface EnvFlags {
  url?: string | undefined;
  stage?: string | undefined;
  tenant?: string | undefined;
}

export interface Environment {
  url: string;
  tenant: string | null;
  source: string;
}

/** Nearest folder holding .env.dev or .git; the current folder otherwise. */
export function findRepoRoot(start: string, cwd = process.cwd()): string {
  const found = withParents(resolvePath(start)).find(
    (dir) => isFile(path.join(dir, '.env.dev')) || fs.existsSync(path.join(dir, '.git')),
  );
  return found ?? resolvePath(cwd);
}

export function readDotenv(file: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const raw of splitLines(readText(file))) {
    const line = strip(raw);
    const at = line.indexOf('=');
    if (!line || line.startsWith('#') || at < 0) continue;
    let key = strip(line.slice(0, at));
    if (key.startsWith('export ')) key = strip(key.slice(7));
    let value = strip(line.slice(at + 1));
    const comment = value.indexOf(' #');
    if (comment >= 0) value = strip(value.slice(0, comment));
    values.set(key, value.replace(/^['"]+|['"]+$/g, ''));
  }
  return values;
}

export const normaliseUrl = (url: string | null | undefined): string =>
  strip(url ?? '').toLowerCase().replace(/\/+$/, '');

type Source = [string, (key: string) => string | undefined];

/** The first source that names a URL or a stage wins; URL and stage never mix sources. */
function envSource(repoRoot: string, flags: EnvFlags): Source {
  if (flags.url || flags.stage) {
    const given: Record<string, string | undefined> = {
      DATAVERSE_URL: flags.url, ENVIRONMENT_STAGE: flags.stage, TENANT_ID: flags.tenant,
    };
    return ['command-line flags', (key) => given[key]];
  }
  if (process.env.DATAVERSE_URL || process.env.ENVIRONMENT_STAGE) {
    return ['environment variables', (key) => process.env[key]];
  }
  const file = path.join(repoRoot, '.env.dev');
  if (isFile(file)) {
    const values = readDotenv(file);
    return [file, (key) => values.get(key)];
  }
  throw new GuardError(
    `no dev environment given → ask the user for the dev environment URL and tenant, then ${ENV_HELP}`,
  );
}

/** Local half of the guard: one source, declared stage=dev, URL distinct from uat and prod. */
export function devEnvironment(repoRoot: string, flags: EnvFlags = {}): Environment {
  const [source, value] = envSource(repoRoot, flags);
  const stage = value('ENVIRONMENT_STAGE') ?? '';
  if (stage.toLowerCase() !== 'dev') {
    throw new GuardError(`the target must be declared as stage 'dev' (found '${stage}' in ${source}) — refusing to run`);
  }
  const url = normaliseUrl(value('DATAVERSE_URL'));
  if (!url.startsWith('https://')) {
    throw new GuardError(`DATAVERSE_URL=https://<org>.crm<n>.dynamics.com is missing in ${source}`);
  }
  for (const other of ['.env.uat', '.env.prod']) {
    const file = path.join(repoRoot, other);
    if (isFile(file) && normaliseUrl(readDotenv(file).get('DATAVERSE_URL')) === url) {
      throw new GuardError(`the dev URL from ${source} is the same as in ${other} — refusing to run`);
    }
  }
  return { url, tenant: flags.tenant || value('TENANT_ID') || null, source };
}
