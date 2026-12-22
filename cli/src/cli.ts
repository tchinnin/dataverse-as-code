/** `dvac <domain> <command>`: finds the command, runs it, turns a failure into an exit code. */
import pkg from '../package.json' with { type: 'json' };
import { UsageExit, parseArgs, printHelp, usageError } from './core/args.ts';
import type { Command, Domain } from './core/command.ts';
import { isReported, print, printError, printFailure } from './core/output.ts';
import { hookValidate, readStdin } from './hook.ts';
import { metadata } from './metadata/commands.ts';

const HOOK: Domain = {
  help: 'agent hooks (the event is read on stdin)',
  commands: {
    validate: {
      spec: { help: 'validate the model file an agent has just edited', positionals: [], options: [] },
      run: () => hookValidate(readStdin()),
      footer: false,
    },
  },
};

const DOMAINS: Record<string, Domain> = { metadata, hook: HOOK };

/** Reads the name of a sub-command; help and errors list the known ones. */
function choose<T extends { help: string }>(name: string, description: string, known: Record<string, T>, arg: string | undefined): T {
  const usage = `usage: ${name} [-h] {${Object.keys(known).join(',')}} ...`;
  if (arg === '-h' || arg === '--help') {
    printHelp(usage, description, [['commands', Object.entries(known).map(([n, { help }]) => [n, help])]]);
    throw new UsageExit(0);
  }
  if (arg === undefined) usageError(name, usage, 'the following arguments are required: command');
  const found = Object.hasOwn(known, arg) ? known[arg] : undefined;
  if (!found) usageError(name, usage, `invalid choice: '${arg}' (choose from ${Object.keys(known).join(', ')})`);
  return found;
}

function commandsOf(domain: Domain): Record<string, Command & { help: string }> {
  return Object.fromEntries(Object.entries(domain.commands).map(([name, c]) => [name, { ...c, help: c.spec.help }]));
}

export async function main(argv: readonly string[]): Promise<number> {
  const [domainName, commandName, ...rest] = argv;
  if (domainName === '--version' || domainName === '-V') {
    print(pkg.version);
    return 0;
  }
  let command: Command | undefined;
  try {
    const description = `Dataverse as code ${pkg.version}. --version prints the version.`;
    const domain = choose('dvac', description, DOMAINS, domainName);
    const name = `dvac ${domainName ?? ''}`;
    command = choose(name, domain.help, commandsOf(domain), commandName);
    return await command.run(parseArgs(`${name} ${commandName ?? ''}`, command.spec, rest));
  } catch (error) {
    if (error instanceof UsageExit) return error.code;
    if (command?.footer && error instanceof Error && isReported(error)) printFailure(error);
    else printError(failureText(error));
    return 1;
  }
}

/** `ERROR: …` messages as they are; the name of the error in front of an unexpected one. */
function failureText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if (isReported(error)) return error.message;
  return process.env.DVAC_DEBUG ? (error.stack ?? error.message) : `ERROR: ${error.name}: ${error.message}`;
}
