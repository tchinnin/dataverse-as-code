import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { beforeEach, describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { parseArgs } from '../../src/core/args.ts';
import { Api, SOLUTION_HEADER, checkSolution } from '../../src/core/api.ts';
import { targetEnvironment } from '../../src/core/env.ts';
import { ApiError, GuardError, OperationError } from '../../src/core/errors.ts';
import { loadYamlFile } from '../../src/core/model.ts';
import { get, item } from '../../src/core/python.ts';
import { dumpYaml } from '../../src/core/yaml/dump.ts';
import { Applier, writeId } from '../../src/plugins/apply.ts';
import { loadUnit, plugins } from '../../src/plugins/commands.ts';
import { diff } from '../../src/plugins/diff.ts';
import type { PluginDiff } from '../../src/plugins/diff.ts';
import { exportCommand, exportDocument } from '../../src/plugins/export.ts';
import { pushArguments } from '../../src/plugins/pac.ts';
import type { ServerState, Unit } from '../../src/plugins/server.ts';
import { validatePath } from '../../src/plugins/validate.ts';
import { SampleModel, capture, cleanEnv, fakeHttp, includes, json, tempDir } from '../support.ts';
import {
  COMPONENT_TYPES, PACKAGE_FILE, SAMPLES, SOLUTION, action, emptyServer, fakeApi, found, loadUnits, makePackage, mirror, packageOf,
} from './support.ts';

const CLASSES = ['OrderPreCreate', 'OrderStatusChanged', 'OrderPreDelete', 'RecalculateOrderApi'].map((c) => `Contoso.Crm.Plugins.${c}`);
const ROWS = {
  pluginassemblies: [{ pluginassemblyid: 'a1', name: 'Contoso.Crm.Plugins' }],
  plugintypes: CLASSES.map((typename, i) => ({ plugintypeid: `t${i}`, typename })),
  sdkmessages: [{ sdkmessageid: 'm1' }], sdkmessagefilters: [{ sdkmessagefilterid: 'f1' }],
  customapirequestparameters: [{ customapirequestparameterid: 'p1' }], customapiresponseproperties: [{ customapiresponsepropertyid: 'r1' }],
};
const membership = { solution: ['absent', SOLUTION] } as { [field: string]: [string, string] };

describe('dvac-plugins TestApplier', () => {
  let file: string;
  let nupkg: string;
  let unit: Unit;
  let state: ServerState;
  let api: ReturnType<typeof fakeApi>;
  beforeEach((t) => {
    const { dir } = new SampleModel(t as TestContext, 'plugins');
    file = path.join(dir, PACKAGE_FILE);
    nupkg = path.join(dir, 'bin', 'Release', 'Contoso.Crm.Plugins.1.0.0.nupkg');
    makePackage(nupkg, 'Contoso.Crm.Plugins', '1.0.0');
    const loaded = loadUnit(file);
    unit = { ...loaded, artifact: found(loaded.artifact) };
    state = emptyServer([unit]);
    api = fakeApi(ROWS);
  });
  const applyPlan = async (): Promise<PluginDiff> => {
    const plan = diff([unit], state);
    const applier = new Applier(api, [unit], state);
    for (const a of plan.actions) await applier.run(a);
    return plan;
  };
  const posted = (target: string) => api.calls.filter((c) => c.method === 'POST' && c.path === target);

  test('test_full_creation_uses_the_solution_header', async () => {
    assert.equal((await applyPlan()).actions.length, 7); // package, Custom API, 3 steps, 2 images
    for (const entitySet of ['pluginpackages', 'customapis', 'sdkmessageprocessingsteps']) {
      assert.equal(posted(entitySet)[0]?.headers[SOLUTION_HEADER], SOLUTION, entitySet);
    }
    assert.equal(posted('sdkmessageprocessingstepimages')[0]?.headers[SOLUTION_HEADER], undefined);
    // The parameters created with their API are added explicitly; the assembly of the package never is.
    assert.deepEqual(posted('AddSolutionComponent').map((c) => c.body.ComponentType), [10028, 10029]);
    includes(fs.readFileSync(file, 'utf8'), 'id: 10000000-0000-0000-0000-');
  });

  test('test_package_upload_is_base64_of_the_nupkg', async () => {
    await applyPlan();
    const { content, uniquename, version } = found(posted('pluginpackages')[0]).body;
    assert.deepEqual([content, uniquename, version], [fs.readFileSync(nupkg).toString('base64'), 'prfx_Contoso.Crm.Plugins', '1.0.0']);
  });

  test('test_step_and_image_payloads', async () => {
    await applyPlan();
    const step = found(posted('sdkmessageprocessingsteps').map((c) => c.body).find((b) => String(b.name).endsWith('Update of prfx_crm_order')));
    assert.deepEqual([step.stage, step.mode, step.filteringattributes, step.asyncautodelete], [40, 1, 'prfx_statuscode', true]);
    assert.equal(step['eventhandler_plugintype@odata.bind'], '/plugintypes(t1)');
    const { imagetype, messagepropertyname } = found(posted('sdkmessageprocessingstepimages')[0]).body;
    assert.deepEqual([imagetype, messagepropertyname], [0, 'Target']);
  });

  test('test_custom_api_payload', async () => {
    await applyPlan();
    const { body } = found(posted('customapis')[0]);
    assert.deepEqual([body.bindingtype, body.boundentitylogicalname, body.allowedcustomprocessingsteptype], [1, 'prfx_crm_order', 1]);
    const [request, response] = [body.CustomAPIRequestParameters, body.CustomAPIResponseProperties].map(
      (params) => found((params as Record<string, unknown>[])[0]),
    );
    assert.equal(request?.isoptional, true);
    assert.equal(response?.type, 8);
    assert.ok(!('isoptional' in found(response)));
    assert.equal(body['PluginTypeId@odata.bind'], '/plugintypes(t3)');
  });

  /** Dataverse accepts DoNotIncludeSubcomponents only for a table (type 1): 0x80040216. */
  test('test_membership_update_adds_component', async () => {
    for (const kind of ['step', 'package'] as const) {
      const component = found(COMPONENT_TYPES[kind]);
      await new Applier(api, [unit], state).run(action({ op: 'update', kind, id: 'c9', component, changes: membership }));
      const { path: target, body } = found(api.calls.at(-1));
      assert.deepEqual(
        [target, body.ComponentType, body.DoNotIncludeSubcomponents, body.SolutionUniqueName],
        ['AddSolutionComponent', component, false, SOLUTION],
      );
    }
  });

  test('test_add_component_validation_error_is_not_retried', async () => {
    api = fakeApi({}, { status: 400, code: '0x80040216' });
    await assert.rejects(() => new Applier(api, [unit], state).addComponent(unit, 's9', 92), ApiError);
    assert.deepEqual(api.calls.map((c) => c.fatal), [['0x80040216']]);
  });

  test('test_package_assembly_refused_by_the_server_is_a_note', async () => {
    const applier = new Applier(fakeApi({}, { status: 405, code: '0x8004023B' }), [unit], state);
    await applier.run(action({ op: 'update', kind: 'assembly', id: 'a1', component: 91, changes: membership }));
    assert.equal(applier.notes.length, 1);
    includes(applier.notes[0] ?? '', 'a1');
  });

  test('test_other_membership_errors_still_fail', async () => {
    const applier = new Applier(fakeApi({}, { status: 400, code: '0x80040203' }), [unit], state);
    await assert.rejects(() => applier.run(action({ op: 'update', kind: 'step', id: 's9', component: 92, changes: membership })), ApiError);
  });

  test('test_delete_and_disable', async () => {
    const applier = new Applier(api, [unit], state);
    await applier.run(action({ op: 'delete', kind: 'step', id: 's9' }));
    const last = (): unknown[] => [api.calls.at(-1)?.method, api.calls.at(-1)?.path, api.calls.at(-1)?.body];
    assert.deepEqual(last(), ['DELETE', 'sdkmessageprocessingsteps(s9)', undefined]);
    const step = found(unit.steps[0]);
    step.enabled = false;
    await applier.run(action({ op: 'update', kind: 'step', name: step.name, id: 's1', changes: { enabled: [true, false] } }));
    assert.deepEqual(last(), ['PATCH', 'sdkmessageprocessingsteps(s1)', { statecode: 1, statuscode: 2 }]);
  });

  test('test_push_runs_pac_against_the_dev_url', async () => {
    const pushed: unknown[][] = [];
    packageOf(state).id = 'p1';
    const applier = new Applier(api, [unit], state, (...args) => { pushed.push(args); });
    await applier.run(action({ op: 'push', kind: 'package', name: unit.name, id: 'p1' }));
    assert.deepEqual(pushed[0]?.slice(0, 2), ['https://a-dev.crm4.dynamics.com', 'p1']);
    assert.ok(packageOf(state).types.has('Contoso.Crm.Plugins.OrderPreCreate'));
  });
});

describe('dvac-plugins TestWriteId', () => {
  let file: string;
  beforeEach((t) => { file = path.join(tempDir(t as TestContext), 'x.dv.plugin.yaml'); });

  test('test_replaces_null_and_keeps_comment', () => {
    const id = '12345678-1234-1234-1234-123456789012';
    fs.copyFileSync(path.join(SAMPLES, PACKAGE_FILE), file);
    writeId(file, 'package', id);
    includes(fs.readFileSync(file, 'utf8'), `  id: ${id}                           # written by apply`);
    assert.equal(item(item(loadYamlFile(file), 'package'), 'id'), id);
  });

  test('test_inserts_after_name_when_missing', () => {
    fs.writeFileSync(file, 'version: "1.0"\nassembly:\n  name: A\n  dll: a.dll\nsteps: []\n');
    writeId(file, 'assembly', 'abc');
    assert.deepEqual(get(loadYamlFile(file), 'assembly'), json({ name: 'A', id: 'abc', dll: 'a.dll' }));
  });

  test('test_empty_id_is_filled', () => {
    for (const line of ['  id:', '  id: ', '  id:   # written by apply', '  id: # written by apply']) {
      fs.writeFileSync(file, `assembly:\n  name: A\n${line}\n  dll: a.dll\n`);
      writeId(file, 'assembly', 'abc');
      assert.deepEqual(get(loadYamlFile(file), 'assembly'), json({ name: 'A', id: 'abc', dll: 'a.dll' }), line);
    }
  });

  test('test_flow_style_is_refused', () => {
    fs.writeFileSync(file, 'package: {name: prfx_A, nupkg: a.nupkg}\n');
    assert.throws(() => { writeId(file, 'package', 'abc'); }, OperationError);
  });
});

describe('dvac-plugins TestPac', () => {
  test('test_push_command_targets_dev_explicitly', () => {
    const url = 'https://a-dev.crm4.dynamics.com';
    assert.deepEqual(pushArguments(url, 'p1', '/b/x.nupkg', 'package'), [
      'plugin', 'push', '--pluginId', 'p1', '--pluginFile', '/b/x.nupkg', '--type', 'Nuget', '--environment', url,
    ]);
    assert.ok(pushArguments('u', 'a1', '/b/x.dll', 'assembly').includes('Assembly'));
  });
});

describe('dvac-plugins TestExport', () => {
  test('test_export_creates_the_folder', async (t) => {
    const url = 'https://a-dev.crm4.dynamics.com';
    const out = path.join(tempDir(t), 'new', 'a.dv.plugin.yaml');
    const { spec } = found(plugins.commands.export);
    const args = parseArgs('export', spec, [
      '--solution', 'x', '--assembly', 'Legacy.Plugins', '--out', out, '--env-url', url, '--stage', 'dev',
    ]);
    const { send } = fakeHttp(({ url: asked }) => {
      const row = asked.includes('/solutions')
        ? { solutionid: 's1', ismanaged: false, publisherid: { customizationprefix: 'prfx' } }
        : { pluginassemblyid: '11111111-1111-1111-1111-111111111111', name: 'Legacy.Plugins' };
      return { body: JSON.stringify({ value: /\/(solutions|pluginassemblies)\?/.test(asked) ? [row] : [] }) };
    });
    const { code } = await capture(() => exportCommand(args, (env) => new Api(env, {
      agent: 'dvac-test', debugVariable: 'DVAC_TEST_DEBUG', send, getToken: () => [json({ accessToken: 't' }), 'fake'],
    })));
    assert.equal(code, 0);
    assert.deepEqual(validatePath(out).errors, []);
  });

  test('test_export_round_trips_to_an_empty_plan', (t) => {
    const folder = tempDir(t);
    const units = loadUnits();
    const state = mirror(units);
    const exported = units.map((u) => {
      const server = found(state.units.get(u.name.toLowerCase()));
      const file = path.join(folder, `${u.name}.dv.plugin.yaml`);
      const apis = new Map([...server.custom_apis.values()].map((a) => [a.uniquename, a]));
      fs.writeFileSync(file, dumpYaml(exportDocument({ ...u, id: server.id, prefix: 'prfx', steps: server.steps, apis })));
      assert.deepEqual(validatePath(file).errors, []);
      return { ...loadUnit(file), artifact: u.artifact };
    });
    assert.deepEqual(diff(exported, state).actions, []);
  });
});

describe('dvac-plugins TestDevGuard', () => {
  test('test_stage_must_be_dev', (t) => {
    cleanEnv(t);
    const root = tempDir(t);
    fs.writeFileSync(path.join(root, '.env.dev'), 'ENVIRONMENT_STAGE=prod\nDATAVERSE_URL=https://a.crm4.dynamics.com\n');
    assert.throws(() => targetEnvironment(root), (error) => error instanceof GuardError && error.message.includes("stage 'dev'"));
  });

  test('test_managed_solution_is_refused', async () => {
    const api = fakeApi({ solutions: [{ solutionid: 's1', ismanaged: true }] });
    await assert.rejects(() => checkSolution(api, 'x'), (error) => error instanceof GuardError && error.message.includes('MANAGED'));
  });
});

/** 0x80040216 is retried as an error of the metadata cache, unless the caller marks it fatal. */
describe('dvac-plugins TestApiRetry', () => {
  const call = async (fatal: string[]): Promise<[attempts: number, waits: number]> => {
    const { sent, send } = fakeHttp(() => ({ status: 400, body: '{"error": {"code": "0x80040216", "message": "boom"}}' }));
    let waits = 0;
    const api = new Api({ url: 'https://a-dev.crm4.dynamics.com', tenant: null }, {
      agent: 'dvac-test', debugVariable: 'DVAC_TEST_DEBUG', send, sleep: () => (waits++, Promise.resolve()),
      getToken: () => [json({ accessToken: 't' }), 'fake'],
    });
    await assert.rejects(() => api.request('POST', 'AddSolutionComponent', {}, { fatal }), ApiError);
    return [sent.length, waits];
  };

  test('test_fatal_code_fails_at_once', async () => { assert.deepEqual(await call(['0x80040216']), [1, 0]); });

  test('test_code_is_retried_by_default', async () => { assert.deepEqual(await call([]), [6, 5]); });
});
