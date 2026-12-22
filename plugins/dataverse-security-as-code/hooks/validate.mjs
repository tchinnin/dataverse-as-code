/**
 * After an agent edits a model file, runs `dvac hook validate` with the version the project pins.
 * Without the CLI it warns and never blocks. Same file in every plugin; the argument is the
 * extension of the model files.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const CLI = join('node_modules', '@tchinnin', 'dataverse-as-code', 'dist', 'dvac.mjs');

/** What `npx --no-install dvac` runs from a folder: the CLI of the nearest project that has it. */
function findCli(folder) {
  const cli = join(folder, CLI);
  if (existsSync(cli)) return cli;
  const parent = dirname(folder);
  return parent === folder ? null : findCli(parent);
}

const event = readFileSync(0, 'utf8');
let input = {};
let cwd;
try {
  ({ tool_input: input, cwd } = JSON.parse(event));
} catch {
  // Not an event this hook knows.
}
const file = input?.file_path ?? input?.filePath ?? input?.path;
if (typeof file === 'string' && file.endsWith(process.argv[2])) {
  const start = typeof cwd === 'string' ? cwd : process.cwd();
  const cli = findCli(dirname(resolve(start, file))) ?? findCli(start);
  if (cli === null) {
    console.log(JSON.stringify({
      systemMessage: `${file} was not validated: the dvac CLI is not installed in this project. The skill gives the install command.`,
    }));
  } else {
    const { status } = spawnSync(process.execPath, [cli, 'hook', 'validate'], { input: event, cwd: start, stdio: ['pipe', 'inherit', 'inherit'] });
    // 2 tells the agent what to fix. Any other failure is not about the file.
    process.exitCode = status === 2 ? 2 : 0;
  }
}
