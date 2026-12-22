/** Installs the package that would be published in an empty folder and runs it from there. */
import { execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const CLI = path.resolve(import.meta.dirname, '..');

const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dvac-package-')));
/** npm and npx are scripts on Windows: they need a shell. Nothing here comes from outside. */
const sh = (command: string, cwd = folder): string => execSync(command, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });

try {
  const [pack] = JSON.parse(sh(`npm pack --json --ignore-scripts --pack-destination "${folder}"`, CLI)) as
    { filename: string; version: string; files: { path: string }[] }[];
  if (!pack) throw new Error('npm pack returned nothing');
  console.log(`${pack.filename}: ${pack.files.map((f) => f.path).join(', ')}`);

  fs.writeFileSync(path.join(folder, 'package.json'), '{"private": true}\n');
  sh(`npm install --offline --no-audit --no-fund "./${pack.filename}"`);
  const installed = fs.readdirSync(path.join(folder, 'node_modules')).filter((name) => !name.startsWith('.'));
  if (installed.join() !== '@tchinnin') throw new Error(`the package brings dependencies: ${installed.join(', ')}`);

  const version = sh('npx --no-install dvac --version').trim();
  if (version !== pack.version) throw new Error(`dvac --version prints ${version}, the package is ${pack.version}`);
  for (const domain of ['metadata', 'security', 'plugins', 'data']) {
    const samples = path.join(CLI, '..', 'plugins', `dataverse-${domain}-as-code`, 'skills', `dvac-${domain}`, 'references', 'samples');
    fs.cpSync(samples, path.join(folder, 'dataverse', domain), { recursive: true });
    console.log(domain, sh(`npx --no-install dvac ${domain} validate dataverse/${domain}`).trim());
  }
} finally {
  fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
}
