/**
 * What dvac does, command by command, against a fake Dataverse, a fake `az` and a fake `pac`:
 * requests in order, waits, plan file, other files, output and exit code.
 *
 *     npm run build && npm run scenarios [-- --only <text>] [-- --update] [-- --verbose]
 *
 * Each scenario is compared with its record in golden/. The first records are what the Python tools
 * that dvac replaced did. `--update` writes them again: read the diff before committing it.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import { CLI, copyDir, editFile, filesOf, pluginFiles } from '../support.ts';
import type { DomainName } from '../support.ts';
import { layOutProjects } from './projects.ts';
import { DEFAULT_ACCOUNTS, SCENARIOS } from './scenarios.ts';
import type { Scenario } from './scenarios.ts';
import { sampleData } from './rows.ts';
import { FakeDataverse, withStandardTables } from './server.ts';
import type { State } from './server.ts';

const HERE = import.meta.dirname;
const DVAC = path.join(CLI, 'dist', 'dvac.mjs');
const GOLDEN = path.join(HERE, 'golden');
const { values: options } = parseArgs({
  options: { only: { type: 'string', default: '' }, update: { type: 'boolean', default: false }, verbose: { type: 'boolean', default: false } },
});

/** What changes from one run or one machine to the next. */
const comparable = (text: string): string =>
  text.replaceAll('\r\n', '\n')
    .replace(/"created": "[^"]*"/, '"created": ""')
    .replace(/no response \(.*\)/g, 'no response').replace(/<urlopen error .*/g, 'no connection')
    .replace(/^( {2}✓ Node\.js) .*$/gm, '$1');

/** A folder as it can be written: as is, or escaped in JSON. */
function withoutFolder(text: string, folder: string, name: string): string {
  if (path.sep === '/') return text.replaceAll(folder, name);
  const escaped = folder.replaceAll('\\', '\\\\');
  return text.replaceAll(escaped, name).replaceAll(folder, name)
    .replace(new RegExp(`(?:${name}|\\b(?:dataverse|solutions|src)\\\\)[^\\s"',;:)]*`, 'g'), (found) => found.replace(/\\+/g, '/'));
}

const temporary = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dvac-scenarios-')));
const bin = path.join(temporary, 'bin');

/** A folder and a fake Dataverse, for one scenario at a time. */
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
  const dropped = /^(?:DATAVERSE_URL|ENVIRONMENT_STAGE|TENANT_ID|.*_proxy|NODE_.*|SSL_.*|NO_COLOR|DVAC_.*|DV_.*)$/i;
  const env: Record<string, string> = {};
  let search = '';
  for (const [name, value] of Object.entries(process.env)) {
    if (name.toUpperCase() === 'PATH') search = value ?? '';
    else if (value !== undefined && !dropped.test(name)) env[name] = value;
  }
  return {
    ...env, PATH: `${bin}${path.delimiter}${search}`, SSL_CERT_FILE: certificate, FAKE_AZ: JSON.stringify(DEFAULT_ACCOUNTS),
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
  requests: string[];
  /** Files written or removed (null) by the command, or by the scenario before it. */
  files: Record<string, string[] | null>;
}

/** Where two results differ. */
function firstDifference(expected: unknown, actual: unknown, at = ''): string | null {
  if (JSON.stringify(expected) === JSON.stringify(actual)) return null;
  if (expected && actual && typeof expected === 'object' && typeof actual === 'object') {
    for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
      const found = firstDifference((expected as Record<string, unknown>)[key], (actual as Record<string, unknown>)[key], `${at}/${key}`);
      if (found) return found;
    }
  }
  return `${at}\n    expected: ${JSON.stringify(expected)}\n    actual  : ${JSON.stringify(actual)}`;
}

/** What every request sends; a record shows the headers that differ. */
const USUAL_HEADERS: Record<string, string> = {
  accept: 'application/json', 'accept-encoding': 'identity', connection: 'close', 'content-type': 'application/json; charset=utf-8',
  'odata-maxversion': '4.0', 'odata-version': '4.0',
};

function requestLine({ method, url, body, headers }: FakeDataverse['log'][number]): string {
  const kept = Object.entries(headers).filter(([name, value]) => !['host', 'content-length'].includes(name) && USUAL_HEADERS[name] !== value);
  const missing = Object.keys(USUAL_HEADERS).filter((name) => !(name in headers)).map((name) => `no ${name}`);
  return [method, url, ...kept.sort().map(([name, value]) => `${name}=${String(value)}`), ...missing, body].filter(Boolean).join(' | ');
}

