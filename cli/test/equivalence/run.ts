/**
 * Proof that dvac behaves as the Python tool it replaces.
 *
 *     npm run build && npm run equivalence [-- --only <text>] [-- --seed <n> --count <n>] [-- --verbose]
 *
 * 1. Random inputs through both (corpus.ts).
 * 2. Scenarios against a fake Dataverse and a fake `az`: same requests in the same order, same
 *    waits, same plan file, same files, same output, same exit code.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import { CLI, SAMPLES, copyDir, editFile } from '../support.ts';
import { compareCorpus } from './corpus.ts';
import { PYTHON, asDvac, pythonCommand } from './python.ts';
import { DEFAULT_ACCOUNTS, SCENARIOS } from './scenarios.ts';
import type { Scenario } from './scenarios.ts';
import { FakeDataverse } from './server.ts';

const HERE = import.meta.dirname;
const DVAC = path.join(CLI, 'dist', 'dvac.mjs');
const { values: options } = parseArgs({
  options: { only: { type: 'string', default: '' }, seed: { type: 'string', default: '1' }, count: { type: 'string', default: '100' }, verbose: { type: 'boolean', default: false } },
});

type Version = 'python' | 'dvac';

/** The two differences between plan files: the version of the format and the date. */
const comparablePlan = (text: string): string =>
  text.replace(/"plan_version": \d+/, '"plan_version": 0').replace(/"created": "[^"]*"/, '"created": ""');

/** doctor checks the runtime of the tool: Python and its packages, or Node.js. */
const comparableDoctor = (text: string): string =>
  text.replace(/^(?:dv_metadata|dvac metadata) doctor$/m, 'doctor').replace(/^ {2}✓ (?:Python|pyyaml|jsonschema|Node\.js) .*\n/gm, '');

const temporary = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dvac-equivalence-')));
const bin = path.join(temporary, 'bin');

/** A folder and a fake Dataverse: both versions of a scenario use the same one, one after the other. */
interface Worker {
  work: string;
  server: FakeDataverse;
}

async function startWorker(name: string): Promise<Worker> {
  const work = path.join(temporary, name);
  fs.mkdirSync(work);
  const server = new FakeDataverse(work);
  await server.start();
  return { work, server };
}

function installAz(): void {
  const script = path.join(HERE, 'fake-az.mjs');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'az'), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'az.cmd'), `@"${process.execPath}" "${script}" %*\r\n`);
}

/** The environment of a command: nothing of this machine that changes the behaviour. */
function baseEnv(certificate: string): Record<string, string> {
  const dropped = /^(?:DATAVERSE_URL|ENVIRONMENT_STAGE|TENANT_ID|.*_proxy|NODE_.*|PYTHON.*|SSL_.*|NO_COLOR|DVAC_.*|DV_.*)$/i;
  const env: Record<string, string> = {};
  let search = '';
  for (const [name, value] of Object.entries(process.env)) {
    if (name.toUpperCase() === 'PATH') search = value ?? '';
    else if (value !== undefined && !dropped.test(name)) env[name] = value;
  }
  return {
    ...env, PATH: `${bin}${path.delimiter}${search}`, SSL_CERT_FILE: certificate, FAKE_AZ: JSON.stringify(DEFAULT_ACCOUNTS),
    PYTHONPATH: path.join(HERE, 'no-wait'), PYTHONDONTWRITEBYTECODE: '1',
  };
}

interface Output {
  code: number | null;
  out: string;
  err: string;
}

/** Without blocking: the fake Dataverse answers from this process. */
function execute(file: string, args: string[], cwd: string, env: Record<string, string>, input: string): Promise<Output> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, env });
    const output: Output = { code: null, out: '', err: '' };
    child.stdout.setEncoding('utf8').on('data', (text: string) => (output.out += text));
    child.stderr.setEncoding('utf8').on('data', (text: string) => (output.err += text));
    child.on('error', reject);
    child.on('close', (code) => { resolve({ ...output, code }); });
    child.stdin.end(input);
  });
}

interface Step {
  command: string;
  code: number | null;
  out: string[];
  err: string[];
  waits: string[];
  requests: object[];
  files: Record<string, string[]>;
}

/** One line per command, to see what a scenario goes through. */
function summary({ command, code, out, err, waits, requests }: Step): string {
  const said = [...out, ...err].filter((line) => /^(?:STATUS|REASON|ERROR)|FAILED|^Plan:/.test(line)).join(' | ');
  if (process.env.SHOW_OUTPUT) console.log(out.join('\n'));
  return `    ${command} → ${code}, ${requests.length} requests, ${waits.length - 1} waits ${said}`;
}

/** Windows keeps a folder busy for a moment after the end of the processes that ran in it, and
 * rmSync blocks this process, which may be what they wait for. */
