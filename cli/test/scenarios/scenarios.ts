/** What both versions run: a model, an environment, and a list of commands with changes in between. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ACCOUNT, CHOICES, CUSTOMER, META, ORDER } from '../support.ts';
import type { DomainName } from '../support.ts';
import { DATA_SCENARIOS } from './data.ts';
import { PLUGIN_SCENARIOS } from './plugins.ts';
import type { FakeDataverse, Fault } from './server.ts';

const SUBSCRIPTION = {
  id: 'sub-1', name: 'Sub 1', tenantId: 'tenant-1', isDefault: true, state: 'Enabled', user: { name: 'dev@contoso.com' },
};
const OTHER = { ...SUBSCRIPTION, id: 'sub-0', name: 'Sub 0', tenantId: 'tenant-0', user: { name: 'me@other.com' } };

/** Where a scenario runs. */
export interface World {
  /** Folder of the project; the model is in dataverse/<domain>. */
  root: string;
  model: string;
  server: FakeDataverse;
  env: Record<string, string>;
  /** Runs a command. The words are the arguments after `dvac`; `<model>`, `<plan>` and `<url>` are replaced. */
  run: (command: string, input?: string) => Promise<void>;
  /** plan, then apply of the saved plan. */
  planAndApply: () => Promise<void>;
  edit: (file: string, before: string, after: string) => void;
  write: (file: string, text: string) => void;
  /** Answers given instead of the real ones from now on. */
  fail: (...faults: Fault[]) => void;
  az: (setup: { accounts: unknown[]; fail?: string[] }) => void;
  /** Makes the fake `pac` fail. */
  pac: (fail: 'signed-out' | 'other-tenant' | 'exit' | 'message') => void;
}

export interface Scenario {
  name: string;
  /** `metadata` by default. */
  domain?: DomainName;
  /** The environment already holds the samples. */
  applied?: boolean;
  run: (w: World) => Promise<void>;
}

const PLAN = 'metadata plan <model>';
const APPLY = 'metadata apply <model> --plan-file <plan>';

const edit = (w: World, file: string, changes: [string, string][]): void => {
  for (const [before, after] of changes) w.edit(file, before, after);
};