/** One line per command, to see what a scenario goes through. */
function summary({ command, code, out, err, waits, requests }: Step): string {
  const said = [...out, ...err].filter((line) => /^(?:STATUS|REASON|ERROR)|FAILED|^Plan:/.test(line)).join(' | ');
  if (process.env.SHOW_OUTPUT) console.log(out.join('\n'));
  return `    ${command} → ${code}, ${requests.length} requests, ${waits.length} waits ${said}`;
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
  metadata: '.dvac/metadata', security: '.dvac/security', plugins: '.dvac/plugins', data: path.join('.dvac/data', 'dev'),
};
/** The data tool always asks for its stage. */
const stageOf = (domain: DomainName): string => (domain === 'data' ? ' --stage dev' : '');

/** Everything that can be observed of a scenario, step by step. */
async function observe(
  { work, server }: Worker, { domain = 'metadata', run: play }: Pick<Scenario, 'domain' | 'run'>, state: State | null,
): Promise<{ steps: Step[]; requests: number }> {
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

  let before: Record<string, string> = {};
  const changedFiles = (files: Record<string, string>): Step['files'] => {
    const names = [...new Set([...Object.keys(before), ...Object.keys(files)])].filter((f) => before[f] !== files[f]).sort();
    before = files;
    return Object.fromEntries(names.map((f) => [f, files[f]?.split('\n') ?? null]));
  };
  const steps: Step[] = [];
  let requests = 0;
  const env: Record<string, string> = { ...baseEnv(server.certificate), WAIT_LOG: waits };
  const run = async (command: string, input = ''): Promise<void> => {
    fs.writeFileSync(waits, '');
    server.log = [];
    const words = command.split(' ').map((word) =>
      word.replace('<model>', model).replace('<plan>', plan).replace('<url>', server.url),
    );
    const args = ['--import', new URL('no-wait.mjs', import.meta.url).href, DVAC, ...words];
    const { code, out, err } = await execute(process.execPath, args, root, env, input);
    const text = (given: string): string => withoutFolder(comparable(given), root, '<root>').replaceAll(server.url, '<url>')
      .replaceAll(new URL(server.url).port, '<port>');
    requests += server.log.length;
    steps.push({
      command,
      code,
      out: text(out).split('\n'),
      err: text(err).split('\n'),
      waits: fs.readFileSync(waits, 'utf8').split('\n').filter(Boolean),
      requests: server.log.map((r) => text(requestLine(r))),
      files: changedFiles(Object.fromEntries(filesOf(root).map((f) => [
        path.relative(root, f).replaceAll(path.sep, '/'), text(fs.readFileSync(f, 'utf8')),
      ]))),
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
    await observe(first, { domain, run: (w) => w.planAndApply() }, state);
    return structuredClone(first.server.state);
  };
  const schema = await applySamples('metadata', null);
  const withRoles = await applySamples('security', withStandardTables(schema));
  const registered = await applySamples('plugins', schema);
  const noRows = { ...schema, data: sampleData() };
  const withRows = await applySamples('data', noRows);
  if (withRows.data?.tables[1]?.rows.length !== 2 || schema.tables.length !== 5 || withRoles.roles.length !== 2 || registered.rows.pluginpackages?.length !== 1) throw new Error('the samples were not applied');
  /** What a scenario starts from: the roles need the tables of the metadata samples. */
  const states: Record<DomainName, Record<'empty' | 'applied', State | null>> = {
    metadata: { empty: null, applied: schema }, security: { empty: withStandardTables(schema), applied: withRoles },
    plugins: { empty: schema, applied: registered }, data: { empty: noRows, applied: withRows },
  };

  const selected = SCENARIOS.filter((s) => s.name.includes(options.only));
  const tasks = selected.map((scenario) => async (worker: Worker): Promise<void> => {
    const { steps, requests } = await observe(worker, scenario, states[scenario.domain ?? 'metadata'][scenario.applied ? 'applied' : 'empty']);
    const file = path.join(GOLDEN, `${scenario.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.json`);
    const actual = `${JSON.stringify(steps, null, 1)}\n`;
    if (options.update) fs.writeFileSync(file, actual);
    else {
      const expected = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n') : 'null';
      report(scenario.name, expected === actual ? null : firstDifference(JSON.parse(expected), steps), ` (${steps.length} commands, ${requests} requests)`);
    }
    if (options.verbose) for (const step of steps) console.log(summary(step));
  });
  while (workers.length < Math.min(os.availableParallelism(), tasks.length)) workers.push(await startWorker(`worker-${workers.length}`));
  await Promise.all(workers.map(async (worker) => {
    for (let task = tasks.shift(); task; task = tasks.shift()) await task(worker);
  }));
} finally {
  for (const { server } of workers) server.stop();
  fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5 });
}
console.log(options.update ? 'Records written.' : failed ? `\n${failed} difference(s).` : '\nNo difference.');
process.exitCode = failed ? 1 : 0;
