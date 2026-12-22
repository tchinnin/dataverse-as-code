/** The environment of the stage a command names. Rows don't travel in a solution: the tool writes to
 * any stage, never to one that wasn't named. */
import { isStage, targetEnvironment } from '../core/env.ts';
import type { EnvFlags, Environment } from '../core/env.ts';
import { GuardError } from '../core/errors.ts';

export interface StageEnvironment extends Environment {
  stage: string;
}

export function stageEnvironment(repoRoot: string, flags: EnvFlags): StageEnvironment {
  const stage = (flags.stage ?? '').toLowerCase();
  if (!isStage(stage)) throw new GuardError('--stage is required (dev, uat, prod…) — the target stage never defaults');
  return { ...targetEnvironment(repoRoot, { ...flags, stage }), stage };
}
