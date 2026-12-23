/** The commands that work the same way in every domain: doctor, validate, plan, apply. */
import * as path from 'node:path';
import { Api, checkSolution } from './api.ts';
import type { Args } from './args.ts';
import { tokenAccount } from './az.ts';
import { ENV_OPTIONS, MIN_CLI, envFlags, repeatedEnvFlags } from './command.ts';
import type { Command } from './command.ts';
import { checkAccess, startDoctor } from './doctor.ts';
import type { CheckLine } from './doctor.ts';
import { customizationEnvironment, findRepoRoot } from './env.ts';
import type { EnvFlags, Environment } from './env.ts';
import { ApiError, GuardError, NetworkError, OperationError } from './errors.ts';
import { plainPath, resolvePath } from './files.ts';
import { dumps } from './json.ts';
import type { Json } from './json.ts';
import { findModelDir, hashFiles, loadYamlFile, validatedModel } from './model.ts';
import type { ModelFormat } from './model.ts';
import { bold, commandLine, green, print, printStatus, red, yellow } from './output.ts';
import { yamlNotes } from './yaml/load.ts';
import { PLAN_ROOT, canonical, planExitCode, planStatus, readPlan, writePlan } from './plan.ts';
import type { Plan, PlanDiff, PlanHeader } from './plan.ts';
import { PyError, equal, get, str } from './python.ts';
import type { Value } from './python.ts';
import type { Report } from './report.ts';

/** Opens the client of an environment. */
export type Connect = (env: Environment) => Api;

/** Executes the actions of a plan. */
export interface Executor<A> {
  /** Actions executed in one call. Default: one by one. */
  batches?: (actions: readonly A[]) => A[][];
  run: (batch: readonly A[]) => Promise<void>;
  /** What the user should know about the changes. */
  notes?: () => readonly string[];
  /** Last step, also after a failure. */
  publish?: () => Promise<void>;
}

/** The model a command was given. */
export interface Opened<M> {
  model: M;
  /** A folder of the repo that holds the model. */
  folder: string;
  /** What the NEXT command names. */
  path: string;
}

/** The checks of doctor that belong to a domain. */
export interface DoctorChecks {
  /** A folder of the repo that holds the model, null when none is given or found. */
  folder: string | null;
  /** The command line tools the domain needs, besides az. */
  tools?: (line: CheckLine) => void;
  /** Their session. */
  session?: (env: Environment, line: CheckLine) => void;
  /** The environment, then the model in it. */
  server?: (api: Api, line: CheckLine) => Promise<void>;
  /** What needs no environment, checked last. */
  local?: (line: CheckLine) => void;
}

/** The argument that names the model. */
export interface ModelArgument {
  name: string;
  help: string;
  doctorHelp: string;
  validateHelp: string;
}

type AnyPlan = PlanHeader & PlanDiff<Json, Json, Json>;
type ActionOf<P extends AnyPlan> = P['actions'][number];

/** A domain whose model describes components of a solution. */
export interface Tool<M, S, P extends AnyPlan> {
  /** `metadata`: name of the command. */
  domain: string;
  /** Folder of the plan, at the root of the repo. */
  planFolder: string;
  /** Environment variable that prints every call to the Web API. */
  debugVariable: string;
  /** Version of the plan file: a plan written with another one is stale. */
  planVersion: number;
  argument: ModelArgument;
  doctorHelp: string;
  /** The valid model a path belongs to, or an ExitError. */
  open: (path: string) => Opened<M>;
  /** Reads the environment, after checking the solution. */
  read: (api: Api, model: M) => Promise<S>;
  plan: (header: PlanHeader, opened: Opened<M>, state: S) => P;
  /** The field that says what the plan is about: the apply is refused when it changed. */
  target: string;
  /** What may have changed since the plan was computed. */
  sources: string;
  confirmations: (plan: P) => readonly string[];
  render: (plan: P) => void;
  /** Where the changes are made, shown by apply. */
  destination: (plan: P) => string;
  executor: (api: Api, model: M, state: S) => Executor<ActionOf<P>>;
  /** Checks what the changes need besides the Web API, before the first one: a GuardError or an
   * OperationError when it is missing. */
  ready?: (plan: P) => void;
  /** Other failures that stop an apply, besides the errors of the Web API and of the tool. */
  stops?: (error: Error) => boolean;
  /** One line per action, shown by apply. */
  label: (action: ActionOf<P>) => string;
  /** How the check after an apply reads the environment. */
  strongRead: string;
  doctor: (path: string | undefined) => DoctorChecks;
}

