/** The plan of a stage: what it holds, how it is shown, and what the user types to apply it. */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { DEV, normaliseUrl } from '../core/env.ts';
import { dumps } from '../core/json.ts';
import type { Json } from '../core/json.ts';
import { bold, green, grey, print, red, yellow } from '../core/output.ts';
import type { PlanHeader } from '../core/plan.ts';
import { get, str, truthy } from '../core/python.ts';
import type { Dict, Value } from '../core/python.ts';
import type { Action, DataDiff, Op } from './diff.ts';
import { baseFiles, overlayFiles, shownPath } from './model.ts';

export type DataPlan = Omit<PlanHeader, 'env_stage'> & DataDiff & {
  stage: string;
  /** Apply asks the user to type the URL: the target isn't the dev environment of the project. */
  typed_confirmation: boolean;
  org_id: Value;
  org_name: Value;
  data_dir: string;
  model_hash: string;
  double_confirmation: string[];
};

/** Path and content of the files of a stage. */
export function hashModel(root: string, stage: string): string {
  const hash = crypto.createHash('sha256');
  for (const file of [...baseFiles(root), ...overlayFiles(root, stage)]) hash.update(shownPath(file, root)).update(fs.readFileSync(file));
  return hash.digest('hex');
}

/** What must not have changed between the plan and the apply. */
export function canonical(plan: DataPlan | Dict): string {
  const field = (name: string): Json => (plan instanceof Map ? get(plan, name) : (plan as Record<string, Json>)[name]);
  const compared = ['env_url', 'org_id', 'stage', 'actions', 'blocked', 'bypass'].map((name): [string, Json] => [name, field(name)]);
  return dumps(Object.fromEntries(compared), { sortKeys: true });
}

export const countOf = (actions: readonly { op: Op }[], op: Op): number => actions.filter((a) => a.op === op).length;

type Confirmed = { stage: string; env_url: string; typed_confirmation?: boolean; actions: readonly { op: Op }[] };

/** Whether apply asks the user to type the URL: always, unless the target is known to be dev. */
export const needsTyping = ({ stage, typed_confirmation: typed }: Pick<Confirmed, 'stage' | 'typed_confirmation'>): boolean =>
  typed ?? stage !== DEV;

/** Why the target isn't taken for the dev environment. */
const notDev = (stage: string): string =>
  stage === DEV ? "this URL is not the one of the project's .env.dev" : `stage '${stage}' is not dev`;

/** Outside the known dev environment, the user types the URL of the environment, and the number of deletes. */
export function confirmationError(
  plan: Confirmed, confirmUrl: string | undefined, confirmDeletes: number | undefined,
): string | null {
  const { stage, env_url: url, actions } = plan;
  if (!needsTyping(plan)) return null;
  const deletes = countOf(actions, 'delete');
  if (normaliseUrl(confirmUrl) !== url) {
    return `${notDev(stage)} — apply needs the environment URL typed by the user. ` +
      `Show them ${url}, ask them to type it, and pass exactly what they typed: --confirm-url <URL typed by the user>` +
      `${deletes ? ' --confirm-deletes <count typed by the user>' : ''}. Never fill it in yourself.`;
  }
  if (deletes && confirmDeletes !== deletes) {
    return `this plan deletes ${deletes} row(s) in stage '${stage}' — apply needs that count typed by ` +
      'the user: --confirm-deletes <count typed by the user>. Never fill it in yourself.';
  }
  return null;
}

const LABELS: Record<Op, string> = {
  create: green('+ create'.padEnd(12)), update: yellow('~ update'.padEnd(12)), activate: yellow('~ activate'.padEnd(12)),
  deactivate: red('- deactivate'), delete: red('- delete'.padEnd(12)),
};
const detail = (text: string): string => `${' '.repeat(16)}${text}`;

function renderAction(a: Action): void {
  print(`  ${LABELS[a.op]}  ${a.table}[${a.row}]`);
  if (a.op === 'create') for (const [column, value] of Object.entries(a.display)) print(detail(`${column}: ${value}`));
  if ('changes' in a) {
    for (const [column, [before, after]] of Object.entries(a.changes ?? {})) print(detail(`${column}: ${before} → ${after}`));
  }
  if (a.op === 'delete') {
    for (const c of a.cascade) print(grey(detail(`cascade ${c.behavior}: related ${c.table} rows (${c.column})`)));
  }
}

function renderBypass(bypass: DataDiff['bypass']): void {
  print(`\n${yellow('Bypassed business logic — will NOT run during apply (the user must consent):')}`);
  for (const { table, modes, steps = [], workflows = [], flows = [] } of bypass) {
    print(`  ${table}  bypass: ${modes.join(', ')}`);
    for (const s of steps) print(`    step      ${s.mode.padEnd(5)} ${s.message.padEnd(8)} ${s.stage.padEnd(15)} ${s.name}`);
    for (const w of workflows) print(`    workflow  ${w.mode.padEnd(5)} ${w.name}`);
    for (const f of flows) print(`    flow      ${f}`);
    if (!steps.length && !workflows.length && !flows.length) print(grey('    (nothing registered on this table today)'));
  }
  print(grey('  Plug-ins and workflows from solutions published by Microsoft always run. Power Automate ' +
    "flows run unless 'flows' is bypassed."));
}

export function renderPlan(plan: DataPlan): void {
  const { actions, blocked, stage } = plan;
  print(bold('Dataverse data plan'));
  print(`  env      : ${plan.env_url} (${plan.env_source})`);
  print(`  stage    : ${stage} — organization ${truthy(plan.org_name) ? str(plan.org_name) : '?'} (${str(plan.org_id)})`);
  if (plan.az_account) print(`  az user  : ${plan.az_account}`);
  const where = ({ table, row }: { table: string; row: string }): string => table + (row ? `[${row}]` : '');
  const warnings = new Map<string, string[]>();
  for (const w of plan.warnings) warnings.set(where(w), [...(warnings.get(where(w)) ?? []), w.message]);
  if (actions.length) print();
  for (const a of actions) {
    renderAction(a);
    for (const message of warnings.get(where(a)) ?? []) print(yellow(detail(`⚠ ${message}`)));
    warnings.delete(where(a));
  }
  for (const [at, messages] of warnings) for (const message of messages) print(yellow(`  ⚠ ${at}  ${message}`));
  if (plan.bypass.length) renderBypass(plan.bypass);
  if (blocked.length) {
    print(`\n${red('Blocked — never applied; fix the model or the environment, then re-plan:')}`);
    for (const b of blocked) {
      print(`  ${red('!')} ${where(b)}${b.field === 'table' ? '' : `.${b.field}`}`);
      print(grey(`      ${b.reason}`));
    }
  }
  const count = (op: Op): number => countOf(actions, op);
  print(
    `\nSummary: ${count('create')} to create, ${count('update')} to update, ${count('activate')} to activate, ` +
      `${count('deactivate')} to deactivate, ${count('delete')} to delete, ${blocked.length} blocked.`,
  );
  if (blocked.length) return;
  if (!actions.length) print(green('No changes — the environment matches the model.'));
  else if (needsTyping(plan)) {
    const deletes = count('delete') ? `, and --confirm-deletes ${count('delete')} typed by the user` : '';
    const reason = notDev(stage);
    print(yellow(`${reason.charAt(0).toUpperCase()}${reason.slice(1)}: apply needs --confirm-url with the URL typed by the user${deletes}.`));
  }
}
