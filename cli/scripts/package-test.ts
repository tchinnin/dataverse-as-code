/** Installs the package that would be published in an empty repo, with the command the skills give,
 * and runs it from there: on its own, through the hook of a plugin, and as a single file. */
import { exec, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';

const CLI = path.resolve(import.meta.dirname, '..');
const PLUGINS = path.join(CLI, '..', 'plugins');
const DOMAINS = ['metadata', 'security', 'plugins', 'data'];
const skillOf = (domain: string): string => path.join(PLUGINS, `dataverse-${domain}-as-code`, 'skills', `dvac-${domain}`);

const temporary = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dvac-package-')));
// The project is inside a folder that npm would choose without `--prefix .`.
const project = path.join(temporary, 'project');
fs.mkdirSync(project);
fs.writeFileSync(path.join(temporary, 'package.json'), '{"private": true}\n');

/** npm and npx are scripts on Windows: they need a shell. Nothing here comes from outside. */
const sh = async (command: string, cwd = project): Promise<string> => (await promisify(exec)(command, { cwd })).stdout;

function expect(actual: unknown, expected: unknown, what: string): void {
  if (actual !== expected) throw new Error(`${what}: ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
}

/** Runs the hook of the metadata plugin, as an agent does after it edited a file. */
function hook(file: string): { status: number | null; stdout: string; stderr: string } {
  const script = path.join(PLUGINS, 'dataverse-metadata-as-code', 'hooks', 'validate.mjs');
  const input = JSON.stringify({ cwd: project, tool_input: { file_path: path.join(project, file) } });
  return spawnSync(process.execPath, [script, '.dv.metadata.yaml'], { input, encoding: 'utf8', cwd: temporary });
}

const [pack] = JSON.parse(await sh(`npm pack --json --ignore-scripts --pack-destination "${temporary}"`, CLI)) as
  { name: string; filename: string; version: string; files: { path: string }[] }[];
if (!pack) throw new Error('npm pack returned nothing');
console.log(`${pack.filename}: ${pack.files.map((f) => f.path).join(', ')}`);
if (!pack.files.some((f) => f.path === 'LICENSE')) throw new Error('the package has no LICENSE');

const release = http.createServer((request, response) => {
  if (request.url === `/${pack.filename}`) fs.createReadStream(path.join(temporary, pack.filename)).pipe(response);
  else response.writeHead(404).end();
}).listen(0, '127.0.0.1');
try {
  for (const domain of DOMAINS) fs.cpSync(path.join(skillOf(domain), 'references', 'samples'), path.join(project, 'dataverse', domain), { recursive: true });
  const model = 'dataverse/metadata/_meta.dv.metadata.yaml';
  const without = hook(model);
  expect(without.status, 0, 'hook without the CLI');
  if (!without.stdout.includes('systemMessage')) throw new Error('the hook says nothing without the CLI');

  const skill = fs.readFileSync(path.join(skillOf('metadata'), 'SKILL.md'), 'utf8');
  const [install, url = ''] = /npm install .*?(@tchinnin\/dataverse-as-code@\S+)/.exec(skill) ?? [];
  if (install === undefined) throw new Error('the skill gives no install command');
  expect(url, `${pack.name}@${pack.version}`, 'package in the install command of the skill');
  await new Promise((resolve) => { release.on('listening', resolve); if (release.listening) resolve(null); });
  const { port } = release.address() as AddressInfo;
  await sh(install.replace(url, `http://127.0.0.1:${port}/${pack.filename}`));
  const { devDependencies } = JSON.parse(fs.readFileSync(path.join(project, 'package.json'), 'utf8')) as { devDependencies: Record<string, string> };
  expect(Object.keys(devDependencies).join(), '@tchinnin/dataverse-as-code', 'devDependencies of the new package.json');
  await sh('npm ci');
  expect(fs.readdirSync(path.join(project, 'node_modules')).filter((name) => !name.startsWith('.')).join(), '@tchinnin', 'installed packages');

  expect((await sh('npx --no-install dvac --version')).trim(), pack.version, 'dvac --version');
  for (const domain of DOMAINS) console.log(domain, (await sh(`npx --no-install dvac ${domain} validate dataverse/${domain}`)).trim());

  expect(hook(model).status, 0, 'hook on a valid file');
  fs.appendFileSync(path.join(project, model), 'unknown: 1\n');
  const invalid = hook(model);
  expect(invalid.status, 2, 'hook on an invalid file');
  if (!invalid.stderr.includes('unknown')) throw new Error(`the hook doesn't name the error: ${invalid.stderr}`);

  const single = path.join(temporary, 'dvac.mjs');
  fs.copyFileSync(path.join(CLI, 'dist', 'dvac.mjs'), single);
  expect((await sh(`node "${single}" --version`)).trim(), pack.version, 'dvac.mjs --version');
  console.log('Installed, run and hooked.');
} finally {
  release.close();
  fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5 });
}