/** A domain whose model is one folder, with a `_meta` file that names its solution. */
export interface FolderTool<M, S, A, B, U> extends ModelFormat<M> {
  domain: string;
  debugVariable: string;
  planVersion: number;
  solutionOf: (meta: Value) => string;
  metaOf: (model: M) => Value;
  read: (api: Api, model: M) => Promise<S>;
  diff: (model: M, state: S) => PlanDiff<A, B, U>;
  confirmations: (actions: readonly A[], model: M, state: S) => string[];
  render: (plan: Plan<A, B, U>) => void;
  executor: (api: Api, model: M, state: S) => Executor<A>;
  label: (action: A) => string;
  strongRead: string;
  /** Checks of doctor on the environment itself, then on the model. */
  check?: (api: Api, line: CheckLine) => Promise<void>;
  checkModel?: (api: Api, model: () => M, line: CheckLine) => Promise<void>;
}

export function folderTool<M, S, A extends Json, B extends Json, U extends Json>(
  format: FolderTool<M, S, A, B, U>,
): Tool<M, S, Plan<A, B, U>> & ModelFormat<M> {
  const { domain, metaFile } = format;
  return {
    ...format,
    planFolder: `${PLAN_ROOT}/${domain}`,
    argument: {
      name: 'path', help: `model dir (holds ${metaFile}) or a path below it`, doctorHelp: 'model dir (enables the solution check)',
      validateHelp: `model dir or a *.dv.${domain}.yaml file`,
    },
    doctorHelp: 'check tooling, az session, environment and solution',
    open: (given) => {
      const { modelDir, model } = validatedModel(format, given);
      return { model, folder: modelDir, path: modelDir };
    },
    plan: (header, { model, folder }, state) => {
      const { actions, blocked, unmanaged } = format.diff(model, state);
      return {
        ...header,
        solution: format.solutionOf(format.metaOf(model)),
        model_dir: folder,
        model_hash: hashFiles(format.files(folder)),
        actions,
        blocked,
        unmanaged,
        double_confirmation: format.confirmations(actions, model, state),
      };
    },
    target: 'solution',
    sources: 'the model or the environment',
    confirmations: (plan) => plan.double_confirmation,
    destination: (plan) => `${plan.env_url} (${plan.solution})`,
    doctor: (given) => {
      const folder = given ? findModelDir(given, metaFile) : null;
      return {
        folder,
        server: async (api, line) => {
          await format.check?.(api, line);
          if (folder === null) return;
          const solution = format.solutionOf(loadYamlFile(path.join(folder, metaFile)));
          await checkSolution(api, solution);
          line(true, `solution '${solution}' exists and is unmanaged`);
          await format.checkModel?.(api, () => format.load(folder), line);
        },
      };
    },
  };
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

export interface PlanResult<M, S, P> extends Opened<M> {
  api: Api;
  state: S;
  plan: P;
}

export async function computePlan<M, S, P extends AnyPlan>(
  tool: Tool<M, S, P>, input: PlanInput,
): Promise<PlanResult<M, S, P>> {
  const opened = tool.open(input.model);
  const env = customizationEnvironment(findRepoRoot(opened.folder), input.flags);
  const api = input.api(env);
  api.strong = input.strong ?? false;
  const state = await tool.read(api, opened.model);
  const header = {
    plan_version: tool.planVersion,
    created: new Date().toISOString().replace(/\.\d+Z$/, '+00:00'),
    env_url: env.url,
    env_source: env.source,
    env_stage: env.stage,
    az_account: tokenAccount(api.token()),
  };
  return { ...opened, api, state, plan: tool.plan(header, opened, state) };
}

export function printValidation({ errors, warnings: reported }: Report): number {
  const notes = [...yamlNotes].flatMap(([file, lines]) => lines.map((line) => `[${path.basename(file)}] ${line}`));
  const warnings = [...reported, ...notes];
  for (const w of warnings) print(yellow('  ⚠ ') + w);
  for (const e of errors) print(red('  ✗ ') + e);
  if (errors.length) {
    print(red(`\nInvalid — ${errors.length} error(s), ${warnings.length} warning(s).`));
    return 1;
  }
  print(green(`Valid — ${warnings.length} warning(s).`));
  return 0;
}

export async function planCommand<M, S, P extends AnyPlan>(
  tool: Tool<M, S, P>, args: Args, open: Connect = connect(tool),
): Promise<number> {
  const flags = envFlags(args);
  const { folder, path: target, plan } = await computePlan(tool, { model: args.need(tool.argument.name), flags, api: open });
  const repoRoot = findRepoRoot(folder);
  const planFolder = path.join(repoRoot, tool.planFolder);
  const chosen = args.text('out');
  const out = chosen ? plainPath(chosen) : path.join(planFolder, 'plan.json');
  writePlan(out, dumps(plan, { indent: 2, defaultStr: true }), chosen ? null : path.join(repoRoot, PLAN_ROOT));
  if (args.flag('json')) {
    print(dumps({ ...plan, plan_file: out }, { indent: 2, defaultStr: true }));
  } else {
    tool.render(plan);
    const status = planStatus(plan);
    if (status === 'changes-pending') {
      try {
        tool.ready?.(plan);
      } catch (error) {
        if (!(error instanceof GuardError || error instanceof OperationError)) throw error;
        print(yellow(`\n⚠ apply will refuse to start: ${error.message}`));
      }
    }
    const planFile = resolvePath(out);
    printStatus(status, {
      planFile,
      confirmations: tool.confirmations(plan),
      fix: status === 'blocked' ? 'change the model so nothing is blocked, then re-run plan' : undefined,
      next:
        status === 'changes-pending'
          ? commandLine(tool.domain, 'apply', target, '--plan-file', planFile, ...repeatedEnvFlags(flags))
          : undefined,
    });
  }
  return planExitCode(plan, args.flag('detailed-exitcode'));
}

/** Failures that stop an apply; what is already done is reported. */
const stopsApply = (error: unknown): error is Error =>
  error instanceof ApiError || error instanceof NetworkError || error instanceof OperationError || (error instanceof PyError && error.kind === 'KeyError');

const REPLAN = 're-run plan, show the new plan to the user and get a new confirmation';

export async function applyCommand<M, S, P extends AnyPlan>(
  tool: Tool<M, S, P>, args: Args, open: Connect = connect(tool),
): Promise<number> {
  const saved = readPlan(args.need('plan-file'));
  if (!equal(get(saved, 'plan_version'), tool.planVersion)) {
    printStatus('stale-plan', { reason: 'the plan file was written by another version of the tool', fix: REPLAN });
    return 1;
  }
  const input = { model: args.need(tool.argument.name), flags: envFlags(args) };
  const { model, api, state, plan } = await computePlan(tool, { ...input, api: open }).catch((error: unknown) => {
    print('Nothing was applied: the environment could not be compared with the plan.');
    throw error;
  });
  if (canonical(plan, tool.target) !== canonical(saved, tool.target)) {
    printStatus('stale-plan', { reason: `${tool.sources} changed since the plan was computed`, fix: REPLAN });
    return 1;
  }
  const actions: readonly ActionOf<P>[] = plan.actions;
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

  tool.ready?.(plan);

  // Every read from here on follows our own writes: bypass the metadata cache.
  api.strong = true;
  const executor = tool.executor(api, model, state);
  let done = 0;
  let failure: Error | null = null;
  print(bold(`Applying ${actions.length} change(s) to ${tool.destination(plan)}`));
  for (const batch of executor.batches?.(actions) ?? actions.map((a) => [a])) {
    try {
      await executor.run(batch);
      done += batch.length;
      for (const a of batch) print(`  ${green('✓')} ${tool.label(a)}`);
    } catch (error) {
      if (!stopsApply(error) && !(error instanceof Error && tool.stops?.(error))) throw error;
      failure = error;
      for (const a of batch) print(`  ${red('✗')} ${tool.label(a)}`);
      print(`      ${error.message}`);
      break;
    }
  }
  for (const note of executor.notes?.() ?? []) print(yellow(`  note: ${note}`));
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

export async function doctorCommand<M, S, P extends AnyPlan>(
  tool: Tool<M, S, P>, args: Args, open: Connect = connect(tool),
): Promise<number> {
  const { line, exitCode } = startDoctor(tool.domain, args.text('min-cli'));
  const checks = tool.doctor(args.text(tool.argument.name));
  checks.tools?.(line);
  let env: Environment;
  try {
    env = customizationEnvironment(findRepoRoot(checks.folder ?? process.cwd()), envFlags(args));
    line(true, `environment: ${env.stage === null ? '' : `${env.stage} — `}${env.source} → ${env.url}`);
  } catch (error) {
    if (!(error instanceof GuardError)) throw error;
    line(false, 'environment', error.message);
    return 1;
  }
  checks.session?.(env, line);
  await checkAccess(env, open, line, async (api) => {
    line(true, `WhoAmI: user ${str(get(await api.get('WhoAmI'), 'UserId'))}`);
    await checks.server?.(api, line);
  });
  checks.local?.(line);
  return exitCode();
}

export function reconcileCommands<M, S, P extends AnyPlan>(
  tool: Tool<M, S, P>, validatePath: (file: string) => Report,
): Record<'doctor' | 'validate' | 'plan' | 'apply', Command> {
  const { name, help, doctorHelp, validateHelp } = tool.argument;
  return {
    doctor: {
      spec: {
        help: tool.doctorHelp,
        positionals: [{ name, count: 'optional', help: doctorHelp }],
        options: [...ENV_OPTIONS, MIN_CLI],
      },
      run: (args) => doctorCommand(tool, args),
      footer: true,
    },
    validate: {
      spec: {
        help: 'offline validation of the model or one file',
        positionals: [{ name: 'path', count: 'one', help: validateHelp }],
        options: [],
      },
      run: (args) => printValidation(validatePath(args.need('path'))),
      footer: true,
    },
    plan: {
      spec: {
        help: 'read-only diff against the environment',
        positionals: [{ name, count: 'one', help }],
        options: [
          { flag: '--out', type: 'text', help: `plan file (default <repo-root>/${tool.planFolder}/plan.json)` },
          { flag: '--json', help: 'machine-readable output' },
          {
            flag: '--detailed-exitcode',
            help: 'CI: exit 2 when changes are pending, 1 when blocked (default: 0 once computed)',
          },
          ...ENV_OPTIONS,
        ],
      },
      run: (args) => planCommand(tool, args),
      footer: true,
    },
    apply: {
      spec: {
        help: 'execute a saved plan (aborts if stale)',
        positionals: [{ name, count: 'one', help }],
        options: [
          { flag: '--plan-file', type: 'text', required: true, help: 'the plan file written by plan' },
          ...ENV_OPTIONS,
        ],
      },
      run: (args) => applyCommand(tool, args),
      footer: true,
    },
  };
}