/** Drops the header that names the tool: the plan holds a hash of the file. */
const withoutComments = (w: World, file: string): void => {
  const target = path.join(w.model, file);
  fs.writeFileSync(target, fs.readFileSync(target, 'utf8').replace(/^#.*\r?\n/gm, ''));
};

/** Every column type, with and without its options. */
const WIDE = `key: prfx_crm_Wide
label: Wide "é" 😀
ownership: org
table_type: elastic
auditing: true
columns:
  prfx_Name: {label: Name, type: text, primary: true, required_level: recommended, description: The name}
  prfx_Text: {label: Text, type: text}
  prfx_Url: {label: Url, type: url, searchable: false, auditing: false}
  prfx_Email: {label: Email, type: email, max_length: 50}
  prfx_Phone: {label: Phone, type: phone, required: true}
  prfx_Notes: {label: Notes, type: multiline}
  prfx_Int: {label: Int, type: integer}
  prfx_Range: {label: Range, type: integer, min: -5, max: 5}
  prfx_Dec: {label: Dec, type: decimal}
  prfx_Dec2: {label: Dec2, type: decimal, min: 0.5, max: 1000000000, precision: 4}
  prfx_Money: {label: Money, type: money}
  prfx_Money2: {label: Money2, type: money, precision_source: fixed, precision: 3, min: 0, max: 10}
  prfx_Flag: {label: Flag, type: boolean, default: true, true_label: "On", false_label: "Off"}
  prfx_Date: {label: Date, type: date}
  prfx_Moment: {label: Moment, type: datetime}
  prfx_Fixed: {label: Fixed, type: datetime, behavior: timezoneindependent, display: date}
  prfx_One: {label: One, type: choice, choice: prfx_crm_choice_Industry, default: 100000002}
  prfx_Many: {label: Many, type: multichoice, choice: prfx_crm_choice_Industry}
  prfx_File: {label: File, type: file}
  prfx_Photo: {label: Photo, type: image, max_size_kb: 5000}
  prfx_Logo: {label: Logo, type: image, primary_image: true}
  prfx_Number: {label: Number, type: autonumber, format: "N-{SEQNUM:3}", max_length: 30}
  prfx_ParentId: {label: Parent, type: lookup, target: prfx_crm_Customer, cascade: parental}
  prfx_AccountId: {label: Account, type: lookup, target: account, cascade: {delete: removelink}, description: An account}
  prfx_Fx2: {label: Fx2, type: formula, result_type: decimal, formula: "=prfx_fx1 * 2 // twice", precision: 1}
  prfx_Fx1: {label: Fx1, type: formula, result_type: decimal, formula: "prfx_dec  +\\n prfx_dec2"}
  prfx_FxDate: {label: FxDate, type: formula, result_type: datetime, behavior: dateonly, formula: Today()}
  prfx_FxText: {label: FxText, type: formula, result_type: text, formula: "prfx_text & \\"  é\\""}
  prfx_FxFlag: {label: FxFlag, type: formula, result_type: boolean, formula: "prfx_int > 0"}
keys:
  - {schema_name: prfx_crm_wide_key, columns: [prfx_Number, prfx_Email]}
`;

const RELATIONSHIPS = 'relationships.dv.metadata.yaml';
const DELETES: [string, string] = ['locale: en', 'deletion: solution\nlocale: en'];

/** Drops what the samples put between two lines, the second one kept. */
function cut(w: World, file: string, from: string, to: string): void {
  const text = fs.readFileSync(path.join(w.model, file), 'utf8');
  const start = text.indexOf(from);
  const end = to ? text.indexOf(to, start) : text.length;
  if (start < 0 || end < 0) throw new Error(`${file} doesn't hold ${from} … ${to}`);
  w.write(file, text.slice(0, start) + text.slice(end));
}

const FRENCH: [string, string] = ['locale: en', 'locale: en\nlanguages: [1033, 1036]'];

const METADATA: readonly Scenario[] = [
  {
    name: 'create everything, then nothing to do',
    run: async (w) => {
      await w.planAndApply();
      await w.planAndApply();
      await w.run(`${PLAN} --json`);
      await w.run(`${PLAN} --detailed-exitcode --out out/other.json`);
    },
  },
  {
    name: 'every column type',
    run: async (w) => {
      w.write('tables/prfx_crm_Wide.dv.metadata.yaml', WIDE);
      await w.run(`${PLAN} --detailed-exitcode`);
      await w.run(APPLY);
      await w.planAndApply();
    },
  },
  {
    name: 'every update',
    applied: true,
    run: async (w) => {
      w.write('tables/prfx_crm_Wide.dv.metadata.yaml', WIDE);
      await w.planAndApply();
      edit(w, 'tables/prfx_crm_Wide.dv.metadata.yaml', [
        ['label: Wide', 'label_plural: Wides\nlabel: Wider'],
        ['auditing: true', 'auditing: false\ndescription: A wide table'],
        ['required_level: recommended, description: The name', 'required: true, description: The full name'],
        ['{label: Text, type: text}', '{label: Texts, type: text, max_length: 300, required: true}'],
        ['searchable: false, auditing: false', 'searchable: true, auditing: true'],
        ['min: -5, max: 5', 'min: -50, max: 50'],
        ['max: 1000000000, precision: 4', 'max: 1.0e+7, precision: 1'],
        ['{label: Money, type: money}', '{label: Money, type: money, precision_source: pricing}'],
        ['precision_source: fixed, precision: 3', 'precision_source: fixed, precision: 2'],
        ['default: true, true_label: "On"', 'default: false, true_label: "Yes!"'],
        ['{label: Moment, type: datetime}', '{label: Moment, type: datetime, behavior: timezoneindependent}'],
        ['display: date', 'display: datetime'],
        ['default: 100000002', 'default: 100000001'],
        ['max_size_kb: 5000', 'max_size_kb: 5000, primary_image: true'],
        ['type: image, primary_image: true', 'type: image'],
        ['N-{SEQNUM:3}', 'M-{SEQNUM:4}'],
        ['cascade: parental', 'cascade: {delete: restrict, share: active, reparent: userowned}'],
        ['prfx_dec  +', 'prfx_dec  -'],
      ]);
      edit(w, CHOICES, [
        ['label: Industry Choice', 'label: Industries'],
        ['Lifecycle of a customer order.', 'Lifecycle.'],
        ['label: Technology', 'label: Tech'],
        ['      - {value: 100000003, label: Manufacturing}', '      - {value: 100000009, label: Space}'],
      ]);
      await w.planAndApply();
      await w.run(PLAN);
    },
  },
  {
    name: 'local Choices, status reasons, targets and colors',
    applied: true,
    run: async (w) => {
      edit(w, ACCOUNT, [
        ['label: Email, color: "#1B8ED4"', 'label: Mail, color: "#000000"'],
        ['      - {value: 100000001, label: Phone}\n', '      - {value: 100000001, label: Phone}\n      - {value: 100000002, label: Chat, color: "#37B400"}\n'],
      ]);
      w.write(ACCOUNT, `${fs.readFileSync(path.join(w.model, ACCOUNT), 'utf8')}
  prfx_TopicCodes: {label: Topics, type: multichoice, options: [{value: 100000000, label: A}, {value: 100000001, label: B}]}
  prfx_OwnerRefId: {label: Owner Ref, type: lookup, target: prfx_crm_Customer, cascade: referential}

status_reasons:
  - {value: 1, label: In progress, state: active}
  - {value: 100000005, label: Frozen, state: inactive, color: "#E81123"}
keys:
  - {schema_name: prfx_account_key, columns: [prfx_LoyaltyTier]}
`);
      edit(w, CHOICES, [['label: Draft,     color: "#9EA6B3"', 'label: Draft,     color: "#9EA6B4"']]);
      edit(w, ORDER, [
        ['target: [Account, prfx_crm_Customer]', 'target: [Account, {table: prfx_crm_Customer, cascade: restrict}, {table: prfx_crm_Order, cascade: {delete: all}}]'],
        ['label: On Hold, state: active', 'label: Waiting, state: active'],
      ]);
      await w.planAndApply();
      await w.run(PLAN);
      await w.run('metadata doc <model>');
      w.edit(ORDER, 'target: prfx_crm_Customer', 'target: [prfx_crm_Customer, account]');
      w.edit(ORDER, 'label: Waiting, state: active', 'label: Waiting, state: inactive');
      w.edit(ACCOUNT, 'key: Account', 'key: Absent');
      fs.renameSync(path.join(w.model, ACCOUNT), path.join(w.model, 'tables/Absent.dv.metadata.yaml'));
      await w.run(PLAN);
    },
  },
  {
    name: 'blocked changes',
    applied: true,
    run: async (w) => {
      edit(w, ORDER, [
        ['ownership: user', 'ownership: org'],
        ['target: prfx_crm_Customer', 'target: account'],
        ['choice: prfx_crm_choice_OrderStatus', 'choice: prfx_crm_choice_Industry'],
        ['max_size_kb: 10240', 'max_size_kb: 20480'],
        ['result_type: decimal', 'result_type: integer'],
        ['    precision: 2\n    description: Amount', '    description: Amount'],
        ['label: Amount\n', 'label: Net\n'],
      ]);
      edit(w, CUSTOMER, [
        ['type: integer', 'type: decimal'], ['columns: [prfx_customernumber]', 'columns: [prfx_name, prfx_website]'],
      ]);
      await w.run(PLAN);
      await w.run(APPLY);
      await w.run(`${PLAN} --detailed-exitcode`);
    },
  },
  {
    name: 'what the model no longer declares is deleted',
    applied: true,
    run: async (w) => {
      const { server } = w;
      cut(w, ORDER, '  prfx_CustomerId:', '  prfx_StatusCode:');
      cut(w, ORDER, '  prfx_Amount:', '  prfx_OrderedOn:');
      cut(w, ORDER, 'status_reasons:', '');
      cut(w, ACCOUNT, '      - {value: 100000001', '');
      cut(w, CHOICES, '  prfx_crm_choice_Industry:', '  prfx_crm_choice_OrderStatus:');
      cut(w, CUSTOMER, '  prfx_IndustryCode:', '  prfx_Notes:');
      cut(w, CUSTOMER, '  prfx_CustomerNumber:', '');
      edit(w, CHOICES, [['      - {value: 100000003, label: Cancelled, color: "#E81123"}\n', '']]);
      // Each comes with a column that Dataverse adds, and deletes with it.
      for (const [type, SchemaName] of [['Money', 'prfx_Price'], ['Image', 'prfx_Photo']]) {
        server.addColumn(server.table('prfx_crm_order'), { '@odata.type': `#Microsoft.Dynamics.CRM.${type}AttributeMetadata`, SchemaName });
      }
      server.state.counts = { 'prfx_crm_orders.prfx_customerid': 12, 'prfx_crm_orders.prfx_amount': 0, prfx_crm_customers: 5000 };
      await w.run(PLAN); // deletes nothing by default
      w.edit(META, ...DELETES);
      await w.planAndApply();
      await w.run(PLAN);
      // A table goes with the lookups to it.
      fs.rmSync(path.join(w.model, CUSTOMER));
      w.edit(ORDER, 'target: [Account, prfx_crm_Customer]', 'target: Account');
      await w.planAndApply();
    },
  },
  {
    name: 'tables linked together, and the last columns of a standard one, are deleted',
    applied: true,
    run: async (w) => {
      w.write(ACCOUNT, 'key: Account\nexisting: true\ncolumns: {}\n');
      for (const file of [CUSTOMER, ORDER]) fs.rmSync(path.join(w.model, file));
      w.write(RELATIONSHIPS, 'relationships: {}\n');
      w.write(CHOICES, 'choices: {}\n');
      await w.run(PLAN); // an empty table is refused when nothing is deleted
      w.edit(META, ...DELETES);
      await w.planAndApply();
      await w.run(PLAN);
    },
  },
  {
    name: 'what a delete never touches, and what blocks it',
    applied: true,
    run: async (w) => {
      const { server } = w;
      const text = { '@odata.type': '#Microsoft.Dynamics.CRM.StringAttributeMetadata' };
      const order = server.table('prfx_crm_order');
      const account = server.table('account');
      const used = server.addColumn(order, { ...text, SchemaName: 'prfx_Used' });
      server.addColumn(order, { ...text, SchemaName: 'prfx_Free' });
      server.addColumn(order, { ...text, SchemaName: 'prfx_Total', SourceType: 2 });
      server.addColumn(order, { ...text, SchemaName: 'prfx_Area', FormatName: { Value: 'TextArea' } });
      server.addColumn(order, { ...text, SchemaName: 'other_Column' });
      server.addColumn(order, { ...text, SchemaName: 'prfx_Shipped', IsManaged: true });
      server.addColumn(account, { ...text, SchemaName: 'prfx_Elsewhere' });
      server.addColumn(account, { ...text, SchemaName: 'msdyn_Column', IsManaged: true });
      order.Keys.push({ SchemaName: 'prfx_crm_order_free_key', KeyAttributes: ['prfx_free'], MetadataId: 'key-1' });
      const table = (name: string, extra: object): void => {
        const LogicalName = `prfx_crm_${name}`;
        const primary = { ...structuredClone(order.Attributes.find((a: { LogicalName: string }) => a.LogicalName === 'prfx_ordernumber')), MetadataId: `${name}-primary` };
        server.state.tables.push({
          ...structuredClone(order), LogicalName, MetadataId: `table-${name}`, EntitySetName: `${LogicalName}s`, PrimaryIdAttribute: `${LogicalName}id`,
          Attributes: [primary], Keys: [], Relationships: [], ...extra,
        });
      };
      table('linked', {});
      table('elsewhere', {});
      table('gone', {});
      const relate = (SchemaName: string, first: string, second: string, extra = {}): void => { server.relate({
        SchemaName, IntersectEntityName: SchemaName, Entity1LogicalName: first, Entity2LogicalName: second, MetadataId: `n-${SchemaName}`, ...extra,
      }); };
      relate('other_linked_order', 'prfx_crm_linked', 'prfx_crm_order'); // without the prefix: it keeps its table
      relate('prfx_managed', 'prfx_crm_order', 'account', { IsManaged: true });
      relate('msdyn_managed', 'prfx_crm_order', 'account', { IsManaged: true });
      relate('prfx_gone_order', 'prfx_crm_gone', 'prfx_crm_order');
      for (const name of ['linked', 'gone']) server.state.components.push({ objectid: `table-${name}`, componenttype: 1, rootcomponentbehavior: 0 });
      server.state.users = {
        [used.MetadataId]: [
          { type: 60, id: 'form-1', name: 'Order main form' }, { type: 29, id: 'flow-1' }, { type: 999, id: 'x' },
          { type: 1, id: order.MetadataId, internal: true },
        ],
      };
      server.state.counts = { 'prfx_crm_orders.prfx_free': 3, 'prfx_crm_orders.prfx_used': 1, prfx_crm_gones: 0 };
      w.edit(META, ...DELETES);
      await w.run(PLAN);
      await w.run(APPLY);
      server.state.users = {};
      await w.run(PLAN);
      server.state.counts = { ...server.state.counts, prfx_crm_gones: 1 };
      await w.run(APPLY); // the table was empty when the plan was approved
      await w.planAndApply();
    },
  },
  {
    name: 'many-to-many relationships',
    run: async (w) => {
      const { server } = w;
      await w.planAndApply();
      await w.run(PLAN);
      w.edit(RELATIONSHIPS, '    searchable: false\n', '    searchable: true\n');
      const link = server.state.relationships.find((r) => r.SchemaName === 'prfx_crm_Order_Account');
      server.state.components = server.state.components.map((c) => (c.componenttype === 1 ? { ...c, rootcomponentbehavior: 1 } : c))
        .filter((c) => c.objectid !== link?.MetadataId);
      await w.planAndApply();
      w.edit(RELATIONSHIPS, 'intersect: prfx_crm_partnership', 'intersect: prfx_crm_partners');
      w.edit(RELATIONSHIPS, '[prfx_crm_Order, Account]', '[Account, prfx_crm_Customer]');
      await w.run(PLAN); // fixed at creation
      w.write(RELATIONSHIPS, 'relationships: {}\n');
      server.state.counts = { prfx_crm_partnershipset: 4 };
      await w.run(PLAN);
      w.edit(META, ...DELETES);
      await w.planAndApply();
    },
  },
  {
    name: 'a key with other columns, and an error in the middle of the deletes',
    applied: true,
    run: async (w) => {
      w.edit(CUSTOMER, 'columns: [prfx_customernumber]', 'columns: [prfx_customernumber, prfx_contactemail]');
      await w.run(PLAN);
      w.edit(META, ...DELETES);
      await w.planAndApply();
      cut(w, CUSTOMER, '  prfx_Notes:', '  prfx_FoundedOn:');
      cut(w, CUSTOMER, 'keys:', '');
      await w.run(PLAN);
      w.fail({ method: 'DELETE', path: '/Attributes(', times: 1, code: '0x8004f01f' });
      await w.run(APPLY);
      await w.planAndApply();
    },
  },
  {
    name: 'components that are only on the server, or outside the solution',
    applied: true,
    run: async (w) => {
      const { server } = w;
      const text = { '@odata.type': '#Microsoft.Dynamics.CRM.StringAttributeMetadata' };
      const order = server.table('prfx_crm_order');
      server.addColumn(order, { ...text, SchemaName: 'prfx_Legacy' });
      server.addColumn(order, { ...text, SchemaName: 'prfx_Total', SourceType: 2 });
      server.addColumn(order, { ...text, SchemaName: 'other_Column' });
      order.Keys.push({ SchemaName: 'prfx_Old_Key', KeyAttributes: ['prfx_b', 'prfx_a'] });
      server.choice('prfx_crm_choice_industry').Options.push({ Value: 7, Label: { LocalizedLabels: [{ Label: 'Seven', LanguageCode: 1033 }] } });
      server.state.tables.push({ ...structuredClone(order), LogicalName: 'prfx_crm_old' });
      server.state.choices.push({ ...server.choice('prfx_crm_choice_industry'), Name: 'prfx_crm_choice_old' });
      server.relate({ SchemaName: 'prfx_order_account', IntersectEntityName: 'prfx_order_account', MetadataId: 'n-1', Entity1LogicalName: 'prfx_crm_order', Entity2LogicalName: 'account' });
      server.options({ EntityLogicalName: 'prfx_crm_order', AttributeLogicalName: 'statuscode' }).push({ Value: 100000009, State: 1, Label: { LocalizedLabels: [{ Label: 'Lost', LanguageCode: 1033 }] } });
      server.state.components = server.state.components.slice(1, 4);
      await w.planAndApply();
      await w.run(PLAN);
    },
  },
  {
    name: 'stale plans',
    applied: true,
    run: async (w) => {
      w.edit(ORDER, 'label: Amount\n', 'label: Net\n');
      await w.run(PLAN);
      w.edit(ORDER, 'label: Net\n', 'label: Gross\n');
      await w.run(APPLY);
      await w.run(PLAN);
      w.server.column('prfx_crm_order', 'prfx_amount').DisplayName.LocalizedLabels[0].Label = 'Changed by hand';
      await w.run(APPLY);
      w.write('../../.dvac/metadata/plan.json', '{"plan_version": 1}');
      await w.run(APPLY);
    },
  },
  {
    name: 'an error in the middle of an apply',
    run: async (w) => {
      await w.run(PLAN);
      w.fail({ method: 'POST', path: "LogicalName='prfx_crm_customer')/Attributes", times: 1, code: '0x80044153' });
      await w.run(APPLY);
      await w.planAndApply();
    },
  },
  {
    name: 'an error while publishing',
    run: async (w) => {
      await w.run(PLAN);
      w.fail({ path: 'PublishXml', status: 500, body: '<html>Bad gateway</html>' });
      await w.run(APPLY);
    },
  },
  {
    name: 'an environment that ignores a change',
    applied: true,
    run: async (w) => {
      w.edit(ORDER, 'label: Amount\n', 'label: Net\n');
      await w.run(PLAN);
      w.fail({ method: 'PUT', path: 'Attributes(', ignore: true });
      await w.run(APPLY);
    },
  },
  {
    name: 'a formula that Dataverse rejects',
    applied: true,
    run: async (w) => {
      w.edit(ORDER, 'prfx_amount * 1.2)', 'prfx_amount * 1.5)');
      await w.run(PLAN);
      w.fail({ method: 'PUT', path: 'Attributes(', ignore: true });
      await w.run(APPLY);
    },
  },
  {
    name: 'rate limits and locks',
    run: async (w) => {
      w.fail(
        { path: 'solutions', status: 429, times: 2, headers: { 'Retry-After': '3' }, code: '0x80072322' },
        { path: 'GlobalOptionSetDefinitions', times: 1, code: '0x80040216' },
        { path: 'RetrieveProvisionedLanguages', times: 1, body: '{"error": {"message": "Cannot start another customization"}}' },
      );
      await w.run(PLAN);
      w.fail({ method: 'POST', path: 'GlobalOptionSetDefinitions', times: 1, status: 503, code: '0x80060891' });
      await w.run(APPLY);
      w.fail({ path: 'solutions', times: 6, status: 429, code: '0x80072321' });
      await w.run(PLAN);
    },
  },
  {
    name: 'waits asked as a decimal, a past date or nonsense',
    run: async (w) => {
      for (const value of ['2.5', 'Wed, 21 Oct 2015 07:28:00 GMT', 'soon']) {
        w.fail({ path: 'solutions', status: 429, headers: { 'Retry-After': value }, code: '0x80072322' });
        await w.run(PLAN);
      }
    },
  },
  {
    name: 'redirects',
    run: async (w) => {
      const to = (location: string): Fault => ({ path: 'solutions', status: 302, headers: { Location: location }, body: 'moved' });
      w.fail(to(`${w.server.url}/api/data/v9.2/solutions?moved`));
      await w.run(PLAN);
      // Another host: the token is not sent there.
      w.fail(to(w.server.url.replace('localhost', '127.0.0.1')));
      await w.run(PLAN);
      w.fail({ ...to(w.server.url), method: 'POST', path: 'GlobalOptionSetDefinitions' });
      await w.run(APPLY);
    },
  },
  {
    name: 'files that cannot be read',
    run: async (w) => {
      await w.run('metadata validate absent');
      await w.run(APPLY);
      for (const text of ['', '{', '[]']) {
        fs.mkdirSync(path.join(w.root, '.dvac/metadata'), { recursive: true });
        w.write('../../.dvac/metadata/plan.json', text);
        await w.run(APPLY);
      }
      w.write(ORDER, 'key: prfx_crm_Order\ncolumns: [a]\n');
      await w.run('metadata validate <model>');
      w.write(ORDER, 'key: [a\nb: c');
      for (const command of ['validate', 'plan', 'doctor', 'doc']) await w.run(`metadata ${command} <model>`);
      fs.writeFileSync(path.join(w.root, 'dataverse', 'metadata', ORDER), Buffer.from([0x6b, 0xff, 0xfe]));
      await w.run('metadata validate <model>');
    },
  },
  {
    name: 'errors of the Web API',
    run: async (w) => {
      w.fail({ path: 'EntityDefinitions', status: 403, code: '0x80040220' });
      await w.run(PLAN);
      w.fail({ path: 'solutions', status: 502, body: 'not json' });
      await w.run(PLAN);
      w.fail({ path: 'solutions', status: 500, body: '{"error": {}}' });
      await w.run(PLAN);
      w.fail({ path: 'solutions', status: 404, code: '0x80060888' });
      await w.run(PLAN);
      w.fail({ path: 'solutions', status: 200, body: '<!DOCTYPE html><html><head><title>Sign in to your account</title></head></html>' });
      await w.run(PLAN);
      w.fail({ path: 'solutions', status: 503, body: '<html><title>Service unavailable</title></html>' });
      await w.run(PLAN);
    },
  },
  {
    name: 'an account the environment refuses',
    run: async (w) => {
      const elsewhere = 'Bearer authorization_uri=https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/oauth2/authorize';
      w.fail({ path: 'solutions', status: 401, headers: { 'WWW-Authenticate': elsewhere }, body: '' });
      await w.run(PLAN);
      w.fail({ path: 'solutions', status: 403, code: '0x80072560' });
      await w.run(PLAN);
      w.fail({ path: 'WhoAmI', status: 401, body: '' });
      await w.run('metadata doctor <model>');
    },
  },
  {
    name: 'solution guards',
    run: async (w) => {
      w.server.state.managed = true;
      await w.run(PLAN);
      await w.run('metadata doctor <model>');
      w.server.state.hasSolution = false;
      await w.run(PLAN);
    },
  },
  {
    name: 'environment guards and sources',
    applied: true,
    run: async (w) => {
      const { url } = w.server;
      await w.run(`${PLAN} --env-url <url>`);
      await w.run(`${PLAN} --env-url <url> --stage uat`);
      await w.run(`${PLAN} --env-url http://localhost --stage dev`);
      w.edit(ORDER, 'label: Amount\n', 'label: Net\n');
      await w.run(`${PLAN} --env-url <url>/ --stage DEV --tenant tenant-1`);
      await w.run(`${APPLY} --env-url <url>/ --stage DEV --tenant tenant-1`);
      w.write('../../.env.prod', `ENVIRONMENT_STAGE=prod\nDATAVERSE_URL=${url.toUpperCase()}/\n`);
      await w.run(PLAN);
      await w.run('metadata doctor');
      fs.rmSync(path.join(w.root, '.env.prod'));
      w.write('../../.env.dev', 'ENVIRONMENT_STAGE=test\n');
      await w.run(PLAN);
      w.env.DATAVERSE_URL = url;
      await w.run(PLAN);
      w.env.ENVIRONMENT_STAGE = 'dev';
      await w.run(PLAN);
      delete w.env.DATAVERSE_URL;
      delete w.env.ENVIRONMENT_STAGE;
      fs.rmSync(path.join(w.root, '.env.dev'));
      await w.run(PLAN);
      w.write('../../.env.sandbox', `ENVIRONMENT_STAGE=sandbox\nDATAVERSE_URL=${url}\n`);
      await w.run(`${PLAN} --stage sandbox`);
      await w.run('metadata doctor <model> --stage sandbox --min-cli 1.0.0');
      await w.run('metadata doctor <model> --stage sandbox --min-cli 99.0.0');
    },
  },
  {
    name: 'az sessions',
    applied: true,
    run: async (w) => {
      w.write('../../.env.dev', `export ENVIRONMENT_STAGE="dev"\nDATAVERSE_URL='${w.server.url}' # dev\nTENANT_ID=TENANT-1\n`);
      await w.run('metadata doctor <model>');
      w.az({ accounts: [OTHER, { ...SUBSCRIPTION, isDefault: false }] });
      await w.run('metadata doctor <model>');
      await w.run(PLAN);
      w.az({ accounts: [OTHER, { ...SUBSCRIPTION, isDefault: false }], fail: ['--subscription'] });
      await w.run(PLAN);
      w.az({ accounts: [OTHER, { ...SUBSCRIPTION, isDefault: false }], fail: ['--subscription', '--tenant'] });
      await w.run(PLAN);
      w.az({ accounts: [OTHER], fail: ['show'] });
      await w.run('metadata doctor <model>');
    },
  },
  {
    name: 'languages',
    applied: true,
    run: async (w) => {
      w.edit(META, ...FRENCH);
      edit(w, ORDER, [
        ['label: Amount\n', 'label: {1033: Amount, 1036: Montant}\n'],
        ['label: Priority Order', "label: {'1033': Priority, 1036: Prioritaire}\n    true_label: {1033: Urgent, 1036: Urgent}"],
      ]);
      await w.run(PLAN);
      await w.run('metadata doctor <model>');
      w.server.state.languages = [1033, 1036];
      await w.planAndApply();
      await w.run('metadata doctor <model>');
    },
  },
  {
    name: 'language codes of 4 and 5 digits',
    applied: true,
    run: async (w) => {
      w.server.state.languages = [1033, 10249];
      w.edit(META, 'locale: en', 'locale: en\nlanguages: [1033, 10249]');
      w.edit(ORDER, 'label: Amount\n', 'label: {1033: Net, 10249: Net (Belize)}\n');
      await w.planAndApply();
    },
  },
  {
    name: 'irreversible and destructive changes',
    run: async (w) => {
      w.edit(ORDER, 'ownership: user', 'ownership: org');
      w.edit(ORDER, 'cascade: restrict', 'cascade: parental');
      await w.run(PLAN);
    },
  },
  {
    name: 'models that are not valid',
    run: async (w) => {
      await w.run('metadata validate <model>');
      w.edit(META, ...FRENCH);
      await w.run(`metadata validate <model>/${ORDER}`);
      w.edit(ORDER, 'type: decimal', 'type: text');
      await w.run('metadata validate <model>');
      await w.run(PLAN);
      await w.run('metadata doc <model>');
      await w.run('metadata validate .');
      await w.run('metadata plan .');
      await w.run('metadata doc .');
    },
  },
  {
    name: 'diagram',
    run: async (w) => {
      await w.run('metadata doc <model>');
      await w.run('metadata doc <model> --out docs/model.md');
      await w.run('metadata doc <model> --out docs/model.md --check');
      w.edit(ORDER, 'label: Amount\n', 'label: Net\n');
      await w.run('metadata doc <model> --out docs/model.md --check');
      await w.run('metadata doc <model> --check');
      await w.run('metadata doc <model> --format mermaid --no-columns --tables prfx_crm_order,nope');
      await w.run('metadata doc <model> --format=mermaid --no-col --tables prfx_crm_order --lang 1036');
    },
  },
  {
    name: 'hook',
    run: async (w) => {
      const event = (file: string): string => JSON.stringify({ tool_input: { file_path: path.join(w.root, 'dataverse', 'metadata', file) } });
      await w.run('hook validate', event(ORDER));
      await w.run('hook validate', event('README.md'));
      await w.run('hook validate', event('tables/absent.dv.metadata.yaml'));
      await w.run('hook validate', '{"tool_input": null}');
      await w.run('hook validate', 'nothing');
      w.edit(META, ...FRENCH);
      await w.run('hook validate', event(ORDER));
      w.edit(ORDER, 'type: decimal', 'type: text');
      await w.run('hook validate', event(ORDER));
      w.write(ORDER, 'key: [a\nb: c');
      await w.run('hook validate', event(ORDER));
    },
  },
];

const ROLES = (command: string): string => `security ${command} <model>`;
const APPLY_ROLES = `${ROLES('apply')} --plan-file <plan>`;
const CLERK = 'roles/order-clerk.dv.security.yaml';
const MANAGER = 'roles/order-manager.dv.security.yaml';

const SECURITY: readonly Omit<Scenario, 'domain'>[] = [
  {
    name: 'create the roles, then nothing to do',
    run: async (w) => {
      await w.run(ROLES('doctor'));
      await w.planAndApply();
      await w.planAndApply();
      await w.run(`${ROLES('plan')} --json`);
      await w.run(`${ROLES('plan')} --detailed-exitcode --out out/other.json`);
    },
  },
  {
    name: 'grant, change levels, revoke and update',
    applied: true,
    run: async (w) => {
      edit(w, CLERK, [
        ['description: Creates', 'description: Opens "é"'],
        ['member_inheritance: direct_and_team', 'member_inheritance: team_only'],
        ['    create: user\n', '    create: none\n    delete: user\n    assign: parent_child\n'],
        ['    write: user', '    write: organization'],
        ['prvExportToExcel: organization', 'prvactonbehalf: business_unit'],
      ]);
      edit(w, MANAGER, [['name: Order Manager', 'name: order MANAGER'], ['  prvBulkDelete: organization\n', '']]);
      w.write('roles/empty.dv.security.yaml', 'name: Empty\n');
      w.server.state.components = w.server.state.components.filter((c) => c.objectid !== w.server.role('Order Manager').roleid);
      await w.run(`${ROLES('plan')} --detailed-exitcode`);
      await w.run(APPLY_ROLES);
      await w.planAndApply();
    },
  },
  {
    name: 'blocked roles and privileges',
    applied: true,
    run: async (w) => {
      const { server } = w;
      edit(w, CLERK, [
        ['  account:', '  currency:\n    read: user\n    assign: organization\n  absent:\n    read: organization\n  account:'],
        ['prvExportToExcel: organization', 'prvExportToExcel: user\n  prvNope: user\n  prvReadprfx_crm_Order: user'],
      ]);
      server.role('Order Manager').ismanaged = true;
      w.write('roles/twin.dv.security.yaml', 'name: Twin\n');
      w.write('roles/locked.dv.security.yaml', 'name: Locked\ndescription: A\n');
      const role = server.role('Order Clerk');
      server.state.roles.push(
        { ...role, roleid: 't1', name: 'Twin' }, { ...role, roleid: 't2', name: 'twin ' },
        { ...role, roleid: 'l1', name: 'Locked', iscustomizable: { Value: false } },
        { ...role, roleid: 'c1', name: 'Order Clerk', _businessunitid_value: 'child' },
      );
      await w.run(ROLES('plan'));
      await w.run(APPLY_ROLES);
      await w.run(`${ROLES('plan')} --detailed-exitcode`);
    },
  },
  {
    name: 'what the environment holds in other forms',
    applied: true,
    run: async (w) => {
      const { server } = w;
      const role = server.role('Order Clerk');
      const [first, second, third] = role.Privileges;
      delete first.PrivilegeName;
      first.Depth = 0;
      second.Depth = 3;
      third.Depth = 'RecordFilter';
      role.Privileges.push({ ...second, PrivilegeId: 'x', RecordFilterId: '11111111-1111-1111-1111-111111111111', PrivilegeName: 'prvReadLimited' });
      role.description = null;
      for (let i = 0; i < 9; i++) {
        server.state.roles.push({ ...role, roleid: `u${i}`, name: `Unmanaged ${i}` });
        server.state.components.push({ objectid: `U${i}`, componenttype: 20 });
      }
      await w.planAndApply();
    },
  },
  {
    name: 'stale plans',
    applied: true,
    run: async (w) => {
      w.edit(CLERK, 'write: user', 'write: organization');
      await w.run(ROLES('plan'));
      w.edit(CLERK, 'write: organization', 'write: business_unit');
      await w.run(APPLY_ROLES);
      await w.run(ROLES('plan'));
      w.server.role('Order Clerk').Privileges.pop();
      await w.run(APPLY_ROLES);
      w.write('../../.dvac/security/plan.json', '{"plan_version": 0}');
      await w.run(APPLY_ROLES);
      fs.rmSync(path.join(w.root, '.dvac/security'), { recursive: true });
      await w.run(APPLY_ROLES);
    },
  },
  {
    name: 'errors in the middle of an apply',
    run: async (w) => {
      await w.run(ROLES('plan'));
      w.fail({ method: 'POST', path: 'ReplacePrivilegesRole', code: '0x80040220', status: 403 });
      await w.run(APPLY_ROLES);
      await w.run(ROLES('plan'));
      w.fail({ method: 'POST', path: 'AddPrivilegesRole', ignore: true });
      await w.run(APPLY_ROLES);
      await w.run(ROLES('plan'));
      w.fail({ method: 'POST', path: 'roles', ignore: true });
      await w.run(APPLY_ROLES);
      await w.planAndApply();
    },
  },
  {
    name: 'limits, guards and Web API errors',
    run: async (w) => {
      w.fail({ path: 'roles', status: 429, headers: { 'Retry-After': '3' }, code: '0x80072322' });
      await w.run(ROLES('plan'));
      w.fail({ path: 'businessunits', body: '{"value": []}', status: 200, times: 2 });
      await w.run(ROLES('plan'));
      await w.run(ROLES('doctor'));
      w.fail({ path: 'EntityDefinitions', status: 403, code: '0x80040220' });
      await w.run(ROLES('plan'));
      await w.run(`${ROLES('plan')} --env-url <url> --stage uat`);
      w.server.state.managed = true;
      await w.run(ROLES('plan'));
      await w.run(ROLES('doctor'));
      w.server.state.hasSolution = false;
      await w.run(ROLES('plan'));
      await w.run('security doctor');
    },
  },
  {
    name: 'adopt',
    applied: true,
    run: async (w) => {
      await w.run(`${ROLES('export')} order-clerk`);
      await w.run(`${ROLES('export')} Clerk`);
      const { server } = w;
      const role = server.role('Order Clerk');
      const held = { PrivilegeId: 'p-unknown', Depth: 'Deep' };
      server.state.roles.push(
        { ...role, roleid: 'a1', name: 'Clerk', description: 'Reads: "all"\n#1', isinherited: 0, Privileges: role.Privileges.toReversed() },
        { ...role, roleid: 'a2', name: 'Bare é', description: null, isinherited: null, Privileges: [] },
        { ...role, roleid: 'a3', name: 'Twin' }, { ...role, roleid: 'a4', name: 'TWIN' },
        { ...role, roleid: 'a5', name: 'Odd', Privileges: [held] },
      );
      for (const [name, file] of [['clerk', 'roles/clerk'], ['Twin', ''], ['Odd', '']] as const) {
        await w.run(`${ROLES('export')} ${name} --env-url <url> --stage dev`);
        if (file) withoutComments(w, `${file}.dv.security.yaml`);
      }
      await w.run(`${ROLES('export')} Clerk`);
      await w.run(`${ROLES('export')} Odd --out <model>/${CLERK}`);
      await w.run('security export . Odd');
      await w.run(ROLES('plan'));
    },
  },
  {
    name: 'documentation',
    run: async (w) => {
      await w.run(ROLES('doc'));
      await w.run(`${ROLES('doc')} --out docs/roles.md`);
      await w.run(`${ROLES('doc')} --out docs/roles.md --check`);
      w.edit(CLERK, 'write: user', 'write: parent_child');
      await w.run(`${ROLES('doc')} --out docs/roles.md --check`);
      await w.run(`${ROLES('doc')} --check`);
      await w.run(`security doc <model>/${CLERK} --tables prfx_crm_ORDER,nope --roles order-clerk`);
      await w.run(`${ROLES('doc')} --tables account`);
      await w.run('security doc .');
      await w.run('security doc absent');
      w.write(CLERK, 'name: Clerk (A&B) é_1 - x\ndescription: |\n  a | b\n  c\n');
      await w.run(ROLES('doc'));
    },
  },
  {
    name: 'models that are not valid, and the hook',
    run: async (w) => {
      const event = (file: string): string => JSON.stringify({ tool_input: { path: path.join(w.model, file) } });
      await w.run('hook validate', event(CLERK));
      await w.run('hook validate', event('roles/absent.dv.security.yaml'));
      w.edit(CLERK, 'read: business_unit', 'read: everyone');
      await w.run('hook validate', event(CLERK));
      for (const command of ['validate', 'plan', 'doctor', 'doc', 'export']) {
        await w.run(command === 'export' ? `${ROLES(command)} x` : ROLES(command));
      }
      await w.run(`security validate <model>/${MANAGER}`);
      w.write(CLERK, 'name: [a\nb: c');
      await w.run('hook validate', event(CLERK));
      for (const command of ['validate', 'plan', 'doctor', 'doc']) await w.run(ROLES(command));
      await w.run('security validate .');
      await w.run('security plan .');
      fs.rmSync(path.join(w.model, 'roles'), { recursive: true });
      for (const command of ['validate', 'plan', 'doc']) await w.run(ROLES(command));
      fs.copyFileSync(path.join(w.model, '_meta.dv.security.yaml'), path.join(w.root, 'alone.dv.security.yaml'));
      await w.run('security validate alone.dv.security.yaml');
    },
  },
];

/** Every scenario; those of security are named after it. */
export const SCENARIOS: readonly Scenario[] = [
  ...METADATA, ...SECURITY.map((s): Scenario => ({ ...s, name: `security: ${s.name}`, domain: 'security' })),
  ...PLUGIN_SCENARIOS.map((s): Scenario => ({ ...s, name: `plugins: ${s.name}`, domain: 'plugins' })),
  ...DATA_SCENARIOS.map((s): Scenario => ({ ...s, name: `data: ${s.name}`, domain: 'data' })),
];

export const DEFAULT_ACCOUNTS = { accounts: [SUBSCRIPTION] };
