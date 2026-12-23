/** The plan of the plug-in registrations, and how it is shown. */
import { dumps } from '../core/json.ts';
import { bold, cyan, green, grey, print, red, yellow } from '../core/output.ts';
import { environmentLabel } from '../core/plan.ts';
import type { PlanHeader } from '../core/plan.ts';
import type { Value } from '../core/python.ts';
import type { Action, Op, PluginDiff } from './diff.ts';
import type { UnitKind } from './model.ts';

export type PluginPlan = PlanHeader & {
  units: {
    file: string;
    kind: UnitKind;
    name: string;
    solution: string;
    artifact: { path: string; sha256: string; version: string };
  }[];
} & PluginDiff & { double_confirm: string[] };

const formatValue = (v: Value): string => (typeof v === 'string' ? `"${v}"` : dumps(v));

const LABELS: Record<Op, () => string> = {
  create: () => green('+ create'), update: () => yellow('~ update'), push: () => cyan('↑ push  '), delete: () => red('- delete'),
};

function renderAction({ op, kind, name, detail, changes = {} }: Action): void {
  print(`  ${LABELS[op]()}  ${kind.padEnd(10)} ${name}${detail ? `  ${grey(detail)}` : ''}`);
  for (const [field, [before, after]] of Object.entries(changes)) {
    print(`              ${field}: ${formatValue(before)} → ${formatValue(after)}`);
  }
}

export function renderPlan(plan: PluginPlan): void {
  const { units, actions, blocked, unmanaged, notes } = plan;
  print(bold('Dataverse plug-in plan'));
  print(`  env      : ${environmentLabel(plan)}`);
  if (plan.az_account) print(`  az user  : ${plan.az_account}`);
  for (const { kind, name, solution, file, artifact } of units) {
    print(`  ${kind.padEnd(8)} : ${name} → ${solution} (unmanaged)  ${grey(file)}`);
    print(grey(`             ${artifact.path}  sha256 ${artifact.sha256.slice(0, 12)}`));
  }
  if (actions.length) print();
  for (const a of actions) renderAction(a);
  if (blocked.length) {
    print(`\n${red('Blocked — never applied; align the model with the server or change it manually:')}`);
    for (const b of blocked) {
      print(`  ${red('!')} ${b.kind.padEnd(10)} ${b.name}  ${b.field}: ${formatValue(b.server)} → ${formatValue(b.model)}`);
      print(grey(`              ${b.reason}`));
    }
  }
  if (unmanaged.length) {
    print(`\n${yellow('Unmanaged — on the server but not in the model (warning only, never touched):')}`);
    for (const { kind, name, detail } of unmanaged) print(`  ? ${kind.padEnd(10)} ${name}  ${grey(detail)}`);
  }
  if (plan.double_confirm.length) {
    print(`\n${yellow('Needs double confirmation:')}`);
    for (const line of plan.double_confirm) print(`  ${yellow('!!')} ${line}`);
  }
  for (const note of notes) print(grey(`  note: ${note}`));
  const count = (op: Op): number => actions.filter((a) => a.op === op).length;
  print(
    `\nSummary: ${count('create')} to create, ${count('update')} to update, ${count('push')} to push, ` +
      `${count('delete')} to delete, ${blocked.length} blocked, ${unmanaged.length} unmanaged.`,
  );
  if (!actions.length && !blocked.length) print(green('No changes — the environment matches the model.'));
}
