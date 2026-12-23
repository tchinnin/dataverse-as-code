/** `dvac data`: doctor, validate, plan, apply. */
import * as path from 'node:path';
import type { Api } from '../core/api.ts';
import type { Args, OptionSpec } from '../core/args.ts';
import { MIN_CLI, envFlags } from '../core/command.ts';
import type { Domain } from '../core/command.ts';
import { checkAccess, startDoctor } from '../core/doctor.ts';
import { findRepoRoot } from '../core/env.ts';
import type { EnvFlags } from '../core/env.ts';
import { ExitError, GuardError } from '../core/errors.ts';
import { isDir, plainPath, resolvePath } from '../core/files.ts';
import { dumps } from '../core/json.ts';
import { bold, commandLine, green, print, printError, printStatus, red } from '../core/output.ts';
import { PLAN_ROOT, planExitCode, planStatus, readPlan, writePlan } from '../core/plan.ts';
import { equal, get, item, str } from '../core/python.ts';
import { connect, printValidation } from '../core/reconcile.ts';
import type { Connect } from '../core/reconcile.ts';
import { Applier, ApplyFailure, BATCH_SIZE, RowFailure, UnknownOutcome, stepsOf } from './apply.ts';
import { diff, doubleConfirmation } from './diff.ts';
import { isKnownDev, stageEnvironment } from './environment.ts';
import type { StageEnvironment } from './environment.ts';
import { compose, findDataRoot } from './model.ts';
import type { Model } from './model.ts';
import { canonical, confirmationError, countOf, hashModel, needsTyping, renderPlan } from './plan.ts';
import type { DataPlan } from './plan.ts';
import { BYPASS_PRIVILEGE, hasBypassPrivilege, readServer, readTable, skipsCustomLogic, tableError } from './server.ts';
import type { ServerState } from './server.ts';
import { validatePath, validateRoot } from './validate.ts';

const DOMAIN = 'data';
const PLAN_FOLDER = `${PLAN_ROOT}/data`;
const PLAN_VERSION = 3;

const open = connect({ domain: DOMAIN, debugVariable: 'DVAC_DEBUG' });

/** The valid model of a stage, with its folder. */
function openModel(given: string, stage: string): { root: string; model: Model } {
  const root = findDataRoot(given);
  if (!isDir(root)) throw new ExitError(`ERROR: ${given} is not a data folder`);
  const { errors } = validateRoot(root, stage);
  if (errors.length) {
    for (const e of errors) printError(red('  ✗ ') + e);
    throw new ExitError(`ERROR: the model is invalid (${errors.length} error(s)) — run validate and fix it first`);
  }
  return { root, model: { stage, tables: compose(root, stage) } };
}

async function computePlan(given: string, flags: EnvFlags, connectTo: Connect): Promise<{ api: Api; plan: DataPlan }> {
  const repoRoot = findRepoRoot(given);
  const env = stageEnvironment(repoRoot, flags);
  const { root, model } = openModel(given, env.stage);
  const api = connectTo(env);
  const who = await api.get('WhoAmI');
  const organization = await api.getOrNull(`organizations(${str(item(who, 'OrganizationId'))})?$select=name`);
  const server = await readServer(api, model, str(item(who, 'UserId')));
  const { actions, blocked, warnings, bypass } = diff(model, server);
  const plan = {
    plan_version: PLAN_VERSION,
    created: new Date().toISOString().replace(/\.\d+Z$/, '+00:00'),
    stage: env.stage,
    env_url: env.url,
    env_source: env.source,
    typed_confirmation: !isKnownDev(repoRoot, env),
    org_id: item(who, 'OrganizationId'),
    org_name: organization === null ? null : get(organization, 'name'),
    az_account: api.account(),
    data_dir: root,
    model_hash: hashModel(root, env.stage),
    actions,
    blocked,
    warnings,
    bypass,
    double_confirmation: doubleConfirmation(actions),
  };
  return { api, plan };
}

/** Outside dev, the values that only the user types stay placeholders. */
export function nextCommand(
  given: string, plan: Pick<DataPlan, 'stage' | 'actions'> & { typed_confirmation?: boolean }, planFile: string, { url, tenant }: EnvFlags,
): string {
  const { stage, actions } = plan;
  const command = commandLine(
    DOMAIN, 'apply', resolvePath(given), '--stage', stage, '--plan-file', planFile,
    ...(url ? ['--env-url', url] : []), ...(tenant ? ['--tenant', tenant] : []),
  );
  if (!needsTyping(plan)) return command;
  return `${command} --confirm-url <URL TYPED BY THE USER>` +
    (countOf(actions, 'delete') ? ' --confirm-deletes <COUNT TYPED BY THE USER>' : '');
}

