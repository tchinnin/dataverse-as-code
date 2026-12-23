/** `dvac plugins`: doctor, validate, plan, apply, export, doc, import, compare. */
import * as path from 'node:path';
import { checkSolution } from '../core/api.ts';
import type { Domain } from '../core/command.ts';
import { ENV_OPTIONS } from '../core/command.ts';
import { writeOrCheck } from '../core/doc.ts';
import { findRepoRoot } from '../core/env.ts';
import { ExitError, GuardError, NetworkError, OperationError } from '../core/errors.ts';
import { resolvePath } from '../core/files.ts';
import { loadYamlFile } from '../core/model.ts';
import { grey, print, printError, red } from '../core/output.ts';
import { get, has, item, lower, str, truthy } from '../core/python.ts';
import type { Value } from '../core/python.ts';
import { connect, reconcileCommands } from '../core/reconcile.ts';
import type { DoctorChecks, Tool } from '../core/reconcile.ts';
import { solutionCommands, splitNames } from '../core/solution.ts';
import type { SolutionTool } from '../core/solution.ts';
import { Applier } from './apply.ts';
import { isUnreadable, locateArtifact } from './artifact.ts';
import { diff, doubleConfirmation } from './diff.ts';
import { renderDoc } from './doc.ts';
import { exportCommand } from './export.ts';
import { EXT, desiredApis, desiredSteps, findFiles, relativeTo, unitKind } from './model.ts';
import { checkPac, pacPath, pacProfile } from './pac.ts';
import { renderPlan } from './plan.ts';
import type { PluginPlan } from './plan.ts';
import { readServer } from './server.ts';
import type { ServerState, Unit } from './server.ts';
import { compare } from './solution/compare.ts';
import { build, validateResult } from './solution/import.ts';
import { validatePath } from './validate.ts';

type UnbuiltUnit = Omit<Unit, 'artifact'> & { artifact: Unit['artifact'] | null };

export function loadUnit(file: string): UnbuiltUnit {
  const data = loadYamlFile(file);
  const kind = unitKind(data);
  const [spec, publisher] = [item(data, kind), item(data, 'publisher')];
  const id = get(spec, 'id');
  return {
    file, kind, name: str(item(spec, 'name')), id: truthy(id) ? str(id) : null, solution: str(item(publisher, 'solution')),
    prefix: lower(item(publisher, 'prefix')), artifact: locateArtifact(file, data), steps: desiredSteps(data),
    custom_apis: desiredApis(data),
  };
}

/** The valid and built units of a path; the errors are printed and the command stops otherwise. */
function loadUnits(given: string): Unit[] {
  const { errors } = validatePath(given);
  if (errors.length) {
    for (const e of errors) printError(red('  ✗ ') + e);
    throw new ExitError(`ERROR: the model is invalid (${errors.length} error(s)) — run validate and fix it first`);
  }
  const units = findFiles(given).map(loadUnit);
  const missing = units.filter((u) => !u.artifact).map((u) => u.name);
  if (missing.length) throw new ExitError(`ERROR: no build output for ${missing.join(', ')} — build the project first`);
  return units as Unit[];
}

/** `v or {}` of a model file that may be empty. */
const loadOrEmpty = (file: string): Value => {
  const data = loadYamlFile(file);
  return truthy(data) ? data : new Map();
};

function doctorChecks(given: string | undefined): DoctorChecks {
  const files = given ? findFiles(given) : [];
  return {
    folder: files[0] === undefined ? null : path.dirname(files[0]),
    tools: (line) => { line(pacPath() !== null, 'PAC CLI (pac) on PATH', 'install the Power Platform CLI'); },
    session: (env, line) => {
      if (!pacPath()) return;
      try {
        const { found, lines } = pacProfile();
        line(found, 'pac auth profile', 'authenticate the PAC CLI (official skill: dataverse:dv-connect)');
        if (!found) return;
        for (const text of lines) print(grey(`      ${text}`));
        checkPac(env.url);
        line(true, `pac access to ${env.url}`);
      } catch (error) {
        if (!(error instanceof GuardError || error instanceof OperationError)) throw error;
        line(false, 'pac access to the environment', error.message);
      }
    },
    server: async (api, line) => {
      for (const file of files) {
        const publisher = get(loadOrEmpty(file), 'publisher');
        const solution = truthy(publisher) ? get(publisher, 'solution') : null;
        if (!truthy(solution)) continue;
        await checkSolution(api, str(solution));
        line(true, `${path.basename(file)}: solution '${str(solution)}' exists and is unmanaged`);
      }
    },
    local: (line) => {
      for (const file of files) {
        const data = loadOrEmpty(file);
        if (!has(data, 'package') && !has(data, 'assembly')) continue;
        let found: string | null = null;
        let fix = 'build the project';
        try {
          found = locateArtifact(file, data)?.path ?? null;
        } catch (error) {
          if (!isUnreadable(error)) throw error;
          fix = error.message;
        }
        line(found !== null, `${path.basename(file)}: build output ${found ?? 'missing'}`, fix);
      }
    },
  };
}

