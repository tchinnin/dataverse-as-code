/** The plan: computed from the model and the environment, shown to the user, saved, compared at apply. */
import { ExitError } from './errors.ts';
import { readText } from './files.ts';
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

export type Plan<A, B, U> = PlanDiff<A, B, U> & {
  plan_version: number;
  created: string;
  env_url: string;
  env_source: string;
  az_account: string;
  solution: string;
  model_dir: string;
  model_hash: string;
  double_confirmation: string[];
};

/** What must not have changed between the plan and the apply. */
export function canonical(plan: Dict | { env_url: Json; solution: Json; actions: Json; blocked: Json }): string {
  const field = (name: 'env_url' | 'solution' | 'actions' | 'blocked'): Json =>
    plan instanceof Map ? item(plan, name) : plan[name];
  const compared = { env_url: field('env_url'), solution: field('solution'), actions: field('actions'), blocked: field('blocked') };
  // As read back from the plan file: a JSON key is text, and sorts differently from a number (LCIDs).
  return dumps(loads(dumps(compared, { defaultStr: true })), { sortKeys: true });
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