async function planCommand(args: Args): Promise<number> {
  const given = args.need('path');
  const flags = envFlags(args);
  const { plan } = await computePlan(given, flags, open);
  const chosen = args.text('out');
  const projectRoot = findRepoRoot(given);
  const out = chosen ? plainPath(chosen) : path.join(projectRoot, PLAN_FOLDER, plan.stage, 'plan.json');
  writePlan(out, dumps(plan, { indent: 2 }), chosen ? null : path.join(projectRoot, PLAN_ROOT));
  if (args.flag('json')) print(dumps({ ...plan, plan_file: out }, { indent: 2 }));
  else {
    renderPlan(plan);
    const status = planStatus(plan);
    const planFile = resolvePath(out);
    printStatus(status, {
      planFile,
      confirmations: plan.double_confirmation,
      fix: status === 'blocked' ? 'change the model so nothing is blocked, then re-run plan' : undefined,
      next: status === 'changes-pending' ? nextCommand(given, plan, planFile, flags) : undefined,
    });
  }
  return planExitCode(plan, args.flag('detailed-exitcode'));
}

const REPLAN = 're-run plan, show the new plan to the user and get a new confirmation';

async function applyCommand(args: Args): Promise<number> {
  const given = args.need('path');
  const stage = args.need('stage');
  const saved = readPlan(args.need('plan-file'));
  if (!equal(get(saved, 'plan_version'), PLAN_VERSION)) {
    printStatus('stale-plan', { reason: 'the plan file was written by another version of the tool', fix: REPLAN });
    return 1;
  }
  if (get(saved, 'stage') !== stage.toLowerCase()) {
    printStatus('error', {
      reason: `the plan file is for stage '${str(get(saved, 'stage'))}', not '${stage}'`,
      fix: 'apply the plan with the stage it was computed for, or re-run plan',
    });
    return 1;
  }
  const flags = envFlags(args);
  const { api, plan } = await computePlan(given, flags, open).catch((error: unknown) => {
    print('Nothing was applied: the environment could not be compared with the plan.');
    throw error;
  });
  if (canonical(plan) !== canonical(saved)) {
    printStatus('stale-plan', { reason: 'the model or the environment changed since the plan was computed', fix: REPLAN });
    return 1;
  }
  if (plan.blocked.length) {
    printStatus('blocked', {
      reason: 'the plan contains blocked changes', fix: 'change the model so nothing is blocked, then re-run plan',
    });
    return 1;
  }
  if (!plan.actions.length) {
    printStatus('no-changes');
    return 0;
  }
  const refusal = confirmationError(plan, args.text('confirm-url'), args.int('confirm-deletes'));
  if (refusal) {
    printStatus('refused', { reason: refusal, fix: 'ask the user to type the value; never fill it in yourself' });
    return 1;
  }
  if (!(await write(api, plan, args.int('batch-size')))) return 1;

  const { plan: after } = await computePlan(given, flags, () => api);
  if (after.actions.length || after.blocked.length) {
    print(red('Post-apply check FAILED — the environment still differs from the model. Remaining differences:'));
    renderPlan(after);
    printStatus('error', {
      reason: 'the environment still differs from the model after apply',
      fix: 'investigate the remaining differences above; do not retry blindly',
    });
    return 1;
  }
  print(green('Post-apply plan is empty — the environment matches the model.'));
  printStatus('applied');
  return 0;
}

/** Writes the rows, one line each. False when it stopped at a failure. */
async function write(api: Api, plan: DataPlan, batchSize: number | undefined): Promise<boolean> {
  const applier = new Applier(api, plan, batchSize);
  const steps = stepsOf(plan.actions);
  let done = 0;
  let failure: ApplyFailure | null = null;
  print(bold(`Applying ${steps.length} write(s) to ${plan.env_url} (stage ${plan.stage})`));
  try {
    await applier.run(steps, (op, { table, row }) => {
      done++;
      print(`  ${green('✓')} ${op.padEnd(10)} ${table}[${row}]`);
    });
  } catch (error) {
    if (!(error instanceof ApplyFailure)) throw error;
    failure = error;
    if (error instanceof RowFailure) print(`  ${red('✗')} ${error.op.padEnd(10)} ${error.action.table}[${error.action.row}]`);
    if (error instanceof UnknownOutcome) {
      print(`  ${red('?')} ${error.op.padEnd(10)} ${error.table}: batch of ${error.actions.length} row(s) — outcome unknown`);
    }
    print(`      ${error.message}`);
  }
  print(`\n${done}/${steps.length} write(s) applied in ${applier.requests} request(s).`);
  if (!failure) return true;
  printStatus('error', failure.unknown ? {
    reason: 'Dataverse gave no usable answer: the last write may or may not be applied',
    fix: 'do not re-apply this plan — re-run plan (it reads the real state), confirm, apply the new plan',
  } : {
    reason: `stopped at the first failure: ${failure.message}`,
    fix: 'see references/plan-apply.md, fix the cause, then re-run plan',
  });
  return false;
}

