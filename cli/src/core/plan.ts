/** The plan: computed from the model and the environment, shown to the user, saved, compared at apply. */
import { ExitError } from './errors.ts';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readText, writeNativeText } from './files.ts';
import { dumps, loads } from './json.ts';
import type { Json } from './json.ts';
import type { Status } from './output.ts';
import { isDict, item } from './python.ts';
import type { Dict, Value } from './python.ts';

/** What a comparison of the model with the environment gives. */
export type PlanDiff<A, B, U> = {
  actions: A[];
  /** Differences the tool never applies. */
  blocked: B[];
  /** On the server but not in the model: reported only. */
  unmanaged: U[];
};

/** Where and when a plan was computed. */
export type PlanHeader = {
  plan_version: number;
  created: string;
  env_url: string;
  env_source: string;
  env_stage: string | null;
  az_account: string;
};

/** The plan of a model kept in one folder, for one solution. */
export type Plan<A, B, U> = PlanHeader & PlanDiff<A, B, U> & {
  solution: string;
  model_dir: string;
  model_hash: string;
  double_confirmation: string[];
};

/** Where a plan was computed, as shown to the user. */
export const environmentLabel = ({ env_url: url, env_stage: stage, env_source: source }: PlanHeader): string =>
  `${url} (${stage === null ? '' : `${stage}, `}${source})`;

/** What must not have changed between the plan and the apply. `target`: the field that says what
 * the plan is about. */
export function canonical(plan: Dict | { [field: string]: Json }, target = 'solution'): string {
  const compared = Object.fromEntries(
    ['env_url', target, 'actions', 'blocked'].map((field) => [field, plan instanceof Map ? item(plan, field) : plan[field]]),
  );
  // As read back from the plan file: a JSON key is text, and sorts differently from a number (LCIDs).
  return dumps(loads(dumps(compared, { defaultStr: true })), { sortKeys: true });
}

/** The folder of the plans, at the repo root: one folder per domain inside. */
export const PLAN_ROOT = '.dvac';

/** Saves a plan. In the folder of the tool, the plan stays out of git: it names the account and the
 * environment. */
export function writePlan(file: string, text: string, ownFolder: string | null): void {
  writeNativeText(file, text);
  if (ownFolder === null) return;
  const ignore = path.join(ownFolder, '.gitignore');
  if (!fs.existsSync(ignore)) writeNativeText(ignore, '# Plan files of dvac: local, never committed.\n*\n');
}

/** The saved plan of an apply. */
export function readPlan(file: string): Dict {
  let saved: Value = null;
  try {
    saved = loads(readText(file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ExitError(`ERROR: no plan file at ${file} → run plan first`);
  }
  if (!isDict(saved)) throw new ExitError(`ERROR: ${file} is not a plan file → run plan again`);
  return saved;
}

type Counted = Pick<PlanDiff<unknown, unknown, unknown>, 'blocked' | 'actions'>;

export function planStatus(plan: Counted): Status {
  if (plan.blocked.length) return 'blocked';
  return plan.actions.length ? 'changes-pending' : 'no-changes';
}

/** 0 once the plan is computed; with --detailed-exitcode (CI): 1 blocked, 2 pending. */
export function planExitCode(plan: Counted, detailed = false): number {
  if (!detailed) return 0;
  if (plan.blocked.length) return 1;
  return plan.actions.length ? 2 : 0;
}
