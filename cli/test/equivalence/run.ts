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
import { CLI, DOMAINS, copyDir, editFile, pluginFiles } from '../support.ts';
import type { DomainName } from '../support.ts';
import { compareCorpus, firstDifference } from './corpus.ts';
import { PYTHON, asDvac, pythonCommand } from './python.ts';
import { layOutProjects } from './projects.ts';
import { DEFAULT_ACCOUNTS, SCENARIOS } from './scenarios.ts';
import type { Scenario } from './scenarios.ts';
import { sampleData } from './rows.ts';
import { FakeDataverse, withStandardTables } from './server.ts';
import type { State } from './server.ts';

const HERE = import.meta.dirname;
const DVAC = path.join(CLI, 'dist', 'dvac.mjs');
const { values: options } = parseArgs({
  options: { only: { type: 'string', default: '' }, seed: { type: 'string', default: '1' }, count: { type: 'string', default: '100' }, verbose: { type: 'boolean', default: false } },
});

type Version = 'python' | 'dvac';

/** The two differences between plan files: the version of the format and the date. */
const comparablePlan = (text: string): string =>
  text.replace(/"plan_version": \d+/, '"plan_version": 0').replace(/"created": "[^"]*"/, '"created": ""');

/** Why a connection was closed is said by the language; dvac gives the network fix also when it closes midway. */
const comparableNetwork = (text: string): string =>
  text.replace(/no response \(.*\)/g, 'no response').replace(/(?:the connection failed: |<urlopen error ).*(\n *FIX: .*)?/g, 'no connection');

/** doctor checks the runtime of the tool: Python and its packages, or Node.js. */
const comparableDoctor = (text: string): string =>
  text.replace(/^(?:dv_|dvac )(?:metadata|security|plugins?|data) doctor$/m, 'doctor').replace(/^ {2}✓ (?:Python|pyyaml|jsonschema|Node\.js) .*\n/gm, '');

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

function installCommands(): void {
  fs.mkdirSync(bin);
  for (const name of ['az', 'pac']) {
    const script = path.join(HERE, `fake-${name}.mjs`);
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, `${name}.cmd`), `@"${process.execPath}" "${script}" %*\r\n`);
  }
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

const PLAN_FOLDERS: Record<DomainName, string> = {
  metadata: '.dv-metadata', security: '.dv-security', plugins: '.dv-plugin', data: path.join('.dv-data', 'dev'),
};
/** The data tool always asks for its stage. */
const stageOf = (domain: DomainName): string => (domain === 'data' ? ' --stage dev' : '');

/** Everything that can be observed of a scenario, step by step. */
async function observe(
  { work, server }: Worker, version: Version, { domain = 'metadata', run: play }: Pick<Scenario, 'domain' | 'run'>, state: State | null,
): Promise<{ steps: Step[]; requests: number }> {
  // The same path for both versions: it appears in the plan and in the output.
  const root = path.join(work, 'project');
  const model = domain === 'plugins' ? path.join(root, 'src') : path.join(root, 'dataverse', domain);
  const plan = path.join(root, PLAN_FOLDERS[domain], 'plan.json');
  const waits = path.join(work, 'waits.log');
  await removeDir(root);
  if (domain === 'plugins') layOutProjects(model);
  else copyDir(pluginFiles(domain).samples, model);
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
      word.replace('<model>', model).replace('<plan>', plan).replace('<url>', server.url),
    );
    const [file, args] = version === 'python'
      ? [PYTHON, pythonCommand(words, input)]
      : [process.execPath, ['--import', new URL('no-wait/preload.mjs', import.meta.url).href, DVAC, ...words]];
    const { code, out, err } = await execute(file, args, root, env, input);
    const newlines = (text: string): string => text.replaceAll('\r\n', '\n');
    requests += server.log.length;
    steps.push({
      command,
      code,
      out: comparableNetwork(comparablePlan(comparableDoctor(asDvac(newlines(out))))).split('\n'),
      err: asDvac(newlines(err)).split('\n'),
      waits: fs.readFileSync(waits, 'utf8').split('\n'),
      requests: server.log.map(({ headers, ...r }) => ({ ...r, headers: Object.fromEntries(Object.entries(headers).sort()) })),
      files: Object.fromEntries(
        fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).sort()
          .filter((f) => fs.statSync(path.join(root, f)).isFile())
          .map((f) => [f, asDvac(comparablePlan(fs.readFileSync(path.join(root, f), 'utf8'))).split('\n')]),
      ),
    });
  };
  await play({
    root, model, server, env, run,
    planAndApply: async () => {
      await run(`${domain} plan <model>${stageOf(domain)}`);
      await run(`${domain} apply <model> --plan-file <plan>${stageOf(domain)}`);
    },
    edit: (file, before, after) => { editFile(model, file, before, after); },
    write: (file, text) => { fs.writeFileSync(path.join(model, file), text); },
    fail: (...faults) => (server.faults = structuredClone(faults)),
    az: (setup) => (env.FAKE_AZ = JSON.stringify(setup)),
    pac: (fail) => (env.FAKE_PAC = JSON.stringify({ fail })),
  });
  return { steps, requests };
}

