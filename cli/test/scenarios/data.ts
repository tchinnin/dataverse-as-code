/** What both versions run on the data files. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Scenario, World } from './scenarios.ts';

const PLAN = 'data plan <model> --stage dev';
const APPLY = 'data apply <model> --stage dev --plan-file <plan>';
const PROD_PLAN = '.dvac/data/prod/plan.json';
const APPLY_PROD = `data apply <model> --stage prod --plan-file ${PROD_PLAN}`;
const REGION = 'prfx_region.dv.data.yaml';
const PARAMETER = 'prfx_parameter.dv.data.yaml';

const code = (n: number): string => `R${String(n).padStart(2, '0')}`;
const regions = (count: number, row: (n: number) => string = (n) => `prfx_name: Region ${n}`): string =>
  'table: prfx_region\nkey: prfx_code\nrows:\n' + Array.from({ length: count }, (_, n) => `  - {prfx_code: ${code(n)}, ${row(n)}}\n`).join('');
const parameters = (rows: string, settings = ''): string => `table: prfx_parameter\nkey: prfx_code\n${settings}rows:\n${rows}`;
const NO_ROWS = 'table: prfx_parameter\nkey: prfx_code\n';
const DELETE = 'deletion: delete\ndelete_filter: "prfx_origin eq 100000000"\n';

const useProd = ({ server, write }: World): void => {
  write('../../.env.dev', 'ENVIRONMENT_STAGE=dev\nDATAVERSE_URL=https://contoso-dev.crm4.dynamics.com\n');
  write('../../.env.prod', `ENVIRONMENT_STAGE=prod\nDATAVERSE_URL=${server.url}\n`);
};

export const DATA_SCENARIOS: readonly Omit<Scenario, 'domain'>[] = [
  {
    name: 'create the rows, then nothing to do',
    run: async (w) => {
      await w.run('data doctor <model> --stage dev');
      await w.planAndApply();
      await w.planAndApply();
      await w.run(`${PLAN} --json`);
      await w.run(`${PLAN} --detailed-exitcode --out out/other.json`);
    },
  },
  {
    name: 'every column type, in both directions',
    applied: true,
    run: async (w) => {
      const values = (text: string): string => parameters(`  - prfx_code: O'Neil & "co"#1 é\n${text.split('; ').map((v) => `    ${v}\n`).join('')}`);
      w.write(PARAMETER, values('prfx_value: "3"; prfx_origin: 100000001; prfx_count: 0; prfx_rate: 1.10; prfx_since: 2024-01-31 10:00:00+02:00; ' +
        'prfx_tags: [2, 1]; prfx_on: true; prfx_notes: null; prfx_fixed: a; statuscode: 1; prfx_anyid: {ref: prfx_region, key: {prfx_code: na}}'));
      await w.planAndApply();
      await w.run(PLAN);
      w.write(PARAMETER, values('prfx_value: ""; prfx_origin: null; prfx_count: -5; prfx_rate: 2; prfx_since: 2024-02-01; prfx_tags: []; ' +
        'prfx_on: false; prfx_notes: "a\\nb"; prfx_fixed: a; prfx_anyid: {ref: prfx_parameter, key: {prfx_code: MAX_RETRY}}; ' +
        'ownerid: {ref: team, match: {name: Config Admins}}'));
      await w.planAndApply();
      w.write(PARAMETER, values('prfx_since: "2024-02-01T00:00:00.000Z"; prfx_rate: 2.0000000001; prfx_anyid: null; prfx_regionid: null; prfx_tags: null'));
      await w.planAndApply();
    },
  },
  {
    name: 'values, columns and references that are blocked',
    applied: true,
    run: async (w) => {
      w.write(PARAMETER, parameters(
        '  - {prfx_code: A, prfx_value: 3, prfx_origin: "1", prfx_count: 1.5, prfx_rate: true, prfx_since: 31/01/2024, prfx_tags: 1, prfx_on: 1, ' +
          'prfx_image: x, prfx_none: 1, prfx_locked: x, prfx_regionid: EU, prfx_notes: {ref: prfx_region, key: {prfx_code: EU}}}\n' +
        '  - {prfx_code: B, prfx_regionid: {ref: team, match: {name: Config Admins}}, ownerid: {ref: prfx_region, key: {prfx_code: EU}}, ' +
          'prfx_anyid: {ref: prfx_region, key: {prfx_code: XX}}}\n' +
        '  - {prfx_code: C, ownerid: {ref: team, match: {name: Nobody}}, prfx_regionid: {ref: prfx_region, match: {prfx_name: Nowhere}}, ' +
          'prfx_anyid: {ref: prfx_region, key: {prfx_name: Europe}}}\n' +
        '  - {prfx_code: D, prfx_anyid: {ref: prfx_absent, key: {prfx_code: EU}}, prfx_regionid: {ref: prfx_region, match: {prfx_name: Europe}}}\n' +
        '  - {prfx_code: MAX_RETRY, ownerid: null, prfx_locked: x, prfx_fixed: x}\n'));
      await w.run(PLAN);
      await w.run(APPLY);
      await w.run(`${PLAN} --detailed-exitcode`);
      w.write(PARAMETER, parameters('  - {prfx_code: A, prfx_regionid: {ref: prfx_region, match: {prfx_none: 1}}}\n'));
      await w.run(PLAN);
    },
  },
  {
    name: 'references inside a plan, in a cycle, and cleared',
    run: async (w) => {
      w.write(PARAMETER, NO_ROWS);
      w.write(REGION, regions(4, (n) => `prfx_name: "${n}", prfx_parentid: {ref: prfx_region, key: {prfx_code: ${code((n + 1) % 4)}}}`));
      w.write(PARAMETER, parameters(`  - {prfx_code: A, prfx_regionid: {ref: prfx_region, key: {prfx_code: ${code(1)}}}}\n`));
      await w.planAndApply();
      w.write(REGION, regions(4, (n) => (n < 3 ? `prfx_name: "${n}!", prfx_parentid: null` : 'prfx_parentid: null')));
      w.write(PARAMETER, parameters(`  - {prfx_code: A, prfx_regionid: {ref: prfx_region, key: {prfx_code: NEW}}}\n`));
      fs.appendFileSync(path.join(w.model, REGION), '  - {prfx_code: NEW}\n');
      await w.planAndApply();
    },
  },
  {
    name: 'keys that hold a lookup',
    run: async (w) => {
      const tables = w.server.state.data?.tables;
      tables?.push(
        {
          logical: 'prfx_rate', set: 'prfx_rates', key: ['prfx_regionid', 'prfx_code'], bulk: ['CreateMultiple'], rows: [],
          lookups: [['prfx_regionid', 'prfx_region', 'prfx_RegionId']],
          columns: { prfx_regionid: 'LookupType', prfx_code: 'StringType', prfx_value: 'IntegerType' },
        },
        {
          logical: 'prfx_detail', set: 'prfx_details', key: ['prfx_rateid'], bulk: [], rows: [],
          lookups: [['prfx_rateid', 'prfx_rate', 'prfx_RateId'], ['prfx_twinid', 'prfx_detail', 'prfx_TwinId']],
          columns: { prfx_rateid: 'LookupType', prfx_name: 'StringType', prfx_twinid: 'LookupType' },
        },
      );
      const region = (n: number): string => `{ref: prfx_region, key: {prfx_code: ${code(n)}}}`;
      const rate = (n: number, by: string): string => `{ref: prfx_rate, key: {prfx_regionid: ${region(n)}, prfx_code: ${by}}}`;
      const rates = (rows: [number, string, number][], settings = ''): void => {
        w.write('prfx_rate.dv.data.yaml', `table: prfx_rate\nkey: [prfx_regionid, prfx_code]\n${settings}rows:\n` +
          rows.map(([n, by, value]) => `  - {prfx_regionid: ${region(n)}, prfx_code: ${by}, prfx_value: ${value}}\n`).join(''));
      };
      const details = (rows: string[]): void => {
        w.write('prfx_detail.dv.data.yaml', `table: prfx_detail\nkey: prfx_rateid\nrows:\n${rows.map((r) => `  - {${r}}\n`).join('')}`);
      };
      w.write(PARAMETER, NO_ROWS);
      w.write(REGION, regions(2));
      rates([[0, 'A', 1], [0, 'B', 2], [1, 'A', 3]]);
      details([`prfx_rateid: ${rate(0, 'A')}, prfx_name: first`, `prfx_rateid: ${rate(1, 'A')}, prfx_twinid: {ref: prfx_detail, key: {prfx_rateid: ${rate(0, 'A')}}}`]);
      await w.planAndApply(); // everything is created by the same plan
      await w.run(PLAN);
      w.write(REGION, regions(3));
      rates([[0, 'a', 10], [1, 'A', 3], [2, 'A', 4]], 'deletion: delete\ndelete_filter: all\n');
      details([`prfx_rateid: ${rate(0, 'A')}, prfx_name: changed`]);
      await w.planAndApply();
      // Two ways to name the same row, a row nobody creates, a column that isn't a lookup.
      w.write('prfx_rate.dv.data.yaml', 'table: prfx_rate\nkey: [prfx_regionid, prfx_code]\nrows:\n' +
        `  - {prfx_regionid: ${region(0)}, prfx_code: A}\n  - {prfx_regionid: {ref: prfx_region, match: {prfx_name: Region 0}}, prfx_code: A}\n` +
        `  - {prfx_regionid: ${region(8)}, prfx_code: A}\n  - {prfx_regionid: R00, prfx_code: A}\n` +
        `  - {prfx_regionid: ${region(0)}, prfx_code: ${region(0)}}\n`);
      details([
        'prfx_rateid: {ref: prfx_rate, key: {prfx_regionid: R00, prfx_code: A}}',
        `prfx_rateid: {ref: prfx_rate, key: {prfx_regionid: ${region(0)}, prfx_code: ${region(0)}}}`,
        `prfx_rateid: {ref: prfx_rate, key: {prfx_regionid: ${rate(0, 'A')}, prfx_code: A}}`,
        `prfx_rateid: {ref: prfx_rate, match: {prfx_regionid: ${region(8)}}}`,
        `prfx_rateid: {ref: prfx_rate, match: {prfx_regionid: ${region(0)}}}, prfx_name: found`,
      ]);
      await w.run(PLAN);
    },
  },
  {
    name: 'a key that points to its own table',
    run: async (w) => {
      const table = w.server.dataRows.table('prfx_region');
      table.key = ['prfx_parentid', 'prfx_code'];
      table.rows.push({ prfx_regionid: 'top', prfx_code: 'TOP', _prfx_parentid_value: null });
      const top = '{ref: prfx_region, match: {prfx_code: TOP}}';
      const child = `{ref: prfx_region, key: {prfx_parentid: ${top}, prfx_code: A}}`;
      w.write(PARAMETER, NO_ROWS);
      const write = (rows: string): void => { w.write(REGION, `table: prfx_region\nkey: [prfx_parentid, prfx_code]\nrows:\n${rows}`); };
      write(`  - {prfx_parentid: ${top}, prfx_code: A}\n  - {prfx_parentid: ${child}, prfx_code: B}\n`);
      await w.run(PLAN);
      write(`  - {prfx_parentid: ${top}, prfx_code: A}\n`);
      await w.planAndApply();
      write(`  - {prfx_parentid: ${top}, prfx_code: A}\n  - {prfx_parentid: ${child}, prfx_code: B}\n`);
      await w.planAndApply();
    },
  },
  {
    name: 'many rows, in batches',
    run: async (w) => {
      w.write(PARAMETER, NO_ROWS);
      w.write(REGION, regions(45));
      await w.run(PLAN);
      await w.run(`${APPLY} --batch-size 10`);
      w.write(REGION, regions(45, (n) => `prfx_name: Zone ${n}`));
      await w.run(PLAN);
      await w.run(`${APPLY} --batch-size=1`);
      w.server.dataRows.table('prfx_region').type = 'Elastic';
      w.write(REGION, regions(3));
      await w.planAndApply();
    },
  },
  {
    name: 'a batch that fails, and a message that never works',
    run: async (w) => {
      w.write(PARAMETER, NO_ROWS);
      w.write(REGION, regions(8));
      await w.run(PLAN);
      w.fail({ method: 'POST', path: 'CreateMultiple', times: 1, code: '0x1' });
      await w.run(APPLY);
      w.write(REGION, regions(8, (n) => `prfx_name: Zone ${n}`));
      await w.run(PLAN);
      w.fail({ method: 'POST', path: 'UpdateMultiple', times: 99, status: 500, code: '0x1' });
      await w.run(`${APPLY} --batch-size 2`);
      w.write(REGION, regions(12, (n) => `prfx_name: ${n < 8 ? 'Zone' : 'New'} ${n}`));
      await w.run(PLAN);
      w.fail(
        { method: 'POST', path: 'CreateMultiple', times: 2, code: '0x1' }, { method: 'POST', path: 'prfx_regions', code: '0x80040237', status: 412 },
      );
      await w.run(APPLY);
    },
  },
  {
    name: 'no usable answer',
    run: async (w) => {
      w.write(PARAMETER, NO_ROWS);
      w.write(REGION, regions(4));
      await w.run(PLAN);
      w.fail({ method: 'POST', path: 'CreateMultiple', status: 504, body: '<html>' });
      await w.run(APPLY);
      w.fail({ method: 'POST', path: 'CreateMultiple', drop: true });
      await w.run(APPLY);
      w.fail({ method: 'POST', path: 'CreateMultiple', status: 200, body: '{"Ids": ["one"]}' });
      await w.run(APPLY);
      w.fail({ method: 'POST', path: 'prfx_regions', drop: true });
      await w.run(`${APPLY} --batch-size 1`);
      w.fail({ path: 'sdkmessagefilters', status: 403, code: '0x80040220' });
      await w.run(APPLY);
      w.write(REGION, regions(3, (n) => `prfx_name: Zone ${n}, prfx_parentid: {ref: prfx_region, key: {prfx_code: R03}}`));
      await w.planAndApply();
      w.write(REGION, regions(3, (n) => `prfx_name: Land ${n}, prfx_parentid: null`));
      await w.run(PLAN);
      w.fail({ method: 'DELETE', path: '$ref', drop: true });
      await w.run(APPLY);
      w.fail({ path: 'prfx_regions', drop: true, times: 2 });
      await w.run(PLAN);
    },
  },
  {
    name: 'activate and deactivate',
    applied: true,
    run: async (w) => {
      const { rows } = w.server.dataRows.table('prfx_parameter');
      const [first] = rows;
      Object.assign(first ?? {}, { statecode: 1, statuscode: 2, prfx_value: 'old' });
      for (const n of [1, 2, 3]) rows.push({ prfx_parameterid: `old-${n}`, prfx_code: `OLD${n}`, prfx_origin: 100000000, statecode: n === 3 ? 1 : 0, statuscode: 1 });
      rows.push({ prfx_parameterid: 'other', prfx_code: 'OTHER', prfx_origin: 5, statecode: 0, statuscode: 1 });
      await w.planAndApply();
      w.server.dataRows.table('prfx_parameter').states = [];
      await w.run(PLAN);
    },
  },
  {
    name: 'deletes, with what they reach',
    applied: true,
    run: async (w) => {
      const { rows } = w.server.dataRows.table('prfx_parameter');
      for (const n of [1, 2]) rows.push({ prfx_parameterid: `old-${n}`, prfx_code: `OLD${n}`, prfx_origin: 100000000 });
      w.write(PARAMETER, parameters('  - {prfx_code: MAX_RETRY, prfx_origin: 7}\n  - {prfx_code: SUPPORT_EMAIL, prfx_origin: 100000000}\n', DELETE));
      w.write(REGION, 'table: prfx_region\nkey: prfx_code\ndeletion: delete\ndelete_filter: all\nrows: [{prfx_code: EU, prfx_name: Europa}]\n');
      await w.planAndApply();
      await w.run(PLAN);
      w.write(PARAMETER, parameters(' []\n', DELETE.replace('prfx_origin', 'prfx_nope')));
      await w.run(PLAN);
    },
  },
  {
    name: 'bypassed logic',
    run: async (w) => {
      const { state } = w.server;
      for (const modes of ['sync, async, flows', 'async', 'flows']) {
        w.write(PARAMETER, parameters('  - {prfx_code: A}\n  - {prfx_code: B}\n', `bypass: [${modes}]\n`));
        await w.run(PLAN);
      }
      await w.run(APPLY);
      w.write(PARAMETER, parameters('  - {prfx_code: C}\n', 'bypass: [flows, sync]\n'));
      w.fail({ path: 'callbackregistrations', status: 403, code: '0x80040220' });
      await w.run(PLAN);
      w.fail({ path: 'systemusers', status: 403, code: '0x80040220', times: 2 });
      await w.run(PLAN);
      await w.run('data doctor <model> --stage dev');
      if (state.data) Object.assign(state.data, { privileges: [], steps: [], workflows: [], flows: [] });
      await w.run(PLAN);
      await w.run(APPLY);
      await w.run('data doctor <model> --stage dev');
    },
  },
  {
    name: 'tables and keys that are not ready',
    run: async (w) => {
      const region = w.server.dataRows.table('prfx_region');
      region.keyStatus = 'Failed';
      w.write('prfx_absent.dv.data.yaml', 'table: prfx_absent\nkey: prfx_code\n');
      w.write('team.dv.data.yaml', 'table: team\nkey: [name]\ndeletion: deactivate\ndelete_filter: all\n');
      w.edit(PARAMETER, 'key: prfx_code', 'key: [prfx_code, prfx_nope, prfx_more]');
      w.edit(PARAMETER, 'rows:', 'rows: []\nx:');
      await w.run(PLAN);
      w.write(PARAMETER, 'table: prfx_parameter\nkey: [prfx_code, prfx_nope, prfx_more]\n');
      await w.run(PLAN);
      await w.run('data doctor <model> --stage dev');
      w.write(PARAMETER, 'table: prfx_parameter\nkey: [prfx_code, prfx_on]\n');
      region.key = ['prfx_code', 'prfx_name'];
      await w.run(PLAN);
      w.server.dataRows.table('team').key = ['name'];
      region.columns.prfx_code = 'ImageType';
      await w.run(PLAN);
      await w.run('data doctor <model> --stage dev');
    },
  },
  {
    name: 'keys of several columns, and of numbers',
    run: async (w) => {
      const region = w.server.dataRows.table('prfx_region');
      region.key = ['prfx_rank', 'prfx_code'];
      region.columns = { prfx_rank: 'IntegerType', ...region.columns };
      w.write(REGION, 'table: prfx_region\nkey: [prfx_code, prfx_rank]\nrows:\n  - {prfx_code: a, prfx_rank: 1}\n  - {prfx_code: A, prfx_rank: 2}\n');
      w.write(PARAMETER, parameters('  - {prfx_code: X, prfx_regionid: {ref: prfx_region, key: {prfx_rank: 2, prfx_code: a}}}\n'));
      await w.planAndApply();
      w.edit(REGION, '{prfx_code: a, prfx_rank: 1}', '{prfx_code: a, prfx_rank: 1, prfx_name: N}');
      await w.planAndApply();
    },
  },
  {
    name: 'keys that are dates',
    run: async (w) => {
      const region = w.server.dataRows.table('prfx_region');
      Object.assign(region, { key: ['prfx_day'], columns: { prfx_day: 'DateTimeType', ...region.columns } });
      w.write(PARAMETER, NO_ROWS);
      const days = (...rows: string[]): string => `table: prfx_region\nkey: prfx_day\nrows:\n${rows.map((r) => `  - {${r}}\n`).join('')}`;
      w.write(REGION, days('prfx_day: 2024-01-31', 'prfx_day: "2024-01-31T09:00:00+01:00"', 'prfx_day: 2024-02-01T00:00:00Z'));
      await w.planAndApply();
      await w.planAndApply();
      w.write(REGION, days('prfx_day: 2024-01-31, prfx_name: N', 'prfx_day: "2024-13-31"'));
      await w.run(PLAN);
    },
  },
  {
    name: 'paths that do not exist',
    run: async (w) => {
      for (const missing of ['<model>/typo', '<model>/prod/absent.dv.data.yaml', 'nope']) {
        await w.run(`data validate ${missing}`);
        await w.run(`data plan ${missing} --stage dev`);
        await w.run(`data doctor ${missing} --stage dev`);
      }
    },
  },
  {
    name: 'outside dev, what only the user types',
    applied: true,
    run: async (w) => {
      useProd(w);
      const { rows } = w.server.dataRows.table('prfx_parameter');
      rows.push({ prfx_parameterid: 'old', prfx_code: 'OLD', prfx_origin: 100000000, statecode: 0, statuscode: 1 });
      await w.run('data plan <model> --stage prod');
      await w.run(APPLY_PROD);
      await w.run(`${APPLY_PROD} --confirm-url https://contoso-dev.crm4.dynamics.com`);
      await w.run(`${APPLY_PROD} --confirm-url <url>/`);
      w.edit(PARAMETER, 'deletion: deactivate', 'deletion: delete');
      rows.push({ prfx_parameterid: 'old-2', prfx_code: 'OLD2', prfx_origin: 100000000, statecode: 0, statuscode: 1 });
      await w.run('data plan <model> --stage prod --tenant tenant-1');
      await w.run(APPLY_PROD);
      await w.run(`${APPLY_PROD} --confirm-url <url>`);
      await w.run(`${APPLY_PROD} --confirm-url <url> --confirm-deletes 5`);
      await w.run(`${APPLY_PROD} --confirm-url <url> --confirm-deletes 2`);
      await w.run(`data apply <model> --stage dev --plan-file ${PROD_PLAN}`);
    },
  },
  {
    name: 'stage guards and sources',
    applied: true,
    run: async (w) => {
      const { url } = w.server;
      const envFile = (stage: string, text: string): void => { w.write(`../../.env.${stage}`, text); };
      await w.run('data plan <model> --stage 1x');
      await w.run('data plan <model> --stage uat');
      await w.run('data doctor --stage uat');
      await w.run('data plan <model> --stage UAT --env-url <url>');
      envFile('uat', `ENVIRONMENT_STAGE=prod\nDATAVERSE_URL=${url}\n`);
      await w.run('data plan <model> --stage uat');
      await w.run(PLAN);
      envFile('uat', 'ENVIRONMENT_STAGE=uat\n');
      await w.run('data plan <model> --stage uat');
      w.env.DATAVERSE_URL = url;
      await w.run(PLAN);
      w.env.ENVIRONMENT_STAGE = 'dev';
      await w.run(PLAN);
      await w.run('data doctor --stage dev');
      fs.mkdirSync(path.join(w.root, '.env.folder'));
      w.edit(REGION, 'North America', 'America');
      await w.run(`${PLAN} --env-url <url>/ --tenant tenant-1`);
      await w.run(`${APPLY} --env-url <url>/ --tenant tenant-1`);
      w.az({ accounts: [], fail: ['show', 'get-access-token'] });
      await w.run(PLAN);
      await w.run('data doctor <model> --stage dev');
    },
  },
  {
    name: 'stale plans',
    applied: true,
    run: async (w) => {
      w.edit(REGION, 'North America', 'America');
      await w.run(PLAN);
      w.edit(REGION, 'name: America', 'name: Americas');
      await w.run(APPLY);
      await w.run(PLAN);
      Object.assign(w.server.dataRows.table('prfx_region').rows[1] ?? {}, { prfx_name: 'by hand' });
      await w.run(APPLY);
      await w.run(PLAN);
      w.fail({ method: 'PATCH', path: 'prfx_regions', ignore: true });
      await w.run(APPLY);
      for (const text of ['{"plan_version": 0}', '{', '[]']) {
        w.write('../../.dvac/data/dev/plan.json', text);
        await w.run(APPLY);
      }
      fs.rmSync(path.join(w.root, '.dvac/data'), { recursive: true });
      await w.run(APPLY);
    },
  },
  {
    name: 'limits and Web API errors',
    run: async (w) => {
      w.fail({ path: 'WhoAmI', status: 429, headers: { 'Retry-After': '3' }, code: '0x80072322' }, { path: 'organizations', status: 404, code: '0x0' });
      await w.run(PLAN);
      w.fail({ path: 'prfx_regions', status: 403, code: '0x80040220' });
      await w.run(PLAN);
      w.fail({ path: 'EntityDefinitions', status: 403, code: '0x80040220' });
      await w.run('data doctor <model> --stage dev');
    },
  },
  {
    name: 'models that are not valid, and the hook',
    run: async (w) => {
      const event = (file: string): string => JSON.stringify({ tool_input: { file_path: path.join(w.model, file) } });
      const all = async (): Promise<void> => {
        for (const command of ['data validate <model>', 'data validate <model> --stage uat', PLAN, 'data doctor <model> --stage dev']) await w.run(command);
      };
      await w.run('hook validate', event(REGION));
      await w.run('hook validate', event('prod/absent.dv.data.yaml'));
      await w.run(`data validate <model>/prod/${PARAMETER}`);
      w.edit(PARAMETER, 'prfx_code: EU', 'prfx_code: XX');
      await w.run('hook validate', event(PARAMETER));
      await all();
      w.write(`prod/${REGION}`, 'table: prfx_regions\nkey: prfx_name\ndeletion: delete\nrows:\n  - {prfx_code: EU, statecode: 1}\n  - {1: a}\n');
      await all();
      w.write(REGION, 'table: prfx_region\nrows:\n  - {prfx_code: EU, prfx_regionid: x}\n  - {prfx_code: eu}\n');
      await all();
      w.write(REGION, 'table: [a\nb: c');
      await w.run('hook validate', event(REGION));
      await all();
      w.write(REGION, '- a\n');
      await all();
      fs.writeFileSync(path.join(w.model, REGION), Buffer.from([0x6b, 0xff, 0xfe]));
      await all();
    },
  },
];