async function doctorCommand(args: Args): Promise<number> {
  const { line, exitCode } = startDoctor(DOMAIN, args.text('min-cli'));
  const given = args.text('path');
  const root = given ? findDataRoot(given) : null;
  let env: StageEnvironment;
  try {
    env = stageEnvironment(findRepoRoot(root ?? process.cwd()), envFlags(args));
    line(true, `stage guard: ${env.stage} — ${env.source} → ${env.url}`);
  } catch (error) {
    if (!(error instanceof GuardError)) throw error;
    line(false, 'stage guard', error.message);
    return 1;
  }
  await checkAccess(env, open, line, async (api) => {
    const who = await api.get('WhoAmI');
    line(true, `WhoAmI: user ${str(get(who, 'UserId'))}, organization ${str(get(who, 'OrganizationId'))}`);
    if (root === null || !isDir(root)) return;
    const infos: ServerState['infos'] = new Map();
    const { errors } = validateRoot(root, env.stage);
    line(!errors.length, 'the model is valid', `${errors.length} error(s): run validate and fix them first`);
    if (errors.length) return;
    const tables = compose(root, env.stage);
    for (const [name, spec] of tables) {
      const error = tableError(await readTable(api, name, infos), spec);
      line(error === null, `${name}: table and alternate key (${spec.key.join(', ')}) ready`, error ?? '');
    }
    if (![...tables.values()].some(skipsCustomLogic)) return;
    const allowed = await hasBypassPrivilege(api, str(item(who, 'UserId')));
    line(allowed !== false, `${BYPASS_PRIVILEGE} for bypass${allowed === null ? ' (could not check)' : ''}`,
      'an admin must grant it, or remove sync/async from bypass');
  });
  return exitCode();
}

const TARGET_OPTIONS: readonly OptionSpec[] = [
  { flag: '--stage', type: 'text', required: true, help: 'target stage (dev, uat, prod…) — never defaults' },
  { flag: '--env-url', type: 'text', help: "Dataverse URL of the stage's environment (overrides DATAVERSE_URL and .env.<stage>)" },
  { flag: '--tenant', type: 'text', help: 'Entra tenant id used for the az token' },
];

export const data: Domain = {
  help: 'rows of configuration and reference tables (*.dv.data.yaml)',
  commands: {
    doctor: {
      spec: {
        help: 'check tooling, az session, stage guard, tables and keys',
        positionals: [{ name: 'path', count: 'optional', help: 'data dir (enables the table and key checks)' }],
        options: [...TARGET_OPTIONS, MIN_CLI],
      },
      run: doctorCommand,
      footer: true,
    },
    validate: {
      spec: {
        help: 'offline validation of the data model',
        positionals: [{ name: 'path', count: 'one', help: 'data dir or a file in it' }],
        options: [
          { flag: '--stage', type: 'text', help: 'validate the base files and this stage only (default: every stage)' },
        ],
      },
      run: (args) => printValidation(validatePath(args.need('path'), (args.text('stage') ?? '').toLowerCase() || null)),
      footer: true,
    },
    plan: {
      spec: {
        help: "read-only diff against the stage's environment",
        positionals: [{ name: 'path', count: 'one', help: 'data dir' }],
        options: [
          { flag: '--out', type: 'text', help: `plan file (default <repo-root>/${PLAN_FOLDER}/<stage>/plan.json)` },
          { flag: '--json', help: 'machine-readable output' },
          {
            flag: '--detailed-exitcode',
            help: 'CI: exit 2 when changes are pending, 1 when blocked (default: 0 once computed)',
          },
          ...TARGET_OPTIONS,
        ],
      },
      run: planCommand,
      footer: true,
    },
    apply: {
      spec: {
        help: 'execute a saved plan (aborts if stale)',
        positionals: [{ name: 'path', count: 'one', help: 'data dir' }],
        options: [
          { flag: '--plan-file', type: 'text', required: true, help: 'the plan file written by plan' },
          { flag: '--confirm-url', type: 'text', help: 'outside dev: the environment URL, typed by the user' },
          { flag: '--confirm-deletes', type: 'int', help: 'outside dev: the number of deletes, typed by the user' },
          {
            flag: '--batch-size', type: 'int',
            help: `rows per CreateMultiple/UpdateMultiple request (default ${BATCH_SIZE}; 1 = row by row)`,
          },
          ...TARGET_OPTIONS,
        ],
      },
      run: applyCommand,
      footer: true,
    },
  },
};
