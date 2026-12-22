/** The plan: computed from the model and the environment, shown to the user, saved, compared at apply. */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Api } from '../core/api.ts';
import { tokenAccount } from '../core/az.ts';
import { devEnvironment, findRepoRoot } from '../core/env.ts';
import type { EnvFlags, Environment } from '../core/env.ts';
import { ExitError } from '../core/errors.ts';
import { isFile, readText } from '../core/files.ts';
import { dumps, loads } from '../core/json.ts';
import type { Json } from '../core/json.ts';
import { bold, green, grey, print, printError, red, yellow } from '../core/output.ts';
import type { Status } from '../core/output.ts';
import { isDict, item, str } from '../core/python.ts';
import type { Dict, Value } from '../core/python.ts';
import { diff, doubleConfirmation, languageBlocks } from './diff.ts';
import type { Action, Diff } from './diff.ts';
import { CHOICES_FILE, META_FILE, findModelDir, loadModel, solutionName, tableFiles } from './model.ts';
import type { Model } from './model.ts';
import { provisionedLanguages, readServer } from './server.ts';
import { validateModel } from './validate.ts';

/** Version of the plan file. 2 was the last one written by dv_metadata.py: a plan computed by the
 * Python tool is stale here, and the other way round. */
export const PLAN_VERSION = 3;

export type Plan = Diff & {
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

export interface ModelAt {
  modelDir: string;
  model: Model;
}

/** The valid model a path belongs to; the errors are printed and the command stops otherwise. */
export function validatedModel(modelArg: string, hint = 'run validate and fix it first', mark = red): ModelAt {
  const modelDir = findModelDir(modelArg);
  if (modelDir === null) throw new ExitError(`ERROR: no ${META_FILE} found at or above ${modelArg}`);
  const { errors } = validateModel(modelDir);
  if (errors.length) {
    for (const e of errors) printError(mark('  ✗ ') + e);
    throw new ExitError(`ERROR: the model is invalid (${errors.length} error(s)) — ${hint}`);
  }
  return { modelDir, model: loadModel(modelDir) };
}

export function modelHash(modelDir: string): string {
  const hash = crypto.createHash('sha256');
  for (const file of [path.join(modelDir, META_FILE), path.join(modelDir, CHOICES_FILE), ...tableFiles(modelDir)]) {
    if (isFile(file)) hash.update(path.basename(file)).update(fs.readFileSync(file));
  }
  return hash.digest('hex');
}

/** Opens the client of an environment. */
export type Connect = (env: Environment) => Api;

export interface PlanInput {
  model: string;
  flags: EnvFlags;
  api: Connect;
  /** Reads bypass the metadata cache. */
  strong?: boolean;
}

export interface PlanResult extends ModelAt {
  api: Api;
  plan: Plan;
}

export async function computePlan(input: PlanInput): Promise<PlanResult> {
  const { modelDir, model } = validatedModel(input.model);
  const env = devEnvironment(findRepoRoot(modelDir), input.flags);
  const api = input.api(env);
  api.strong = input.strong ?? false;
  const { actions, blocked, unmanaged } = diff(model, await readServer(api, model));
  blocked.push(...languageBlocks(model, await provisionedLanguages(api)));
  const plan: Plan = {
    plan_version: PLAN_VERSION,
    created: new Date().toISOString().replace(/\.\d+Z$/, '+00:00'),
    env_url: env.url,
    env_source: env.source,
    az_account: tokenAccount(api.token()),
    solution: solutionName(model.meta),
    model_dir: modelDir,
    model_hash: modelHash(modelDir),
    actions,
    blocked,
    unmanaged,
    double_confirmation: doubleConfirmation(actions, model),
  };
  return { modelDir, model, api, plan };
}

/** What must not have changed between the plan and the apply. */
export function canonical(plan: Plan | Dict): string {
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

export const targetOf = (a: Action): string => (a.table ? `${a.table}.${a.name}` : a.name);

export function formatValue(v: Json): string {
  if (typeof v === 'string') return `"${v}"`;
  if (isDict(v) && v.size && [...v.keys()].every((k) => /^\d+$/.test(str(k)))) {
    return [...v].map(([k, text]) => `${str(k)}=${formatValue(text)}`).join(', ');
  }
  return dumps(v);
}

export function renderPlan(plan: Plan): void {
  print(bold('Dataverse metadata plan'));
  print(`  env      : ${plan.env_url} (${plan.env_source})`);
  print(`  solution : ${plan.solution} (unmanaged)`);
  if (plan.az_account) print(`  az user  : ${plan.az_account}`);
  const { actions, blocked, unmanaged } = plan;
  if (actions.length) print();
  for (const a of actions) {
    const line = `${a.kind.padEnd(7)} ${targetOf(a)}`;
    if (a.op === 'create') {
      print(`  ${green('+ create')}  ${line}${a.detail ? `  ${grey(a.detail)}` : ''}`);
      continue;
    }
    print(`  ${yellow('~ update')}  ${line}`);
    for (const [field, [before, after]] of Object.entries(a.changes ?? {})) {
      print(`              ${field}: ${formatValue(before)} → ${formatValue(after)}`);
    }
  }
  if (blocked.length) {
    print(`\n${red('Blocked — never applied; align the model with the server or change it manually:')}`);
    for (const b of blocked) {
      print(`  ${red('!')} ${b.kind.padEnd(7)} ${b.name}  ${b.field}: ${formatValue(b.server)} → ${formatValue(b.model)}`);
      print(grey(`              ${b.reason}`));
    }
  }
  if (unmanaged.length) {
    print(`\n${grey('Unmanaged — on the server but not in the model (reported only, never deleted):')}`);
    for (const u of unmanaged) print(`  ? ${u.kind.padEnd(7)} ${u.name}${u.detail ? `  ${grey(u.detail)}` : ''}`);
  }
  const creates = actions.filter((a) => a.op === 'create').length;
  print(
    `\nSummary: ${creates} to create, ${actions.length - creates} to update, ` +
      `${blocked.length} blocked, ${unmanaged.length} unmanaged.`,
  );
  if (!actions.length && !blocked.length) print(green('No changes — the environment matches the model.'));
}

export function planStatus(plan: Pick<Plan, 'blocked' | 'actions'>): Status {
  if (plan.blocked.length) return 'blocked';
  return plan.actions.length ? 'changes-pending' : 'no-changes';
}

/** 0 once the plan is computed; with --detailed-exitcode (CI): 1 blocked, 2 pending. */
export function planExitCode(plan: Pick<Plan, 'blocked' | 'actions'>, detailed = false): number {
  if (!detailed) return 0;
  if (plan.blocked.length) return 1;
  return plan.actions.length ? 2 : 0;
}

