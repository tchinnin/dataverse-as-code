/** The commands that work the same way in every domain: doctor, validate, plan, apply. */
import * as path from 'node:path';
import { Api, checkSolution } from './api.ts';
import type { Args } from './args.ts';
import { azJson, azPath, tokenAccount } from './az.ts';
import { DEV_ENV_OPTIONS, envFlags, repeatedEnvFlags } from './command.ts';
import type { Command } from './command.ts';
import { devEnvironment, findRepoRoot } from './env.ts';
import type { EnvFlags, Environment } from './env.ts';
import { ApiError, GuardError, OperationError } from './errors.ts';
import { plainPath, resolvePath, writeNativeText } from './files.ts';
import { dumps } from './json.ts';
import type { Json } from './json.ts';
import { findModelDir, hashFiles, loadYamlFile, validatedModel } from './model.ts';
import type { ModelAt, ModelFormat } from './model.ts';
import { bold, commandLine, green, grey, print, printStatus, red, yellow } from './output.ts';
import { canonical, planExitCode, planStatus, readPlan } from './plan.ts';
import type { Plan, PlanDiff } from './plan.ts';
import { PyError, equal, get, lower, str } from './python.ts';
import type { Value } from './python.ts';
import type { Report } from './report.ts';

/** Opens the client of an environment. */
export type Connect = (env: Environment) => Api;

/** Executes the actions of a plan. */
export interface Executor<A> {
  /** Actions executed in one call. Default: one by one. */
  batches?: (actions: readonly A[]) => A[][];
  run: (batch: readonly A[]) => Promise<void>;
  /** Last step, also after a failure. */
  publish?: () => Promise<void>;
}

/** Prints one check of doctor. */
export type CheckLine = (passed: boolean, label: string, fix?: string) => void;

/** A domain whose model describes components of one dev environment. */
export interface Tool<M, S, A extends Json, B extends Json, U extends Json> extends ModelFormat<M> {
  /** `metadata`: name of the command and of the plan folder. */
  domain: string;
  /** Environment variable that prints every call to the Web API. */
  debugVariable: string;
  /** Version of the plan file, different from the one of the Python tool: a plan written by the
   * one is stale for the other. */
  planVersion: number;
  solutionOf: (meta: Value) => string;
  metaOf: (model: M) => Value;
  /** Reads the environment, after checking the solution. */
  read: (api: Api, model: M) => Promise<S>;
  diff: (model: M, state: S) => PlanDiff<A, B, U>;
  confirmations: (actions: readonly A[], model: M) => string[];
  render: (plan: Plan<A, B, U>) => void;
  executor: (api: Api, model: M, state: S) => Executor<A>;
  /** One line per action, shown by apply. */
  label: (action: A) => string;
  /** How the check after an apply reads the environment. */
  strongRead: string;
  /** Checks of doctor on the environment itself, then on the model. */
  check?: (api: Api, line: CheckLine) => Promise<void>;
  checkModel?: (api: Api, model: () => M, line: CheckLine) => Promise<void>;
}

/** Opens the client of a domain. */
export const connect = ({ domain, debugVariable }: { domain: string; debugVariable: string }): Connect =>
  (env) => new Api(env, { agent: `dvac-${domain}`, debugVariable });

export interface PlanInput {
  model: string;
  flags: EnvFlags;
  api: Connect;
  /** Reads bypass the metadata cache. */
  strong?: boolean;
}

export interface PlanResult<M, S, A, B, U> extends ModelAt<M> {
  api: Api;
  state: S;
  plan: Plan<A, B, U>;
}

export async function computePlan<M, S, A extends Json, B extends Json, U extends Json>(
  tool: Tool<M, S, A, B, U>, input: PlanInput,
): Promise<PlanResult<M, S, A, B, U>> {
  const { modelDir, model } = validatedModel(tool, input.model);
  const env = devEnvironment(findRepoRoot(modelDir), input.flags);
  const api = input.api(env);
  api.strong = input.strong ?? false;
  const state = await tool.read(api, model);
  const { actions, blocked, unmanaged } = tool.diff(model, state);
  const plan = {
    plan_version: tool.planVersion,
    created: new Date().toISOString().replace(/\.\d+Z$/, '+00:00'),
    env_url: env.url,
    env_source: env.source,
    az_account: tokenAccount(api.token()),
    solution: tool.solutionOf(tool.metaOf(model)),
    model_dir: modelDir,
    model_hash: hashFiles(tool.files(modelDir)),
    actions,
    blocked,
    unmanaged,
    double_confirmation: tool.confirmations(actions, model),
  };
  return { modelDir, model, api, state, plan };
}