export const tool: Tool<Unit[], ServerState, PluginPlan> = {
  domain: 'plugins',
  planFolder: '.dvac/plugins',
  debugVariable: 'DVAC_DEBUG',
  planVersion: 3,
  argument: {
    name: 'path', help: `a *${EXT} file, or a folder searched recursively`,
    doctorHelp: 'model file or folder (enables solution and build checks)', validateHelp: `a *${EXT} file, or a folder searched recursively`,
  },
  doctorHelp: 'check tooling, az and pac sessions, environment, solutions, build output',
  open: (given) => {
    const model = loadUnits(given);
    return { model, folder: path.dirname(model[0]?.file ?? given), path: resolvePath(given) };
  },
  read: readServer,
  plan: (header, { model, folder }, state) => {
    const root = findRepoRoot(folder);
    const result = diff(model, state);
    return {
      ...header,
      units: model.map(({ file, kind, name, solution, artifact }) => ({
        file: relativeTo(file, root), kind, name, solution,
        artifact: { path: relativeTo(artifact.path, root), sha256: artifact.sha256, version: artifact.version },
      })),
      ...result,
      double_confirm: doubleConfirmation(result.actions),
    };
  },
  target: 'units',
  sources: 'the model, the build output or the environment',
  confirmations: (plan) => plan.double_confirm,
  render: renderPlan,
  destination: (plan) => plan.env_url,
  executor: (api, model, state) => {
    const applier = new Applier(api, model, state);
    return {
      run: async (batch) => { for (const action of batch) await applier.run(action); },
      notes: () => applier.notes,
    };
  },
  ready: (plan) => {
    if (plan.actions.some(({ op }) => op === 'push')) checkPac(plan.env_url);
  },
  stops: (error) => error instanceof NetworkError || 'syscall' in error,
  label: ({ op, kind, name }) => `${op.padEnd(6)} ${kind.padEnd(10)} ${name}`,
  strongRead: 'read with Consistency: Strong',
  doctor: doctorChecks,
};

const solutionTool: SolutionTool = {
  domain: tool.domain,
  options: [{ flag: '--model', type: 'text', help: `folder searched for *${EXT} files (default: the repo root)` }],
  importOptions: [{
    flag: '--projects-dir', type: 'text',
    help: 'for a new file whose project has no .csproj yet: create it in <dir>/<Project>/ (relative to --model). ' +
      'Default: next to <Project>.csproj',
  }],
  runAgain: false,
  help: {
    import: `align the *${EXT} files with one or more unpacked solutions`,
    compare: `compare the *${EXT} files with unpacked solutions (writes nothing)`,
  },
  words: {
    model: 'plug-in files', matches: 'match', it: 'files', result: 'aligned files', unread: 'not imported',
    notCompared: 'In the solution, not comparable', limits: 'package or assembly id, build output path, enabled',
    components: 'registrations',
    outside: "create the plug-in files outside every unpacked solution (next to the project's .csproj, or with --projects-dir)",
  },
  open: (args) => {
    const solutions = args.list('solutions');
    const given = args.text('model');
    const root = given ? resolvePath(given) : findRepoRoot(process.cwd());
    const projectsDir = args.text('projects-dir');
    return {
      solutions,
      base: root,
      options: ['--model', root, ...(projectsDir ? ['--projects-dir', projectsDir] : [])],
      targets: (changes) => [
        ...(projectsDir ? [path.isAbsolute(projectsDir) ? projectsDir : path.join(root, projectsDir)] : []),
        ...changes.filter((c) => c.before !== c.after).map((c) => c.file),
      ],
      errors: () => validatePath(root).errors,
      build: () => build(solutions, root, projectsDir),
      validateResult,
      compare: () => compare(solutions, root),
    };
  },
};

export const plugins: Domain = {
  help: `plug-in packages, steps, images and Custom APIs (*${EXT})`,
  commands: {
    ...reconcileCommands(tool, validatePath),
    export: {
      spec: {
        help: 'print the YAML of an existing package or assembly (adoption)',
        positionals: [],
        options: [
          { flag: '--solution', type: 'text', required: true, help: 'unmanaged solution the registrations belong to' },
          { flag: '--package', type: 'text', help: 'plug-in package unique name' },
          { flag: '--assembly', type: 'text', help: 'plug-in assembly name' },
          { flag: '--out', type: 'text', help: 'write to this file instead of stdout' },
          ...ENV_OPTIONS,
        ],
        oneOf: ['--package', '--assembly'],
      },
      run: (args) => exportCommand(args, connect(tool)),
      footer: true,
    },
    doc: {
      spec: {
        help: 'execution pipeline and Custom APIs of the plug-in model',
        positionals: [{ name: 'path', count: 'one', help: `a *${EXT} file, or a folder searched recursively` }],
        options: [
          { flag: '--out', type: 'text', help: 'write to this file instead of stdout' },
          { flag: '--check', help: 'compare with --out instead of writing (CI)' },
          { flag: '--tables', type: 'text', help: 'comma-separated table logical names to include (default: all)' },
        ],
      },
      run: (args) =>
        writeOrCheck(renderDoc(args.need('path'), splitNames(args.text('tables'))), args.text('out'), args.flag('check')),
      footer: false,
    },
    ...solutionCommands(solutionTool),
  },
};
