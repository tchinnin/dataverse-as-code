/** The environment of the stage a command names. Rows don't travel in a solution: the tool writes to
 * any stage, never to one that wasn't named. */
import * as path from 'node:path';
import { DEV, isStage, normaliseUrl, readDotenv, targetEnvironment } from '../core/env.ts';
import type { EnvFlags, Environment } from '../core/env.ts';
import { GuardError } from '../core/errors.ts';
import { isFile } from '../core/files.ts';

export interface StageEnvironment extends Environment {
  stage: string;
}

export function stageEnvironment(repoRoot: string, flags: EnvFlags): StageEnvironment {
  const stage = (flags.stage ?? '').toLowerCase();
  if (!isStage(stage)) throw new GuardError('--stage is required (dev, uat, prod…) — the target stage never defaults');
  return { ...targetEnvironment(repoRoot, { ...flags, stage }), stage };
}

/** Dev is the URL that the project's `.env.dev` declares. A stage named dev with any other URL may be
 * any environment, production included: it gets the confirmations of the other stages. */
export function isKnownDev(repoRoot: string, { stage, url }: StageEnvironment): boolean {
  const file = path.join(repoRoot, `.env.${DEV}`);
  return stage === DEV && isFile(file) && normaliseUrl(readDotenv(file).get('DATAVERSE_URL')) === url;
}