export function printValidation({ errors, warnings }: Report): number {
  for (const w of warnings) print(yellow('  ⚠ ') + w);
  for (const e of errors) print(red('  ✗ ') + e);
  if (errors.length) {
    print(red(`\nInvalid — ${errors.length} error(s), ${warnings.length} warning(s).`));
    return 1;
  }
  print(green(`Valid — ${warnings.length} warning(s).`));
  return 0;
}

export async function planCommand<M, S, A extends Json, B extends Json, U extends Json>(
  tool: Tool<M, S, A, B, U>, args: Args, open: Connect = connect(tool),
): Promise<number> {
  const flags = envFlags(args);
  const { modelDir, plan } = await computePlan(tool, { model: args.need('model'), flags, api: open });
  const out = args.text('out')
    ? plainPath(args.need('out'))
    : path.join(findRepoRoot(modelDir), `.dv-${tool.domain}`, 'plan.json');
  writeNativeText(out, dumps(plan, { indent: 2, defaultStr: true }));
  if (args.flag('json')) {
    print(dumps({ ...plan, plan_file: out }, { indent: 2, defaultStr: true }));
  } else {
    tool.render(plan);
    const status = planStatus(plan);
    const planFile = resolvePath(out);
    printStatus(status, {
      planFile,
      confirmations: plan.double_confirmation,
      fix: status === 'blocked' ? 'change the model so nothing is blocked, then re-run plan' : undefined,
      next:
        status === 'changes-pending'
          ? commandLine(tool.domain, 'apply', modelDir, '--plan-file', planFile, ...repeatedEnvFlags(flags))
          : undefined,
    });
  }
  return planExitCode(plan, args.flag('detailed-exitcode'));
}

/** Failures that stop an apply; what is already done is reported. */
const stopsApply = (error: unknown): error is Error =>
  error instanceof ApiError || error instanceof OperationError || (error instanceof PyError && error.kind === 'KeyError');

const REPLAN = 're-run plan, show the new plan to the user and get a new confirmation';

