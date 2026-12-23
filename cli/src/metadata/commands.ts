/** `dvac metadata`: doctor, validate, plan, apply, doc, import, compare. */
import * as path from 'node:path';
import type { Domain } from '../core/command.ts';
import { writeOrCheck } from '../core/doc.ts';
import { validatedModel } from '../core/model.ts';
import { folderTool, reconcileCommands } from '../core/reconcile.ts';
import { folderSolutionTool, solutionCommands, splitNames } from '../core/solution.ts';
import { Applier } from './apply.ts';
import { diff, doubleConfirmation, languageBlocks } from './diff.ts';
import type { Action, Blocked, Unmanaged } from './diff.ts';
import { renderErd } from './erd.ts';
import { CHOICES_FILE, META_FILE, RELATIONSHIPS_FILE, loadModel, solutionName, tableFiles, usedLanguages } from './model.ts';
import type { Model } from './model.ts';
import { renderPlan, targetOf } from './plan.ts';
import { provisionedLanguages, readServer } from './server.ts';
import type { ServerState } from './server.ts';
import { compare } from './solution/compare.ts';
import { build } from './solution/import.ts';
import { validateModel, validatePath } from './validate.ts';

interface State {
  server: ServerState;
  languages: Set<number>;
}

export const tool = folderTool<Model, State, Action, Blocked, Unmanaged>({
  domain: 'metadata',
  debugVariable: 'DVAC_DEBUG',
  planVersion: 4,
  metaFile: META_FILE,
  files: (dir) => [path.join(dir, META_FILE), path.join(dir, CHOICES_FILE), path.join(dir, RELATIONSHIPS_FILE), ...tableFiles(dir)],
  validate: validateModel,
  load: loadModel,
  metaOf: (model) => model.meta,
  solutionOf: solutionName,
  read: async (api, model) => ({ server: await readServer(api, model), languages: await provisionedLanguages(api) }),
  diff: (model, { server, languages }) => {
    const { actions, blocked, unmanaged } = diff(model, server);
    return { actions, blocked: [...blocked, ...languageBlocks(model, languages)], unmanaged };
  },
  confirmations: (actions, model, { server }) => doubleConfirmation(actions, model, server.removals),
  render: renderPlan,
  executor: (api, model) => {
    const applier = new Applier(api, model);
    return {
      run: async (batch) => { for (const action of batch) await applier.run(action); },
      publish: () => applier.publish(),
    };
  },
  label: (a) => `${a.op.padEnd(6)} ${a.kind.padEnd(7)} ${targetOf(a)}`,
  strongRead: 'read with Consistency: Strong, so this is not a cache delay',
  checkModel: async (api, model, line) => {
    const needed = [...usedLanguages(model())].sort((a, b) => a - b);
    const provisioned = await provisionedLanguages(api);
    const absent = needed.filter((l) => !provisioned.has(l));
    line(
      !absent.length, `languages provisioned: ${needed.join(', ')}`,
      `ask an admin to enable ${absent.join(', ')} in the environment`,
    );
  },
});

const solutionTool = folderSolutionTool({
  domain: tool.domain,
  metaFile: META_FILE,
  validate: validateModel,
  build,
  compare,
  filter: { flag: '--tables', help: 'comma-separated table schema names (default: all, with the Choices and the many-to-many relationships)' },
  help: {
    import: 'align the model with one or more unpacked solutions',
    compare: 'compare the model with one or more unpacked solutions (writes nothing)',
  },
  words: {
    result: 'aligned model', unread: 'not describable by the format',
    notCompared: 'In the solution, not describable by the format', components: 'metadata',
  },
});

export const metadata: Domain = {
  help: 'tables, columns, Choices, lookups, relationships and keys (*.dv.metadata.yaml)',
  commands: {
    ...reconcileCommands(tool, validatePath),
    doc: {
      spec: {
        help: 'Mermaid entity relationship diagram of the model',
        positionals: [{ name: 'path', count: 'one', help: `model dir (holds ${META_FILE}) or a path below it` }],
        options: [
          { flag: '--out', type: 'text', help: 'write to this file instead of stdout' },
          { flag: '--check', help: 'compare with --out instead of writing (CI)' },
          {
            flag: '--format', type: 'text', choices: ['markdown', 'mermaid'], default: 'markdown',
            help: 'markdown (default): a document with a mermaid block; mermaid: the bare diagram',
          },
          { flag: '--tables', type: 'text', help: 'comma-separated table schema names to include (default: all)' },
          { flag: '--no-columns', help: 'tables and relationships only' },
          { flag: '--lang', type: 'int', help: "LCID of the labels (default: the model's base language)" },
        ],
      },
      run: (args) => {
        const hint = 'run dvac metadata validate and fix it first';
        const { model } = validatedModel(tool, args.need('path'), hint, (text) => text);
        const content = renderErd(model, {
          format: args.text('format') === 'mermaid' ? 'mermaid' : 'markdown',
          tables: splitNames(args.text('tables')),
          columns: !args.flag('no-columns'),
          lcid: args.int('lang'),
        });
        return writeOrCheck(content, args.text('out'), args.flag('check'));
      },
      footer: false,
    },
    ...solutionCommands(solutionTool),
  },
};
