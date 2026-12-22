/** What a domain (`dvac metadata …`) gives to the command line. */
import type { Args, CommandSpec, OptionSpec } from './args.ts';
import type { EnvFlags } from './env.ts';

export interface Command {
  spec: CommandSpec;
  /** Returns the exit code. */
  run: (args: Args) => number | Promise<number>;
  /** Whether a failure ends with a STATUS footer. Without it, its message goes to stderr. */
  footer: boolean;
}

export interface Domain {
  help: string;
  commands: Record<string, Command>;
}

/** The environment options of the tools that only run against dev. */
export const DEV_ENV_OPTIONS: readonly OptionSpec[] = [
  { flag: '--env-url', type: 'text', help: 'Dataverse URL of the dev environment (overrides DATAVERSE_URL and .env.dev)' },
  { flag: '--stage', type: 'text', help: "declared stage of that environment — must be 'dev'" },
  { flag: '--tenant', type: 'text', help: 'Entra tenant id used for the az token' },
];

export const envFlags = (args: Args): EnvFlags => ({
  url: args.text('env-url'), stage: args.text('stage'), tenant: args.text('tenant'),
});

/** The environment options of this run, repeated on the NEXT command. */
export const repeatedEnvFlags = ({ url, stage, tenant }: EnvFlags): string[] => [
  ...(url ? ['--env-url', url] : []), ...(stage ? ['--stage', stage] : []), ...(tenant ? ['--tenant', tenant] : []),
];
