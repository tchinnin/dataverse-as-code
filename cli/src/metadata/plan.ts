/** How a metadata plan is shown. */
import { dumps } from '../core/json.ts';
import type { Json } from '../core/json.ts';
import { bold, green, grey, print, red, yellow } from '../core/output.ts';
import { environmentLabel } from '../core/plan.ts';
import type { Plan } from '../core/plan.ts';
import { isDict, str } from '../core/python.ts';
import type { Action, Blocked, Unmanaged } from './diff.ts';

export const targetOf = (a: Action): string =>
  `${a.table ? `${a.table}.` : ''}${a.name}${a.target === undefined ? '' : ` → ${a.target}`}`;

export function formatValue(v: Json): string {
  if (typeof v === 'string') return `"${v}"`;
  if (isDict(v) && v.size && [...v.keys()].every((k) => /^\d+$/.test(str(k)))) {
    return [...v].map(([k, text]) => `${str(k)}=${formatValue(text)}`).join(', ');
  }
  return dumps(v);
}

export function renderPlan(plan: Plan<Action, Blocked, Unmanaged>): void {
  print(bold('Dataverse metadata plan'));
  print(`  env      : ${environmentLabel(plan)}`);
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
    if (a.op === 'delete') {
      print(`  ${red('- delete')}  ${line}${a.detail ? `  ${grey(a.detail)}` : ''}`);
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
    print(`\n${yellow('Unmanaged — on the server but not in the model (warning only, never touched):')}`);
    for (const u of unmanaged) {
      const notes = [u.detail, u.kept && `kept: ${u.kept}`].filter(Boolean).join(' — ');
      print(`  ? ${u.kind.padEnd(7)} ${u.name}${notes ? `  ${grey(notes)}` : ''}`);
    }
  }
  const count = (op: Action['op']): number => actions.filter((a) => a.op === op).length;
  print(
    `\nSummary: ${count('create')} to create, ${count('update')} to update, ${count('delete')} to delete, ` +
      `${blocked.length} blocked, ${unmanaged.length} unmanaged.`,
  );
  if (!actions.length && !blocked.length) print(green('No changes — the environment matches the model.'));
}