export async function applyCommand<M, S, A extends Json, B extends Json, U extends Json>(
  tool: Tool<M, S, A, B, U>, args: Args, open: Connect = connect(tool),
): Promise<number> {
  const saved = readPlan(args.need('plan-file'));
  if (!equal(get(saved, 'plan_version'), tool.planVersion)) {
    printStatus('stale-plan', { reason: 'the plan file was written by another version of the tool', fix: REPLAN });
    return 1;
  }
  const input = { model: args.need('model'), flags: envFlags(args) };
  const { model, api, state, plan } = await computePlan(tool, { ...input, api: open });
  if (canonical(plan) !== canonical(saved)) {
    printStatus('stale-plan', { reason: 'the model or the environment changed since the plan was computed', fix: REPLAN });
    return 1;
  }
  const { actions } = plan;
  if (plan.blocked.length) {
    printStatus('blocked', {
      reason: 'the plan contains blocked changes', fix: 'change the model so nothing is blocked, then re-run plan',
    });
    return 1;
  }
  if (!actions.length) {
    printStatus('no-changes');
    return 0;
  }

  // Every read from here on follows our own writes: bypass the metadata cache.
  api.strong = true;
  const executor = tool.executor(api, model, state);
  let done = 0;
  let failure: Error | null = null;
  print(bold(`Applying ${actions.length} change(s) to ${plan.env_url} (${plan.solution})`));
  for (const batch of executor.batches?.(actions) ?? actions.map((a) => [a])) {
    try {
      await executor.run(batch);
      done += batch.length;
      for (const a of batch) print(`  ${green('✓')} ${tool.label(a)}`);
    } catch (error) {
      if (!stopsApply(error)) throw error;
      failure = error;
      for (const a of batch) print(`  ${red('✗')} ${tool.label(a)}`);
      print(`      ${error.message}`);
      break;
    }
  }
  if (executor.publish) {
    try {
      await executor.publish();
      print(`  ${green('✓')} publish`);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      print(`  ${red('✗')} publish: ${error.message}`);
      failure ??= error;
    }
  }

  print(`\n${done}/${actions.length} change(s) applied.`);
  if (failure) {
    printStatus('error', {
      reason: `stopped at the first failure: ${failure.message}`,
      fix: "see 'Common Dataverse errors' in references/plan-apply.md, fix the cause, then re-run plan",
    });
    return 1;
  }
  const { plan: after } = await computePlan(tool, { ...input, api: () => api, strong: true });
  if (after.actions.length || after.blocked.length) {
    // Read with Consistency: Strong, so this is a real gap, not cache lag.
    print(
      red(
        'Post-apply check FAILED — the environment still differs from the model after apply ' +
          `(${tool.strongRead}). Remaining differences:`,
      ),
    );
    tool.render(after);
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

export async function doctorCommand<M, S, A extends Json, B extends Json, U extends Json>(
  tool: Tool<M, S, A, B, U>, args: Args, open: Connect = connect(tool),
): Promise<number> {
  const failures: string[] = [];
  const line: CheckLine = (passed, label, fix = '') => {
    print(`  ${passed ? green('✓') : red('✗')} ${label}`);
    if (passed) return;
    failures.push(label);
    if (fix) print(grey(`      → ${fix}`));
  };
  print(bold(`dvac ${tool.domain} doctor`));
  const [major = 0] = process.versions.node.split('.').map(Number);
  line(major >= 22, `Node.js ≥ 22 (${process.versions.node})`, 'install Node.js 22+');
  line(azPath() !== null, 'Azure CLI (az) on PATH', 'install the Azure CLI');
  const given = args.text('model');
  const modelDir = given ? findModelDir(given, tool.metaFile) : null;
  let env: Environment;
  try {
    env = devEnvironment(findRepoRoot(modelDir ?? process.cwd()), envFlags(args));
    line(true, `dev guard: ${env.source} → ${env.url}`);
  } catch (error) {
    if (!(error instanceof GuardError)) throw error;
    line(false, 'dev guard', error.message);
    return 1;
  }
  try {
    const account = azJson(['account', 'show']);
    const tenant = get(account, 'tenantId');
    line(true, `az session: ${str(get(get(account, 'user', new Map()), 'name'))} (tenant ${str(tenant)})`);
    const api = open(env);
    api.token();
    if (env.tenant && lower(get(account, 'tenantId', '')) !== env.tenant.toLowerCase()) {
      print(
        yellow(
          '      ⚠ active az tenant differs from the configured TENANT_ID — ' +
            `reusing the existing az session ${api.azSession ?? 'None'}`,
        ),
      );
    }
    line(true, 'access token for the dev environment');
    line(true, `WhoAmI: user ${str(get(await api.get('WhoAmI'), 'UserId'))}`);
    await tool.check?.(api, line);
    if (modelDir !== null) {
      const solution = tool.solutionOf(loadYamlFile(path.join(modelDir, tool.metaFile)));
      await checkSolution(api, solution);
      line(true, `solution '${solution}' exists and is unmanaged`);
      await tool.checkModel?.(api, () => tool.load(modelDir), line);
    }
  } catch (error) {
    if (!(error instanceof GuardError || error instanceof ApiError || error instanceof OperationError)) throw error;
    line(false, 'Dataverse access', error.message);
  }
  return failures.length ? 1 : 0;
}

export function reconcileCommands<M, S, A extends Json, B extends Json, U extends Json>(
  tool: Tool<M, S, A, B, U>, validatePath: (file: string) => Report,
): Record<'doctor' | 'validate' | 'plan' | 'apply', Command> {
  const modelHelp = `model dir (holds ${tool.metaFile}) or a path below it`;
  return {
    doctor: {
      spec: {
        help: 'check tooling, az session, dev guard and solution',
        positionals: [{ name: 'model', count: 'optional', help: 'model dir (enables the solution check)' }],
        options: DEV_ENV_OPTIONS,
      },
      run: (args) => doctorCommand(tool, args),
      footer: true,
    },
    validate: {
      spec: {
        help: 'offline validation of the model or one file',
        positionals: [{ name: 'path', count: 'one', help: `model dir or a *.dv.${tool.domain}.yaml file` }],
        options: [],
      },
      run: (args) => printValidation(validatePath(args.need('path'))),
      footer: true,
    },
    plan: {
      spec: {
        help: 'read-only diff against the dev environment',
        positionals: [{ name: 'model', count: 'one', help: modelHelp }],
        options: [
          { flag: '--out', type: 'text', help: `plan file (default <repo-root>/.dv-${tool.domain}/plan.json)` },
          { flag: '--json', help: 'machine-readable output' },
          {
            flag: '--detailed-exitcode',
            help: 'CI: exit 2 when changes are pending, 1 when blocked (default: 0 once computed)',
          },
          ...DEV_ENV_OPTIONS,
        ],
      },
      run: (args) => planCommand(tool, args),
      footer: true,
    },
    apply: {
      spec: {
        help: 'execute a saved plan (aborts if stale)',
        positionals: [{ name: 'model', count: 'one', help: modelHelp }],
        options: [
          { flag: '--plan-file', type: 'text', required: true, help: 'the plan file written by plan' },
          ...DEV_ENV_OPTIONS,
        ],
      },
      run: (args) => applyCommand(tool, args),
      footer: true,
    },
  };
}
