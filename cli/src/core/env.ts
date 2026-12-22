/** Which environment a command targets, and the guard that keeps the stages apart. A stage only names
 * an environment: whether customizations may change there depends on their solution (`checkSolution`). */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { GuardError } from './errors.ts';
import { isFile, listNames, readText, resolvePath, withParents } from './files.ts';
import { splitLines, strip } from './python.ts';

/** The stage of the environment when a command names none. */
export const DEV = 'dev';
const DOTENV = '.env.';
const ENV_HELP =
  'provide the target with --stage <stage> --env-url <url> [--tenant <id>], ' +
  'or the DATAVERSE_URL / ENVIRONMENT_STAGE / TENANT_ID environment variables, ' +
  'or a <repo-root>/.env.<stage> file with the same keys';

/** The origin of the environment, and nothing else: the token is asked for it and sent to it. */
function environmentUrl(given: string | undefined, source: string): string {
  const text = strip(given ?? '');
  if (!text) throw new GuardError(`DATAVERSE_URL=https://<org>.crm<n>.dynamics.com is missing in ${source}`);
  let url: URL | null = null;
  try {
    url = new URL(text);
  } catch {
    // Reported below.
  }
  if (url?.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !/^\/*$/.test(url.pathname)) {
    throw new GuardError(
      `DATAVERSE_URL in ${source} must be https://<org>.crm<n>.dynamics.com, without credentials, path or query (found '${text}')`,
    );
  }
  return url.origin;
}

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
  /** Null when the URL was given without a stage. */
  stage: string | null;
}

export const isStage = (name: string): boolean => /^[a-z][a-z0-9-]*$/.test(name);

/** Nearest folder holding a .env.<stage> file or .git; the current folder otherwise. */
export function findRepoRoot(start: string, cwd = process.cwd()): string {
  const found = withParents(resolvePath(start)).find(
    (dir) => fs.existsSync(path.join(dir, '.git')) || listNames(dir).some((name) => name.startsWith(DOTENV) && isStage(name.slice(DOTENV.length))),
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

/** The origin of a URL when it has one, to compare two environments. */
export function normaliseUrl(url: string | null | undefined): string {
  const text = strip(url ?? '').toLowerCase().replace(/\/+$/, '');
  try {
    return new URL(text).origin;
  } catch {
    return text;
  }
}

interface Source {
  name: string;
  /** The stage this source must declare, if any. */
  expected: string | null;
  value: (key: string) => string | undefined;
}

/** The first source that names a URL wins; URL and declared stage never mix sources. */
function sourceOf(repoRoot: string, stage: string | null, { url, tenant }: EnvFlags): Source {
  if (url) {
    const given: Record<string, string | undefined> = { DATAVERSE_URL: url, ENVIRONMENT_STAGE: stage ?? undefined, TENANT_ID: tenant };
    return { name: 'command-line flags', expected: stage, value: (key) => given[key] };
  }
  if (process.env.DATAVERSE_URL || process.env.ENVIRONMENT_STAGE) {
    return { name: 'environment variables', expected: stage, value: (key) => process.env[key] };
  }
  const expected = stage ?? DEV;
  const file = path.join(repoRoot, `${DOTENV}${expected}`);
  if (isFile(file)) {
    const values = readDotenv(file);
    return { name: file, expected, value: (key) => values.get(key) };
  }
  throw new GuardError(`no environment given for stage '${expected}' → ask the user for the URL of that environment, then ${ENV_HELP}`);
}

/** One source, declaring the stage the command names, with a URL that no other stage uses. */
export function targetEnvironment(repoRoot: string, flags: EnvFlags = {}): Environment {
  const named = flags.stage?.toLowerCase() ?? null;
  if (named !== null && !isStage(named)) throw new GuardError(`'${named}' is not a stage name (dev, uat, prod…)`);
  const { name: source, expected, value } = sourceOf(repoRoot, named, flags);
  const declared = (value('ENVIRONMENT_STAGE') ?? '').toLowerCase();
  if (expected !== null && declared !== expected) {
    throw new GuardError(`the target must be declared as stage '${expected}' (found '${declared}' in ${source}) — refusing to run`);
  }
  const url = environmentUrl(value('DATAVERSE_URL'), source);
  const stage = declared || null;
  for (const name of stage === null ? [] : listNames(repoRoot)) {
    const other = name.slice(DOTENV.length);
    const file = path.join(repoRoot, name);
    if (!name.startsWith(DOTENV) || other === stage || !isStage(other) || !isFile(file)) continue;
    if (normaliseUrl(readDotenv(file).get('DATAVERSE_URL')) === url) {
      throw new GuardError(`the ${stage ?? ''} URL from ${source} is the same as in ${name} — refusing to run`);
    }
  }
  return { url, tenant: flags.tenant || value('TENANT_ID') || null, source, stage };
}

/** The stages that customizations never reach with this tool. */
export const RELEASE_STAGES: readonly string[] = ['uat', 'prod'];

/** The environment of a command that changes or reads customizations (metadata, security roles,
 * plug-in registrations). They reach UAT and production through the managed solution and the ALM
 * pipeline, never through this tool — whatever the stage is called on the command line. */
export function customizationEnvironment(repoRoot: string, flags: EnvFlags = {}): Environment {
  const env = targetEnvironment(repoRoot, flags);
  const refusal = (stage: string, why: string): GuardError => new GuardError(
    `${why} — refusing to run. Metadata, security roles and plug-ins reach ${stage} through the managed solution ` +
      'and the ALM pipeline, never through dvac. There is no option to override this.',
  );
  if (env.stage !== null && RELEASE_STAGES.includes(env.stage)) throw refusal(env.stage, `the target is the ${env.stage} environment`);
  for (const stage of RELEASE_STAGES) {
    const file = path.join(repoRoot, `${DOTENV}${stage}`);
    if (isFile(file) && normaliseUrl(readDotenv(file).get('DATAVERSE_URL')) === env.url) {
      throw refusal(stage, `${env.url} is the ${stage} environment of ${DOTENV}${stage}`);
    }
  }
  return env;
}
