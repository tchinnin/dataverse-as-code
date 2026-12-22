/** `dvac security`: doctor, validate, plan, apply, adopt, doc, import, compare. */
import * as path from 'node:path';
import type { Domain } from '../core/command.ts';
import { DEV_ENV_OPTIONS } from '../core/command.ts';
import { writeOrCheck } from '../core/doc.ts';
import { connect, folderTool, reconcileCommands } from '../core/reconcile.ts';
import { folderSolutionTool, solutionCommands, splitNames } from '../core/solution.ts';
import { adoptCommand } from './adopt.ts';
import { Applier, batches } from './apply.ts';
import { diff, doubleConfirmation } from './diff.ts';
import type { Action, Blocked, Unmanaged } from './diff.ts';
import { renderDoc } from './doc.ts';
import { EXT, META_FILE, ROLES_DIR, loadModel, roleFiles, solutionName } from './model.ts';
import type { Model } from './model.ts';
import { renderPlan } from './plan.ts';
import { readServer, rootBusinessUnit } from './server.ts';
import type { ServerState } from './server.ts';
import { build, compare } from './solution.ts';
import { validateModel, validatePath } from './validate.ts';

export const tool = folderTool<Model, ServerState, Action, Blocked, Unmanaged>({
  domain: 'security',
  debugVariable: 'DV_SECURITY_DEBUG',
  planVersion: 2, // 1 was the last one of dv_security.py
  metaFile: META_FILE,
  files: (dir) => [path.join(dir, META_FILE), ...roleFiles(dir)],
  validate: validateModel,
  load: loadModel,
  metaOf: (model) => model.meta,
  solutionOf: solutionName,
  read: readServer,
  diff,
  confirmations: doubleConfirmation,
  render: renderPlan,
  executor: (api, model, { businessUnit }) => {
    const applier = new Applier(api, solutionName(model.meta), businessUnit);
    return { batches, run: (batch) => applier.run(batch) };
  },
  label: (a) => `${a.op.padEnd(7)} ${'role' in a ? `${a.role}:` : 'role'} ${a.name}`,
  strongRead: 'read with Consistency: Strong',
  check: async (api, line) => { line(true, `root business unit: ${await rootBusinessUnit(api)}`); },
});

export const security: Domain = {
  help: 'security roles and their privileges (*.dv.security.yaml)',
  commands: {
    ...reconcileCommands(tool, validatePath),
    adopt: {
      spec: {
        help: 'write the role file of an existing role (read-only on the server)',
        positionals: [
          { name: 'model', count: 'one', help: `model dir (holding ${META_FILE})` },
          { name: 'name', count: 'one', help: 'role name in the root business unit' },
        ],
        options: [
          { flag: '--out', type: 'text', help: `role file (default <model>/${ROLES_DIR}/<slug>${EXT})` },
          ...DEV_ENV_OPTIONS,
        ],
      },
      run: (args) => adoptCommand(args, connect(tool)),
      footer: true,
    },
    doc: {
      spec: {
        help: 'functional documentation of the security roles',
        positionals: [
          { name: 'path', count: 'one', help: `the security model folder (holding ${META_FILE}) or a file in it` },
        ],
        options: [
          { flag: '--out', type: 'text', help: 'write to this file instead of stdout' },
          { flag: '--check', help: 'compare with --out instead of writing (CI)' },
          { flag: '--roles', type: 'text', help: 'comma-separated role names to include (default: all)' },
          {
            flag: '--tables', type: 'text',
            help: 'comma-separated table logical names to include (default: all); other privileges are always shown',
          },
        ],
      },
      run: (args) => {
        const content = renderDoc(tool, args.need('path'), {
          roles: splitNames(args.text('roles')), tables: splitNames(args.text('tables')),
        });
        return writeOrCheck(content, args.text('out'), args.flag('check'));
      },
      footer: false,
    },
    ...solutionCommands(folderSolutionTool({
      domain: tool.domain,
      metaFile: META_FILE,
      validate: validateModel,
      build,
      compare,
      filter: { flag: '--roles', help: 'comma-separated role names (default: all)' },
      help: {
        import: 'align the role files with one or more unpacked solutions',
        compare: 'compare the role files with unpacked solutions (writes nothing)',
      },
      words: { result: 'imported model', unread: 'not readable', notCompared: 'Not comparable offline', components: 'roles' },
    })),
  },
};
