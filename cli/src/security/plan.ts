/** How a security plan is shown. */
import { dumps } from '../core/json.ts';
import type { Json } from '../core/json.ts';
import { bold, green, grey, print, red, yellow } from '../core/output.ts';
import { environmentLabel } from '../core/plan.ts';
import type { Plan } from '../core/plan.ts';
import type { Action, Blocked, Unmanaged } from './diff.ts';

const formatValue = (v: Json): string => (typeof v === 'string' ? `"${v}"` : dumps(v));

function renderAction(a: Action): void {
  const detail = (text: string): void => { print(`              ${text}`); };
  switch (a.op) {
    case 'create':
      print(`  ${green('+ create')}  role       ${a.name}  ${grey(`${a.privileges.length} privilege(s)`)}`);
      if (a.description !== null) detail(`description: ${formatValue(a.description)}`);
      if (a.member_inheritance !== null) detail(`member_inheritance: ${formatValue(a.member_inheritance)}`);
      for (const p of a.privileges) detail(`${p.name}: ${p.depth}${grey(`  (${p.source})`)}`);
      return;
    case 'update':
      print(`  ${yellow('~ update')}  role       ${a.name}`);
      for (const [field, [before, after]] of Object.entries(a.changes)) {
        detail(`${field}: ${formatValue(before)} → ${formatValue(after)}`);
      }
      return;
    case 'grant':
      print(`  ${green('+ grant ')}  privilege  ${a.role}: ${a.name}  ${a.depth}${grey(`  (${a.source})`)}`);
      return;
    case 'depth': {
      const before = String(a.changes?.depth?.[0]);
      print(`  ${yellow('~ depth ')}  privilege  ${a.role}: ${a.name}  ${before} → ${a.depth}${grey(`  (${a.source})`)}`);
      return;
    }
    case 'revoke':
      print(`  ${red('- revoke')}  privilege  ${a.role}: ${a.name}  ${grey(`(was ${a.depth})`)}`);
  }
}

export function renderPlan(plan: Plan<Action, Blocked, Unmanaged>): void {
  print(bold('Dataverse security plan'));
  print(`  env      : ${environmentLabel(plan)}`);
  print(`  solution : ${plan.solution} (unmanaged)`);
  if (plan.az_account) print(`  az user  : ${plan.az_account}`);
  const { actions, blocked, unmanaged } = plan;
  if (actions.length) print();
  for (const a of actions) renderAction(a);
  if (blocked.length) {
    print(`\n${red('Blocked — never applied; align the model with the server or change it manually:')}`);
    for (const b of blocked) {
      print(`  ${red('!')} ${b.kind.padEnd(9)} ${b.role}: ${b.name}`);
      print(grey(`              ${b.reason}`));
    }
  }
  if (unmanaged.length) {
    print(`\n${yellow("Unmanaged — roles of the solution or privileges that the model doesn't describe (warning only, never touched):")}`);
    for (const u of unmanaged) print(`  ? ${u.kind.padEnd(9)} ${u.name}`);
  }
  const count = (op: Action['op']): number => actions.filter((a) => a.op === op).length;
  print(
    `\nSummary: ${count('create')} role(s) to create, ${count('update')} to update, ${count('grant')} grant(s), ` +
      `${count('depth')} level change(s), ${count('revoke')} revoke(s), ${blocked.length} blocked, ` +
      `${unmanaged.length} unmanaged.`,
  );
  if (count('revoke')) print(yellow(`${count('revoke')} revoke(s) need a double confirmation from the user.`));
  if (!actions.length && !blocked.length) print(green('No changes — the environment matches the model.'));
}