/** A plan of the other version is refused, both ways. */
async function crossVersions(worker: Worker, domain: DomainName, state: State | null): Promise<string | null> {
  const folder = path.join(worker.work, 'project', PLAN_FOLDERS[domain]);
  const saved = path.join(worker.work, 'plan.json');
  for (const [first, second] of [['python', 'dvac'], ['dvac', 'python']] as const) {
    await observe(worker, first, { domain, run: async (w) => {
      await w.run(`${domain} plan <model>${stageOf(domain)}`);
      fs.copyFileSync(path.join(folder, 'plan.json'), saved);
    } }, state);
    const { steps } = await observe(worker, second, { domain, run: async (w) => {
      fs.mkdirSync(folder, { recursive: true });
      fs.copyFileSync(saved, path.join(folder, 'plan.json'));
      await w.run(`${domain} apply <model> --plan-file <plan>${stageOf(domain)}`);
    } }, state);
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

installCommands();
const workers: Worker[] = [];
try {
  const first = await startWorker('worker-0');
  workers.push(first);
  const applySamples = async (domain: DomainName, state: State | null): Promise<State> => {
    await observe(first, 'python', { domain, run: (w) => w.planAndApply() }, state);
    return structuredClone(first.server.state);
  };
  const schema = await applySamples('metadata', null);
  const withRoles = await applySamples('security', withStandardTables(schema));
  const registered = await applySamples('plugins', schema);
  const noRows = { ...schema, data: sampleData() };
  const withRows = await applySamples('data', noRows);
  if (withRows.data?.tables[1]?.rows.length !== 2 || schema.tables.length !== 2 || withRoles.roles.length !== 2 || registered.rows.pluginpackages?.length !== 1) throw new Error('the samples were not applied by the Python tool');
  /** What a scenario starts from: the roles need the tables of the metadata samples. */
  const states: Record<DomainName, Record<'empty' | 'applied', State | null>> = {
    metadata: { empty: null, applied: schema }, security: { empty: withStandardTables(schema), applied: withRoles },
    plugins: { empty: schema, applied: registered }, data: { empty: noRows, applied: withRows },
  };

  const tasks: ((worker: Worker) => Promise<void>)[] = SCENARIOS.filter((s) => s.name.includes(options.only)).map((scenario) =>
    async (worker) => {
      const state = states[scenario.domain ?? 'metadata'][scenario.applied ? 'applied' : 'empty'];
      const python = await observe(worker, 'python', scenario, state);
      const dvac = await observe(worker, 'dvac', scenario, state);
      report(scenario.name, firstDifference(python.steps, dvac.steps), ` (${dvac.steps.length} commands, ${dvac.requests} requests)`);
      if (options.verbose) for (const step of dvac.steps) console.log(summary(step));
    });
  if (!options.only) {
    for (const domain of DOMAINS) {
      tasks.push(async (worker) => {
        report(`${domain}: a plan of the other version is refused`, await crossVersions(worker, domain, states[domain].empty));
      });
    }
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
