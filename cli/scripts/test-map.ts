/**
 * The table "test of the Python tool → test of dvac", in test/MAPPING.md.
 *
 *     node scripts/test-map.ts            # writes it
 *     node scripts/test-map.ts --check    # CI: fails when it is out of date or a test is missing
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const CLI = path.resolve(import.meta.dirname, '..');
const PLUGINS = path.join(CLI, '..', 'plugins');
const TARGET = path.join(CLI, 'test', 'MAPPING.md');

/** Skills already ported, with the folder of their Python tests. */
const SKILLS: Record<string, string> = {
  'dvac-metadata': 'dataverse-metadata-as-code',
  'dvac-metadata-docs': 'dataverse-metadata-as-code',
  'dvac-metadata-solution': 'dataverse-metadata-as-code',
  'dvac-security': 'dataverse-security-as-code',
  'dvac-security-docs': 'dataverse-security-as-code',
  'dvac-security-solution': 'dataverse-security-as-code',
  'dvac-plugins': 'dataverse-plugins-as-code',
  'dvac-plugins-docs': 'dataverse-plugins-as-code',
  'dvac-plugins-solution': 'dataverse-plugins-as-code',
  'dvac-data': 'dataverse-data-as-code',
};

const VENV = 'dvac has no Python environment to prepare: its libraries are in the published file';
/** Tests without an equivalent, with the reason. */
const NOT_PORTED: Record<string, string> = {
  test_venv_is_shared_by_tools_with_the_same_requirements: VENV,
  test_ensure_deps_does_nothing_when_installed: VENV,
  test_ensure_deps_creates_the_venv_then_reruns: VENV,
  test_shared_code_is_identical: 'the domains share src/core instead of copies',
  test_piped_output_is_utf8: 'Node.js always writes UTF-8',
  test_token_follows_a_redirect_on_the_same_origin_only: 'covered by the "redirects" scenario of test/equivalence, on real connections',
};

const read = (file: string): string => fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n');

/** `skill Class test` of every test found by two patterns: its class, then its name. */
function tests(text: string, group: RegExp, test: RegExp): [string, string][] {
  const found: [string, string][] = [];
  let current = '';
  for (const line of text.split('\n')) {
    current = group.exec(line)?.[1] ?? current;
    const name = test.exec(line)?.[1];
    if (name) found.push([current, name]);
  }
  return found;
}

const ported = new Map<string, string>();
for (const file of fs.readdirSync(path.join(CLI, 'test'), { recursive: true, encoding: 'utf8' }).sort()) {
  if (!file.endsWith('.test.ts')) continue;
  for (const [suite, name] of tests(read(path.join(CLI, 'test', file)), /^describe\('([^']+)'/, /^\s+test\('(test_\w+)'/)) {
    ported.set(`${suite} ${name}`, file.replaceAll('\\', '/'));
  }
}

const lines: string[] = [];
const missing: string[] = [];
let total = 0;
let skipped = 0;
for (const [skill, plugin] of Object.entries(SKILLS)) {
  const folder = path.join(PLUGINS, plugin, 'skills', skill, 'tests');
  lines.push(`## ${skill}`, '', '| Python class | Python test | dvac |', '|---|---|---|');
  for (const file of fs.readdirSync(folder).filter((f) => /^test_.*\.py$/.test(f)).sort()) {
    for (const [group, name] of tests(read(path.join(folder, file)), /^class (\w+)/, /^ {4}def (test_\w+)/)) {
      total++;
      const key = `${skill} ${group} ${name}`;
      const target = ported.get(key);
      const reason = NOT_PORTED[name];
      if (!target) {
        if (reason) skipped++;
        else missing.push(key);
      }
      ported.delete(key);
      lines.push(`| ${group} | ${name} | ${target ? `\`${target}\`, same name` : `not ported: ${reason ?? '?'}`} |`);
    }
  }
  lines.push('');
}
const text = `# Tests of the Python tools and their equivalent

Written by \`npm run test-map\`. ${total} Python tests, ${total - skipped} ported, ${skipped} without an equivalent.

${lines.join('\n')}`;

const problems = [
  ...missing.map((key) => `no equivalent: ${key}`),
  ...[...ported.keys()].map((key) => `not a Python test: ${key}`),
];
if (process.argv.includes('--check')) {
  if (!fs.existsSync(TARGET) || read(TARGET) !== text) problems.push('test/MAPPING.md is out of date: npm run test-map');
} else {
  fs.writeFileSync(TARGET, text);
}
for (const problem of problems) console.error(problem);
console.log(`${total} Python tests, ${total - skipped - missing.length} ported, ${skipped} without an equivalent`);
process.exitCode = problems.length ? 1 : 0;