async function removeDir(folder: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.rmSync(folder, { recursive: true, force: true });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EBUSY' || attempt === 100) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

/** Everything that can be observed of a scenario, step by step. */
async function observe(
  { work, server }: Worker, version: Version, scenario: Pick<Scenario, 'run'>, state: FakeDataverse['state'] | null,
): Promise<{ steps: Step[]; requests: number }> {
  // The same path for both versions: it appears in the plan and in the output.
  const root = path.join(work, 'project');
  const model = path.join(root, 'dataverse', 'metadata');
  const waits = path.join(work, 'waits.log');
  await removeDir(root);
  copyDir(SAMPLES, model);
  fs.mkdirSync(path.join(root, '.git'));
  server.reset(state);
  fs.writeFileSync(path.join(root, '.env.dev'), `ENVIRONMENT_STAGE=dev\nDATAVERSE_URL=${server.url}\n`);

  const steps: Step[] = [];
  let requests = 0;
  const env: Record<string, string> = { ...baseEnv(server.certificate), WAIT_LOG: waits };
  const run = async (command: string, input = ''): Promise<void> => {
    fs.writeFileSync(waits, '');
    server.log = [];
    const words = command.split(' ').map((word) =>
      word.replace('<model>', model).replace('<plan>', path.join(root, '.dv-metadata', 'plan.json')).replace('<url>', server.url),
    );
    const [file, args] = version === 'python'
      ? [PYTHON, pythonCommand(words)]
      : [process.execPath, ['--import', new URL('no-wait/preload.mjs', import.meta.url).href, DVAC, ...words]];
    const { code, out, err } = await execute(file, args, root, env, input);
    const newlines = (text: string): string => text.replaceAll('\r\n', '\n');
    requests += server.log.length;
    steps.push({
      command,
      code,
      out: comparablePlan(comparableDoctor(asDvac(newlines(out)))).split('\n'),
      err: asDvac(newlines(err)).split('\n'),
      waits: fs.readFileSync(waits, 'utf8').split('\n'),
      requests: server.log.map(({ headers, ...r }) => ({ ...r, headers: Object.fromEntries(Object.entries(headers).sort()) })),
      files: Object.fromEntries(
        fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).sort()
          .filter((f) => fs.statSync(path.join(root, f)).isFile())
          .map((f) => [f, comparablePlan(fs.readFileSync(path.join(root, f), 'utf8')).split('\n')]),
      ),
    });
  };
  await scenario.run({
    root, server, env, run,
    planAndApply: async () => {
      await run('metadata plan <model>');
      await run('metadata apply <model> --plan-file <plan>');
    },
    edit: (file, before, after) => { editFile(model, file, before, after); },
    write: (file, text) => { fs.writeFileSync(path.join(model, file), text); },
    fail: (...faults) => (server.faults = structuredClone(faults)),
    az: (setup) => (env.FAKE_AZ = JSON.stringify(setup)),
  });
  return { steps, requests };
}

function firstDifference(a: unknown, b: unknown, at = ''): string | null {
  if (JSON.stringify(a) === JSON.stringify(b)) return null;
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const found = firstDifference((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], `${at}/${key}`);
      if (found) return found;
    }
  }
  return `${at}\n    python: ${JSON.stringify(a)}\n    dvac  : ${JSON.stringify(b)}`;
}

/** A plan of the other version is refused, both ways. */
async function crossVersions(worker: Worker): Promise<string | null> {
  const plan = 'metadata plan <model>';
  const apply = 'metadata apply <model> --plan-file <plan>';
  const root = path.join(worker.work, 'project');
  const saved = path.join(worker.work, 'plan.json');
  for (const [first, second] of [['python', 'dvac'], ['dvac', 'python']] as const) {
    await observe(worker, first, { run: async (w) => {
      await w.run(plan);
      fs.copyFileSync(path.join(root, '.dv-metadata', 'plan.json'), saved);
    } }, null);
    const { steps } = await observe(worker, second, { run: async (w) => {
      fs.mkdirSync(path.join(root, '.dv-metadata'));
      fs.copyFileSync(saved, path.join(root, '.dv-metadata', 'plan.json'));
      await w.run(apply);
    } }, null);
    const [step] = steps;
    if (!step || step.code !== 1 || !step.out.includes('STATUS: stale-plan') || step.requests.length) {
      return `${second} doesn't refuse a plan of ${first}: ${JSON.stringify(step?.out)}`;
    }
  }
  return null;
}

let failed = 0;
const report = (name: string, difference: string | null, detail = ''): void => {
  if (difference) failed++;
  console.log(`${difference ? 'DIFFERENT' : 'same     '}  ${name}${detail}${difference ? `\n  ${difference}` : ''}`);
};

installAz();
const workers: Worker[] = [];
try {
  const first = await startWorker('worker-0');
  workers.push(first);
  await observe(first, 'python', { run: (w) => w.planAndApply() }, null);
  const applied = structuredClone(first.server.state);
  if (applied.tables.length !== 2) throw new Error('the samples were not applied by the Python tool');

  const tasks: ((worker: Worker) => Promise<void>)[] = SCENARIOS.filter((s) => s.name.includes(options.only)).map((scenario) =>
    async (worker) => {
      const state = scenario.applied ? applied : null;
      const python = await observe(worker, 'python', scenario, state);
      const dvac = await observe(worker, 'dvac', scenario, state);
      report(scenario.name, firstDifference(python.steps, dvac.steps), ` (${dvac.steps.length} commands, ${dvac.requests} requests)`);
      if (options.verbose) for (const step of dvac.steps) console.log(summary(step));
    });
  if (!options.only) {
    tasks.push(async (worker) => { report('a plan of the other version is refused', await crossVersions(worker)); });
    tasks.unshift(async () => {
      const corpus = await compareCorpus(Number(options.seed), Number(options.count));
      for (const [kind, count] of Object.entries(corpus)) report(`${count} random inputs: ${kind}`, null);
    });
  }
  while (workers.length < Math.min(os.availableParallelism(), tasks.length)) workers.push(await startWorker(`worker-${workers.length}`));
  await Promise.all(workers.map(async (worker) => {
    for (let task = tasks.shift(); task; task = tasks.shift()) await task(worker);
  }));
} finally {
  for (const { server } of workers) server.stop();
  fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5 });
}
console.log(failed ? `\n${failed} difference(s).` : '\nNo difference.');
process.exitCode = failed ? 1 : 0;
