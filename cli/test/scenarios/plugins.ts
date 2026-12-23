/** The scenarios of the plug-in registrations. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pluginFiles } from '../support.ts';
import { CONTOSO, CONTOSO_CLASSES, LEGACY, buildContoso, buildLegacy } from './projects.ts';
import type { Row } from './server.ts';
import type { Scenario, World } from './scenarios.ts';

const PLAN = 'plugins plan <model>';
const APPLY = 'plugins apply <model> --plan-file <plan>';

const row = (w: World, set: string, field: string, value: string | number): Row => {
  const found = w.server.registrations.rows(set).find((r) => r[field] === value);
  if (!found) throw new Error(`no ${field} ${value} in ${set}`);
  return found;
};
const addStep = `
  - plugin: Contoso.Crm.Plugins.OrderPreCreate
    message: Associate
    stage: post-operation
    enabled: false
    configuration: "a: é"
    description: Disabled
`;

export const PLUGIN_SCENARIOS: readonly Omit<Scenario, 'domain'>[] = [
  {
    name: 'register everything, then nothing to do',
    run: async (w) => {
      await w.run('plugins doctor <model>');
      await w.planAndApply();
      await w.planAndApply();
      await w.run(`${PLAN} --json`);
      await w.run(`${PLAN} --detailed-exitcode --out out/other.json`);
      await w.run(`plugins plan <model>/${LEGACY}`);
    },
  },
  {
    name: 'a new build, new and removed classes',
    applied: true,
    run: async (w) => {
      buildContoso(w.model, '1.0.10');
      buildContoso(w.model, '1.0.9');
      buildLegacy(w.model, ['AccountAddressSync', 'ContactSync']);
      fs.appendFileSync(path.join(w.model, 'Legacy.Plugins/Plugins.cs'), 'public class ContactSync : PluginBase { }\n');
      w.edit(LEGACY, 'steps:\n', `steps:
  - plugin: Legacy.Plugins.ContactSync
    message: Update
    table: account
    stage: post-operation
    mode: async
    rank: 3
    images:
      - {name: Post, type: post}
      - {name: Both, type: both, alias: Other, attributes: [name, accountnumber]}
`);
      await w.planAndApply();
      await w.run(PLAN);
      buildContoso(w.model, '1.1.0', CONTOSO_CLASSES.slice(1));
      await w.run(PLAN);
      await w.run(APPLY);
      await w.run(PLAN);
    },
  },
  {
    name: 'every update of a step, an image and a Custom API',
    applied: true,
    run: async (w) => {
      for (const [before, after] of [
        ['    stage: pre-operation\n    description: Sets the order number and the default status.', '    stage: pre-validation\n    rank: 5\n    description: New "é"'],
        ['    mode: async\n    async_auto_delete: true', '    mode: async\n    enabled: false\n    async_auto_delete: false\n    configuration: "x"'],
        ['filtering_attributes: [prfx_statuscode]', 'filtering_attributes: [prfx_amount, prfx_statuscode]'],
        ['attributes: [prfx_statuscode, prfx_customerid]', 'attributes: [prfx_customerid]\n        alias: Before'],
        ['      - name: PreImage\n        type: pre\n        attributes: [prfx_ordernumber, prfx_statuscode]', '      - name: Before\n        type: pre'],
        ['display_name: Recalculate order', 'display_name: Recalculate\n    is_private: true\n    execute_privilege: prvReadprfx_crm_Order'],
        ['description: Recalculates the order total from its lines.', 'description: Total'],
        ['        display_name: Reason', '        display_name: Why\n        description: The reason\n      Force: {type: boolean, optional: true}'],
        ['        display_name: Total', '        display_name: Sum\n      Lines: {type: entity-collection}'],
      ] as const) w.edit(CONTOSO, before, after);
      w.edit(CONTOSO, '\ncustom_apis:', `${addStep}\ncustom_apis:`);
      w.edit(LEGACY, 'name: Legacy - Account address sync', 'name: Legacy - Address');
      await w.run(`${PLAN} --detailed-exitcode`);
      await w.run(APPLY);
      await w.planAndApply();
      w.edit(CONTOSO, 'enabled: false\n    async_auto', 'enabled: true\n    async_auto');
      await w.planAndApply();
    },
  },
  {
    name: 'blocked changes',
    applied: true,
    run: async (w) => {
      w.edit(CONTOSO, 'binding: entity ', 'binding: entity-collection ');
      w.edit(CONTOSO, 'allowed_steps: async-only', 'allowed_steps: none');
      w.edit(CONTOSO, 'optional: true', 'optional: false');
      w.edit(CONTOSO, 'type: money', 'type: string');
      w.edit(CONTOSO, 'message: Create', 'message: Update');
      w.edit(CONTOSO, 'plugin: Contoso.Crm.Plugins.OrderPreDelete', 'name: Kept\n    plugin: Contoso.Crm.Plugins.OrderPreDelete');
      buildContoso(w.model, '1.0.0', [...CONTOSO_CLASSES, 'Other']);
      await w.run(PLAN);
      await w.run(APPLY);
      buildContoso(w.model, '1.0.1', []);
      await w.run(PLAN);
      await w.run(`${PLAN} --detailed-exitcode`);
    },
  },
  {
    name: 'what is only on the server, twice there, or outside the solution',
    applied: true,
    run: async (w) => {
      const { registrations, state } = w.server;
      const step = row(w, 'sdkmessageprocessingsteps', 'stage', 40);
      step._impersonatinguserid_value = 'user-1';
      const image = registrations.rows('sdkmessageprocessingstepimages')[0];
      registrations.rows('sdkmessageprocessingsteps').push(
        { ...step, sdkmessageprocessingstepid: 'twin', name: step.name.toUpperCase() },
        { ...step, sdkmessageprocessingstepid: 'other', name: 'By hand' },
      );
      registrations.rows('sdkmessageprocessingstepimages').push(
        { ...image, sdkmessageprocessingstepimageid: 'image-2' },
        { ...image, sdkmessageprocessingstepimageid: 'image-3', name: 'Extra' },
      );
      const api = row(w, 'customapis', 'uniquename', 'prfx_crm_RecalculateOrder');
      registrations.rows('customapis').push({ ...api, customapiid: 'api-2', uniquename: 'prfx_Other' });
      const param = registrations.rows('customapirequestparameters')[0];
      registrations.rows('customapirequestparameters').push({ ...param, customapirequestparameterid: 'param-2', uniquename: 'Old' });
      await w.run(PLAN);
      state.rows.sdkmessageprocessingsteps = registrations.rows('sdkmessageprocessingsteps').filter((s) => s.sdkmessageprocessingstepid !== 'twin');
      state.rows.sdkmessageprocessingstepimages = registrations.rows('sdkmessageprocessingstepimages').filter((s) => s.sdkmessageprocessingstepimageid !== 'image-2');
      state.components = [];
      await w.planAndApply();
      await w.planAndApply();
    },
  },
  {
    name: 'ids of the model that are not those of the server',
    applied: true,
    run: async (w) => {
      await w.run(PLAN);
      const { pluginpackageid: id } = row(w, 'pluginpackages', 'uniquename', 'prfx_Contoso.Crm.Plugins');
      w.edit(CONTOSO, 'id: null', `id: ${id}`);
      w.edit(LEGACY, 'id: null', 'id: 00000000-0000-0000-0000-00000000dead');
      await w.run(PLAN);
      await w.run(APPLY);
      w.edit(LEGACY, '  id: 00000000-0000-0000-0000-00000000dead                           # written by apply after the first upload — do not edit\n', '');
      await w.planAndApply();
      w.server.state.rows.pluginassemblies = [];
      await w.run(PLAN);
    },
  },
  {
    name: 'contents that cannot be read',
    applied: true,
    run: async (w) => {
      const pack = row(w, 'pluginpackages', 'uniquename', 'prfx_Contoso.Crm.Plugins');
      const { content } = pack;
      pack.stored = true;
      await w.run(PLAN);
      pack.stored = false;
      pack.content = '';
      await w.run(PLAN);
      pack.content = content;
      row(w, 'pluginassemblies', 'name', 'Legacy.Plugins').content = null;
      await w.run(PLAN);
      w.fail({ path: 'package/$value', status: 403, code: '0x80040220' });
      await w.run(PLAN);
      w.fail({ path: 'package/$value', status: 400, code: '0x80040220' });
      await w.run(PLAN);
    },
  },
  {
    name: 'pac that fails',
    applied: true,
    run: async (w) => {
      buildContoso(w.model, '1.0.1');
      await w.run(PLAN);
      w.pac('exit');
      await w.run(APPLY);
      await w.run('plugins doctor <model>');
      w.pac('message');
      await w.run(PLAN);
      await w.run(APPLY);
      // Nothing is written when the push could not follow.
      for (const fail of ['signed-out', 'other-tenant'] as const) {
        w.pac(fail);
        await w.run('plugins doctor <model>');
        await w.run(PLAN);
        await w.run(APPLY);
      }
    },
  },
  {
    name: 'stale plans',
    applied: true,
    run: async (w) => {
      w.edit(CONTOSO, 'stage: pre-validation', 'stage: pre-operation');
      await w.run(PLAN);
      w.edit(CONTOSO, 'mode: async', 'mode: async\n    rank: 2');
      await w.run(APPLY);
      await w.run(PLAN);
      buildContoso(w.model, '2.0.0');
      await w.run(APPLY);
      await w.run(PLAN);
      row(w, 'sdkmessageprocessingsteps', 'stage', 20).rank = 7;
      await w.run(APPLY);
      fs.rmSync(path.join(w.root, '.dvac/plugins'), { recursive: true });
      await w.run(APPLY);
    },
  },
  {
    name: 'an empty id, and sources with a byte order mark',
    run: async (w) => {
      w.edit(CONTOSO, 'id: null', 'id:');
      w.edit(LEGACY, 'id: null                           # written', 'id: # written');
      const source = path.join(w.model, 'Legacy.Plugins/Plugins.cs');
      fs.writeFileSync(source, `\ufeff${fs.readFileSync(source, 'utf8')}`);
      await w.planAndApply();
      await w.run(PLAN);
    },
  },
  {
    name: 'errors in the middle of an apply',
    run: async (w) => {
      await w.run(PLAN);
      w.fail({ method: 'POST', path: 'customapis', code: '0x80040220', status: 403 });
      await w.run(APPLY);
      await w.run(PLAN);
      w.fail({ method: 'POST', path: 'sdkmessageprocessingsteps', ignore: true });
      await w.run(APPLY);
      await w.run(PLAN);
      w.server.state.rows.sdkmessagefilters = [];
      await w.run(APPLY);
      w.server.state.rows.sdkmessages = [];
      await w.planAndApply();
    },
  },
  {
    name: 'a class that is not in the build',
    run: async (w) => {
      buildContoso(w.model, '1.0.0', ['OrderPreCreate']);
      await w.planAndApply();
      await w.run(PLAN);
    },
  },
  {
    name: 'an environment that ignores a change',
    applied: true,
    run: async (w) => {
      w.edit(CONTOSO, 'stage: pre-validation', 'stage: pre-operation');
      await w.run(PLAN);
      w.fail({ method: 'PATCH', path: 'sdkmessageprocessingsteps(', ignore: true });
      await w.run(APPLY);
    },
  },
  {
    name: 'limits, guards and Web API errors',
    run: async (w) => {
      w.fail({ path: 'pluginpackages', status: 429, headers: { 'Retry-After': '3' }, code: '0x80072322' });
      await w.run(PLAN);
      w.fail({ path: 'solutioncomponentdefinitions', status: 200, body: '{"value": []}' });
      await w.run(PLAN);
      await w.run(`${PLAN} --env-url <url> --stage uat`);
      w.server.state.managed = true;
      await w.run(PLAN);
      await w.run('plugins doctor <model>');
      w.server.state.hasSolution = false;
      await w.run(PLAN);
      await w.run('plugins doctor');
      await w.run('plugins export --solution prfx_crm_Core --package x');
    },
  },
  {
    name: 'a removed table, then a new solution component',
    applied: true,
    run: async (w) => {
      w.edit(LEGACY, '    table: account\n', '');
      w.edit(LEGACY, '    filtering_attributes: [address1_city, address1_postalcode]\n', '');
      w.server.state.components = w.server.state.components.filter((c) => c.componenttype > 100);
      await w.planAndApply();
      w.edit(LEGACY, 'name: Legacy - Account address sync', 'name: Legacy - Any table');
      await w.planAndApply();
    },
  },
  {
    name: 'export',
    applied: true,
    run: async (w) => {
      const of = 'plugins export --solution prfx_crm_Core';
      await w.run(`${of} --package prfx_Contoso.Crm.Plugins`);
      await w.run(`${of} --assembly Legacy.Plugins --out out/legacy.dv.plugin.yaml`);
      await w.run(`${of} --assembly Legacy.Plugins --out legacy.dv.plugin.yaml`);
      await w.run(`${of} --assembly Nope`);
      const step = row(w, 'sdkmessageprocessingsteps', 'stage', 40);
      Object.assign(step, { statecode: 1, rank: 9, configuration: 'k: "é"', _sdkmessagefilterid_value: null });
      Object.assign(w.server.registrations.rows('customapis')[0] ?? {}, {
        name: 'Other', isprivate: true, executeprivilegename: 'prvX', workflowsdkstepenabled: true, _plugintypeid_value: null,
      });
      await w.run(`${of} --package prfx_Contoso.Crm.Plugins --env-url <url> --stage dev`);
      w.server.registrations.rows('sdkmessageprocessingsteps').push({ ...step, sdkmessageprocessingstepid: 'twin' });
      await w.run(`${of} --package prfx_Contoso.Crm.Plugins`);
    },
  },
  {
    name: 'documentation',
    run: async (w) => {
      await w.run('plugins doc <model>');
      await w.run('plugins doc <model> --out docs/plugins.md');
      await w.run('plugins doc <model> --out docs/plugins.md --check');
      w.edit(CONTOSO, 'stage: pre-validation', 'stage: pre-operation');
      await w.run('plugins doc <model> --out docs/plugins.md --check');
      await w.run('plugins doc <model> --check');
      await w.run('plugins doc <model> --tables ACCOUNT,nope');
      await w.run(`plugins doc <model>/${LEGACY}`);
      await w.run('plugins doc absent');
      await w.run('plugins doc .git');
    },
  },
  {
    name: 'models that are not valid, builds that are missing, and the hook',
    run: async (w) => {
      const event = (file: string): string => JSON.stringify({ tool_input: { file_path: path.join(w.model, file) } });
      await w.run('hook validate', event(CONTOSO));
      await w.run('hook validate', event('absent.dv.plugin.yaml'));
      fs.rmSync(path.join(w.model, 'Legacy.Plugins/bin'), { recursive: true });
      for (const command of ['validate', 'plan', 'doctor']) await w.run(`plugins ${command} <model>`);
      fs.writeFileSync(path.join(w.model, 'Contoso.Crm.Plugins/bin/Release/bad.nupkg'), 'not a zip');
      for (const command of ['validate', 'plan', 'doctor']) await w.run(`plugins ${command} <model>`);
      w.edit(CONTOSO, 'stage: pre-validation', 'stage: main-operation');
      w.edit(LEGACY, 'Legacy.Plugins.AccountAddressSync', 'Legacy.Plugins.Typo');
      await w.run('hook validate', event(CONTOSO));
      await w.run('hook validate', event(LEGACY));
      for (const command of ['validate', 'plan', 'doctor', 'doc']) await w.run(`plugins ${command} <model>`);
      w.write(CONTOSO, 'package: [a\nb: c');
      await w.run('hook validate', event(CONTOSO));
      for (const command of ['validate', 'plan', 'doctor', 'doc']) await w.run(`plugins ${command} <model>`);
      await w.run('plugins validate .git');
      await w.run('plugins validate absent');
      await w.run('plugins plan absent');
      await w.run('plugins doctor absent');
    },
  },
  {
    name: 'import and compare',
    run: async (w) => {
      const solution = path.join(w.root, 'solutions', 'prfx_crm_Core');
      fs.cpSync(pluginFiles('plugins').solution, solution, { recursive: true });
      await w.run('plugins compare solutions/prfx_crm_Core');
      await w.run('plugins compare solutions/prfx_crm_Core --detailed-exitcode');
      await w.run('plugins import solutions/prfx_crm_Core --no-diff');
      await w.run('plugins import solutions/prfx_crm_Core --write');
      await w.run('plugins validate <model>');
      fs.rmSync(path.join(w.model, LEGACY));
      await w.run('plugins import solutions/prfx_crm_Core --model src --write');
      fs.rmSync(w.model, { recursive: true });
      await w.run('plugins import solutions/prfx_crm_Core');
      await w.run('plugins import solutions/prfx_crm_Core --projects-dir solutions/prfx_crm_Core/new --write');
      await w.run('plugins import solutions/prfx_crm_Core --projects-dir dataverse/plugins --write --detailed-exitcode');
      await w.run('plugins compare solutions/prfx_crm_Core --detailed-exitcode');
      await w.run('plugins compare solutions/nope');
      await w.run('plugins import solutions/prfx_crm_Core solutions/prfx_crm_Core');
    },
  },
];
