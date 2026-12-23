/**
 * `dvac agent-plugin install`: installs the agent plugins of this project into a coding agent.
 *
 * Nothing is written by dvac itself: each agent's own command line does the installation, so the
 * plugins are registered where that agent expects them and its updates keep working. It runs only
 * when asked, never as part of `npm install`.
 */
import type { Args, CommandSpec } from './core/args.ts';
import type { Domain } from './core/command.ts';
import { ExitError, GuardError } from './core/errors.ts';
import { run as runTool, which } from './core/exec.ts';
import type { Result } from './core/exec.ts';
import { print } from './core/output.ts';

export const MARKETPLACE = 'dataverse-as-code';
export const SOURCE = 'tchinnin/dataverse-as-code';
export const PLUGINS = ['metadata', 'plugins', 'data', 'security'] as const;
const SCOPES = ['project', 'user', 'local'] as const;
type Scope = (typeof SCOPES)[number];

interface Agent {
  /** Shown in the messages. */
  title: string;
  /** Name of its command on PATH. */
  tool: string;
  /** Scopes its command line can install to. */
  scopes: readonly Scope[];
  install: (plugin: string, scope: Scope) => string[];
}

const AGENTS: Record<string, Agent> = {
  claude: {
    title: 'Claude Code',
    tool: 'claude',
    scopes: SCOPES,
    install: (plugin, scope) => ['plugin', 'install', plugin, '--scope', scope],
  },
  copilot: {
    title: 'GitHub Copilot CLI',
    tool: 'copilot',
    scopes: ['user'],
    install: (plugin) => ['plugin', 'install', plugin],
  },
};

export const SPEC: CommandSpec = {
  help: 'install the dvac agent plugins with the agent\'s own command (Claude Code, GitHub Copilot CLI)',
  positionals: [],
  options: [
    { flag: '--agent', type: 'text', choices: Object.keys(AGENTS), help: 'agent to install into (default: each one found on PATH)' },
    { flag: '--scope', type: 'text', choices: SCOPES, default: 'project', help: 'project: for everyone who works in this repository (default); user: for you, in every project; local: for you, in this repository' },
    { flag: '--plugin', type: 'text', choices: PLUGINS, help: 'domain to install (default: the four)' },
    { flag: '--print', help: 'print the commands without running them' },
  ],
};

export interface Tools {
  find: (tool: string) => string | null;
  run: (file: string, args: readonly string[]) => Result;
}

const shown = (tool: string, args: readonly string[]): string => [tool, ...args].join(' ');

export function install(args: Args, tools: Tools = { find: which, run: runTool }): number {
  const scope = (args.text('scope') ?? 'project') as Scope;
  const asked = args.text('agent');
  const only = args.text('plugin');
  const dryRun = args.flag('print');
  const plugins = (only ? [only] : PLUGINS).map((domain) => `dataverse-${domain}-as-code@${MARKETPLACE}`);

  const names = asked ? [asked] : Object.keys(AGENTS).filter((name) => dryRun || tools.find(AGENTS[name]?.tool ?? '') !== null);
  if (!names.length) {
    throw new ExitError(`ERROR: no supported agent found on PATH (${Object.values(AGENTS).map((a) => a.tool).join(', ')}). Install one, or see the commands with --print.`);
  }

  let done = 0;
  for (const name of names) {
    const agent = AGENTS[name];
    if (!agent) continue;
    if (!agent.scopes.includes(scope)) {
      const message = `${agent.title} installs plugins for the user only: run again with --agent ${name} --scope user`;
      if (asked) throw new GuardError(message);
      print(`${agent.title}: skipped. ${message}.`);
      continue;
    }
    const commands = [['plugin', 'marketplace', 'add', SOURCE], ...plugins.map((plugin) => agent.install(plugin, scope))];
    if (dryRun) {
      for (const command of commands) print(shown(agent.tool, command));
      done++;
      continue;
    }
    const file = tools.find(agent.tool);
    if (file === null) throw new ExitError(`ERROR: ${agent.title} is not on PATH (command \`${agent.tool}\`). See the commands with --print.`);
    print(`${agent.title} (${scope}):`);
    const [add = [], ...installs] = commands;
    // An agent may answer with an error when the marketplace is already there: the installs tell.
    const added = tools.run(file, add);
    for (const command of installs) {
      const result = tools.run(file, command);
      if (result.code !== 0) {
        const output = [added.code !== 0 ? added.stderr || added.stdout : '', result.stderr || result.stdout].map((t) => t.trim()).filter(Boolean).join('\n');
        throw new ExitError(`ERROR: \`${shown(agent.tool, command)}\` failed (exit ${result.code}).\n${output}`);
      }
      print(`  installed ${command[2] ?? ''}`);
    }
    done++;
  }
  if (!done) throw new ExitError('ERROR: nothing installed.');
  if (!dryRun) {
    print('');
    print(scope === 'project'
      ? 'Commit the settings file the agent changed. Each collaborator runs this command once in their clone.'
      : 'Start a new agent session to load the plugins.');
  }
  return 0;
}

export const agentPlugin: Domain = {
  help: 'the dvac plugins for coding agents',
  commands: { install: { spec: SPEC, run: (args) => install(args), footer: false } },
};
