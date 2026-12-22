/** `dvac metadata`: doctor, validate, plan, apply, erd, import, compare. */
import * as path from 'node:path';
import { Api, checkSolution } from '../core/api.ts';
import type { Args } from '../core/args.ts';
import { azJson, azPath } from '../core/az.ts';
import { DEV_ENV_OPTIONS, envFlags, repeatedEnvFlags } from '../core/command.ts';
import type { Domain } from '../core/command.ts';
import { writeOrCheck } from '../core/doc.ts';
import { devEnvironment, findRepoRoot } from '../core/env.ts';
import type { Environment } from '../core/env.ts';
import { ApiError, GuardError, OperationError } from '../core/errors.ts';
import { plainPath, readText, resolvePath, writeNativeText } from '../core/files.ts';
import { dumps, loads } from '../core/json.ts';
import { bold, commandLine, green, grey, print, printStatus, red, yellow } from '../core/output.ts';
import { PyError, equal, get, lower, str } from '../core/python.ts';
import type { Dict } from '../core/python.ts';
import { Applier } from './apply.ts';
import { renderErd } from './erd.ts';
import { META_FILE, PLAN_DIR, findModelDir, loadModel, loadYamlFile, solutionName, usedLanguages } from './model.ts';
import {
  PLAN_VERSION, canonical, computePlan, planExitCode, planStatus, renderPlan, targetOf, validatedModel,
} from './plan.ts';
import type { Connect } from './plan.ts';
import { provisionedLanguages } from './server.ts';
import { compareSolutions } from './solution/compare.ts';
import { importSolutions, splitNames } from './solution/import.ts';
import { validatePath } from './validate.ts';

const connect: Connect = (env) => new Api(env, { agent: 'dvac-metadata', debugVariable: 'DV_METADATA_DEBUG' });

export function validateCommand(file: string): number {
  const { errors, warnings } = validatePath(file);
  for (const w of warnings) print(yellow('  ⚠ ') + w);
  for (const e of errors) print(red('  ✗ ') + e);
  if (errors.length) {
    print(red(`\nInvalid — ${errors.length} error(s), ${warnings.length} warning(s).`));
    return 1;
  }
  print(green(`Valid — ${warnings.length} warning(s).`));
  return 0;
}

export async function planCommand(args: Args, api: Connect = connect): Promise<number> {
  const flags = envFlags(args);
  const { modelDir, plan } = await computePlan({ model: args.need('model'), flags, api });
  const out = args.text('out')
    ? plainPath(args.need('out'))
    : path.join(findRepoRoot(modelDir), PLAN_DIR, 'plan.json');
  writeNativeText(out, dumps(plan, { indent: 2, defaultStr: true }));
  if (args.flag('json')) {
    print(dumps({ ...plan, plan_file: out }, { indent: 2, defaultStr: true }));
  } else {
    renderPlan(plan);
    const status = planStatus(plan);
    const planFile = resolvePath(out);
    printStatus(status, {
      planFile,
      confirmations: plan.double_confirmation,
      fix: status === 'blocked' ? 'change the model so nothing is blocked, then re-run plan' : undefined,
      next:
        status === 'changes-pending'
          ? commandLine('metadata', 'apply', modelDir, '--plan-file', planFile, ...repeatedEnvFlags(flags))
          : undefined,
    });
  }
  return planExitCode(plan, args.flag('detailed-exitcode'));
}

const REPLAN = 're-run plan, show the new plan to the user and get a new confirmation';

