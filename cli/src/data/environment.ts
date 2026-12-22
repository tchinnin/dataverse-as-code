/** The environment of the stage a command names, and the guard that keeps the stages apart. Rows
 * don't travel in a solution: the tool writes to any stage, never to one that wasn't named. */
import * as path from 'node:path';
import { normaliseUrl, readDotenv } from '../core/env.ts';
import type { EnvFlags, Environment } from '../core/env.ts';
import { GuardError } from '../core/errors.ts';
import { isFile, listNames } from '../core/files.ts';
import { isStage } from './model.ts';

export const DEV = 'dev';
const DOTENV = '.env.';
const ENV_HELP =
  'provide the target with --stage <stage> --env-url <url> [--tenant <id>], ' +
  'or the DATAVERSE_URL / ENVIRONMENT_STAGE / TENANT_ID environment variables, ' +
  'or a <repo-root>/.env.<stage> file with the same keys';

export interface StageEnvironment extends Environment {
  stage: string;
}

/** The first source that names a URL wins; URL and declared stage never mix sources. */
function sourceOf(repoRoot: string, stage: string, { url, tenant }: EnvFlags): [string, (key: string) => string | undefined] {
  if (url) {
    const given: Record<string, string | undefined> = { DATAVERSE_URL: url, ENVIRONMENT_STAGE: stage, TENANT_ID: tenant };
    return ['command-line flags', (key) => given[key]];
  }
  if (process.env.DATAVERSE_URL || process.env.ENVIRONMENT_STAGE) return ['environment variables', (key) => process.env[key]];
  const file = path.join(repoRoot, `${DOTENV}${stage}`);
  if (isFile(file)) {
    const values = readDotenv(file);
    return [file, (key) => values.get(key)];
  }
  throw new GuardError(`no environment given for stage '${stage}' → ask the user for the URL of that environment, then ${ENV_HELP}`);
}

/** One source, declaring the stage, with a URL that no other stage uses. */
export function stageEnvironment(repoRoot: string, flags: EnvFlags): StageEnvironment {
  const stage = (flags.stage ?? '').toLowerCase();
  if (!isStage(stage)) throw new GuardError('--stage is required (dev, uat, prod…) — the target stage never defaults');
  const [source, value] = sourceOf(repoRoot, stage, flags);
  const declared = (value('ENVIRONMENT_STAGE') ?? '').toLowerCase();
  if (declared !== stage) {
    throw new GuardError(`the target must be declared as stage '${stage}' (found '${declared}' in ${source}) — refusing to run`);
  }
  const url = normaliseUrl(value('DATAVERSE_URL'));
  if (!url.startsWith('https://')) {
    throw new GuardError(`DATAVERSE_URL=https://<org>.crm<n>.dynamics.com is missing in ${source}`);
  }
  for (const name of listNames(repoRoot)) {
    const other = name.slice(DOTENV.length);
    const file = path.join(repoRoot, name);
    if (!name.startsWith(DOTENV) || other === stage || !isStage(other) || !isFile(file)) continue;
    if (normaliseUrl(readDotenv(file).get('DATAVERSE_URL')) === url) {
      throw new GuardError(`the ${stage} URL from ${source} is the same as in ${name} — refusing to run`);
    }
  }
  return { url, tenant: flags.tenant || value('TENANT_ID') || null, source, stage };
}