export async function applyCommand(args: Args, open: Connect = connect): Promise<number> {
  const saved = loads(readText(args.need('plan-file')));
  if (!equal(get(saved, 'plan_version'), PLAN_VERSION)) {
    printStatus('stale-plan', { reason: 'the plan file was written by another version of the tool', fix: REPLAN });
    return 1;
  }
  const input = { model: args.need('model'), flags: envFlags(args) };
  const { model, api, plan } = await computePlan({ ...input, api: open });
  if (canonical(plan) !== canonical(saved as Dict)) {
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
  const applier = new Applier(api, model);
  let done = 0;
  let failure: Error | null = null;
  print(bold(`Applying ${actions.length} change(s) to ${plan.env_url} (${plan.solution})`));
  for (const a of actions) {
    const line = `${a.op.padEnd(6)} ${a.kind.padEnd(7)} ${targetOf(a)}`;
    try {
      await applier.run(a);
      done++;
      print(`  ${green('✓')} ${line}`);
    } catch (error) {
      const known =
        error instanceof ApiError || error instanceof OperationError ||
        (error instanceof PyError && error.kind === 'KeyError');
      if (!known) throw error;
      failure = error;
      print(`  ${red('✗')} ${line}\n      ${error.message}`);
      break;
    }
  }
  try {
    await applier.publish();
    print(`  ${green('✓')} publish`);
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    print(`  ${red('✗')} publish: ${error.message}`);
    failure ??= error;
  }

  print(`\n${done}/${actions.length} change(s) applied.`);
  if (failure) {
    printStatus('error', {
      reason: `stopped at the first failure: ${failure.message}`,
      fix: "see 'Common Dataverse errors' in references/plan-apply.md, fix the cause, then re-run plan",
    });
    return 1;
  }
  const { plan: after } = await computePlan({ ...input, api: () => api, strong: true });
  if (after.actions.length || after.blocked.length) {
    // Read with Consistency: Strong, so this is a real gap, not cache lag.
    print(
      red(
        'Post-apply check FAILED — the environment still differs from the model after apply (read with ' +
          'Consistency: Strong, so this is not a cache delay). Remaining differences:',
      ),
    );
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

export async function doctorCommand(args: Args, open: Connect = connect): Promise<number> {
  const failures: string[] = [];
  const line = (passed: boolean, label: string, fix = ''): void => {
    print(`  ${passed ? green('✓') : red('✗')} ${label}`);
    if (passed) return;
    failures.push(label);
    if (fix) print(grey(`      → ${fix}`));
  };
  print(bold('dvac metadata doctor'));
  const [major = 0] = process.versions.node.split('.').map(Number);
  line(major >= 22, `Node.js ≥ 22 (${process.versions.node})`, 'install Node.js 22+');
  line(azPath() !== null, 'Azure CLI (az) on PATH', 'install the Azure CLI');
  const given = args.text('model');
  const modelDir = given ? findModelDir(given) : null;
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
    if (modelDir !== null) {
      const solution = solutionName(loadYamlFile(path.join(modelDir, META_FILE)));
      await checkSolution(api, solution);
      line(true, `solution '${solution}' exists and is unmanaged`);
      const needed = [...usedLanguages(loadModel(modelDir))].sort((a, b) => a - b);
      const provisioned = await provisionedLanguages(api);
      const absent = needed.filter((l) => !provisioned.has(l));
      line(
        !absent.length, `languages provisioned: ${needed.join(', ')}`,
        `ask an admin to enable ${absent.join(', ')} in the environment`,
      );
    }
  } catch (error) {
    if (!(error instanceof GuardError || error instanceof ApiError)) throw error;
    line(false, 'Dataverse access', error.message);
  }
  return failures.length ? 1 : 0;
}

const MODEL_DIR = 'model dir (holds _meta.dv.metadata.yaml) or a path below it';

function solutionOptions(args: Args) {
  return {
    solutions: args.list('solutions'), model: args.text('model') ?? '', tables: args.text('tables'),
    detailedExitCode: args.flag('detailed-exitcode'),
  };
}

const solutionSpec = (pending: string) => ({
  positionals: [
    { name: 'solutions', count: 'many', help: 'unpacked solution folder(s) (holding Other/Solution.xml)' },
  ] as const,
  options: [
    { flag: '--model', type: 'text', default: 'dataverse/metadata', help: 'model dir (default: dataverse/metadata)' },
    { flag: '--tables', type: 'text', help: 'comma-separated table schema names (default: all, and the Choices)' },
    { flag: '--detailed-exitcode', help: `CI: exit 2 when ${pending} (default: 0)` },
  ] as const,
});

export const metadata: Domain = {
  help: 'tables, columns, Choices, lookups and keys (*.dv.metadata.yaml)',
  commands: {
    doctor: {
      spec: {
        help: 'check tooling, az session, dev guard and solution',
        positionals: [{ name: 'model', count: 'optional', help: 'model dir (enables the solution check)' }],
        options: DEV_ENV_OPTIONS,
      },
      run: (args) => doctorCommand(args),
      footer: true,
    },
    validate: {
      spec: {
        help: 'offline validation of the model or one file',
        positionals: [{ name: 'path', count: 'one', help: 'model dir or a *.dv.metadata.yaml file' }],
        options: [],
      },
      run: (args) => validateCommand(args.need('path')),
      footer: true,
    },
    plan: {
      spec: {
        help: 'read-only diff against the dev environment',
        positionals: [{ name: 'model', count: 'one', help: MODEL_DIR }],
        options: [
          { flag: '--out', type: 'text', help: `plan file (default <repo-root>/${PLAN_DIR}/plan.json)` },
          { flag: '--json', help: 'machine-readable output' },
          {
            flag: '--detailed-exitcode',
            help: 'CI: exit 2 when changes are pending, 1 when blocked (default: 0 once computed)',
          },
          ...DEV_ENV_OPTIONS,
        ],
      },
      run: (args) => planCommand(args),
      footer: true,
    },
    apply: {
      spec: {
        help: 'execute a saved plan (aborts if stale)',
        positionals: [{ name: 'model', count: 'one', help: MODEL_DIR }],
        options: [
          { flag: '--plan-file', type: 'text', required: true, help: 'the plan file written by plan' },
          ...DEV_ENV_OPTIONS,
        ],
      },
      run: (args) => applyCommand(args),
      footer: true,
    },
    erd: {
      spec: {
        help: 'Mermaid entity relationship diagram of the model',
        positionals: [{ name: 'model', count: 'one', help: MODEL_DIR }],
        options: [
          { flag: '--out', type: 'text', help: 'write to this file instead of stdout' },
          { flag: '--check', help: 'compare with --out instead of writing (CI)' },
          {
            flag: '--format', type: 'text', choices: ['markdown', 'mermaid'], default: 'markdown',
            help: 'markdown (default): a document with a mermaid block; mermaid: the bare diagram',
          },
          { flag: '--tables', type: 'text', help: 'comma-separated table schema names to include (default: all)' },
          { flag: '--no-columns', help: 'tables and relationships only' },
          { flag: '--lang', type: 'int', help: "LCID of the labels (default: the model's base language)" },
        ],
      },
      run: (args) => {
        const hint = 'run dvac metadata validate and fix it first';
        const { model } = validatedModel(args.need('model'), hint, (text) => text);
        const content = renderErd(model, {
          format: args.text('format') === 'mermaid' ? 'mermaid' : 'markdown',
          tables: splitNames(args.text('tables')),
          columns: !args.flag('no-columns'),
          lcid: args.int('lang'),
        });
        return writeOrCheck(content, args.text('out'), args.flag('check'));
      },
      footer: false,
    },
    import: {
      spec: {
        ...solutionSpec('files would change'),
        help: 'align the model with one or more unpacked solutions',
        options: [
          ...solutionSpec('files would change').options,
          { flag: '--write', help: 'write the new and changed files' },
          { flag: '--no-diff', help: 'list the files without their diff' },
        ],
      },
      run: (args) => importSolutions({ ...solutionOptions(args), write: args.flag('write'), diff: !args.flag('no-diff') }),
      footer: false,
    },
    compare: {
      spec: {
        ...solutionSpec('the model and the solution differ'),
        help: 'compare the model with one or more unpacked solutions (writes nothing)',
      },
      run: (args) => compareSolutions(solutionOptions(args)),
      footer: false,
    },
  },
};

