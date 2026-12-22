/** A small stateful Dataverse: the part of the metadata Web API that dvac uses, over HTTPS. */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as https from 'node:https';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';

 
type Row = Record<string, any>;

export interface Logged {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** An answer given instead of the real one, `times` times. */
export interface Fault {
  method?: string;
  path: string;
  times?: number;
  status?: number;
  headers?: Record<string, string>;
  /** An error code (JSON error body), or the raw body. */
  code?: string;
  body?: string;
  /** Answers 204 without doing the change. */
  ignore?: boolean;
}

interface State {
  nextId: number;
  managed: boolean;
  hasSolution: boolean;
  languages: number[];
  components: { objectid: string; componenttype: number }[];
  choices: Row[];
  tables: Row[];
}

const TYPE_NAMES: Row = {
  StringAttributeMetadata: 'StringType', MemoAttributeMetadata: 'MemoType', IntegerAttributeMetadata: 'IntegerType',
  DecimalAttributeMetadata: 'DecimalType', MoneyAttributeMetadata: 'MoneyType',
  BooleanAttributeMetadata: 'BooleanType', DateTimeAttributeMetadata: 'DateTimeType',
  PicklistAttributeMetadata: 'PicklistType', MultiSelectPicklistAttributeMetadata: 'MultiSelectPicklistType',
  LookupAttributeMetadata: 'LookupType', FileAttributeMetadata: 'FileType', ImageAttributeMetadata: 'ImageType',
};
const PAGE = 7;

const emptyState = (): State => ({
  nextId: 1, managed: false, hasSolution: true, languages: [1033], components: [], choices: [], tables: [],
});

const isLabel = (v: any): boolean => Array.isArray(v?.LocalizedLabels);

/** Labels are merged by language, everything else is replaced. */
function update(target: Row, body: Row): void {
  for (const [field, value] of Object.entries(body)) {
    if (isLabel(value) && isLabel(target[field])) {
      const labels = new Map([...target[field].LocalizedLabels, ...value.LocalizedLabels].map((l: Row) => [l.LanguageCode, l]));
      target[field] = { ...value, LocalizedLabels: [...labels.values()] };
    } else target[field] = value;
  }
}

export class FakeDataverse {
  state = emptyState();
  faults: Fault[] = [];
  log: Logged[] = [];
  url = '';
  private readonly server: https.Server;
  readonly certificate: string;

  constructor(folder: string) {
    const [key, cert, config] = ['key.pem', 'cert.pem', 'openssl.cnf'].map((f) => path.join(folder, f)) as [string, string, string];
    fs.writeFileSync(config, '[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=localhost\n[v3]\n' +
      'subjectAltName=DNS:localhost\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,digitalSignature,keyCertSign\n' +
      'subjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid:always\n');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-keyout', key, '-out', cert, '-config', config], { stdio: 'pipe' });
    this.certificate = cert;
    this.server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        this.log.push({ method: request.method ?? '', url: request.url ?? '', headers: request.headers, body });
        const answer = this.answer(request.method ?? '', decodeURIComponent((request.url ?? '').replace('/api/data/v9.2/', '')), body);
        response.writeHead(answer.status, { 'Content-Type': 'application/json; odata.metadata=minimal', ...answer.headers });
        response.end(answer.body);
      });
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, 'localhost', resolve));
    this.url = `https://localhost:${(this.server.address() as AddressInfo).port}`;
  }

  stop(): void {
    this.server.close();
    this.server.closeAllConnections();
  }

  reset(state: State | null): void {
    this.state = state ? structuredClone(state) : emptyState();
    this.faults = [];
    this.log = [];
  }

  // -- state ----------------------------------------------------------------
  private id(): string {
    return `00000000-0000-0000-0000-${String(this.state.nextId++).padStart(12, '0')}`;
  }

  table(name: string): Row {
    const table = this.state.tables.find((t) => t.LogicalName === name.toLowerCase());
    if (!table) throw new Missing(`table ${name}`);
    return table;
  }

  column(table: string, name: string): Row {
    const column = this.table(table).Attributes.find((a: Row) => a.LogicalName === name.toLowerCase());
    if (!column) throw new Missing(`column ${name}`);
    return column;
  }

  choice(name: string): Row {
    const choice = this.state.choices.find((c) => c.Name === name || c.MetadataId === name);
    if (!choice) throw new Missing(`choice ${name}`);
    return choice;
  }

  addColumn(table: Row, body: Row): Row {
    const type = String(body['@odata.type'] ?? '').split('.').at(-1) ?? '';
    const row: Row = {
      SourceType: 0, IsAuditEnabled: { Value: true, CanBeChanged: true, ManagedPropertyLogicalName: 'canmodifyauditsettings' },
      IsValidForAdvancedFind: { Value: true, CanBeChanged: true }, Description: { LocalizedLabels: [] }, AttributeOf: null,
      AutoNumberFormat: null, ...body, MetadataId: this.id(), LogicalName: String(body.SchemaName).toLowerCase(),
      AttributeType: type.replace('AttributeMetadata', ''), AttributeTypeName: { Value: TYPE_NAMES[type] }, IsCustomAttribute: true,
    };
    if (row.IsPrimaryImage) row.IsPrimaryImage = false; // ignored on create
    const bound = /\((.*)\)/.exec(row['GlobalOptionSet@odata.bind'] ?? '')?.[1];
    if (bound) row.GlobalOptionSet = { Name: this.choice(bound).Name };
    delete row['GlobalOptionSet@odata.bind'];
    table.Attributes.push(row);
    return row;
  }

  // -- requests -------------------------------------------------------------
  private answer(method: string, target: string, body: string): { status: number; headers?: Row; body: string } {
    const fault = this.faults.find((f) => (f.method ?? method) === method && target.includes(f.path) && (f.times ?? 1) > 0);
    if (fault) {
      fault.times = (fault.times ?? 1) - 1;
      if (fault.ignore) return { status: 204, body: '' };
      const error = JSON.stringify({ error: { code: fault.code, message: `fault on ${fault.path}` } });
      return { status: fault.status ?? 400, headers: fault.headers ?? {}, body: fault.body ?? error };
    }
    try {
      if (method === 'GET') return { status: 200, body: JSON.stringify(this.read(target)) };
      const id = method === 'POST' ? this.create(target, JSON.parse(body)) : this.change(target, JSON.parse(body));
      return { status: 204, headers: id ? { 'OData-EntityId': `${this.url}/api/data/v9.2/${target}(${id})` } : {}, body: '' };
    } catch (error) {
      if (!(error instanceof Missing)) throw error;
      return { status: 404, body: JSON.stringify({ error: { code: '0x80060888', message: `Could not find ${error.message}` } }) };
    }
  }

  private read(target: string): unknown {
    const { state } = this;
    const [resource = '', query = ''] = target.split('?');
    const one = (row: Row): Row => ({ '@odata.context': `${this.url}/api/data/v9.2/$metadata#${resource}`, ...row });
    const many = (rows: Row[]): Row => {
      const skip = Number(/\$skiptoken=(\d+)/.exec(query)?.[1] ?? 0);
      const more = skip + PAGE < rows.length;
      const next = `${this.url}/api/data/v9.2/${encodeURI(resource)}?$skiptoken=${skip + PAGE}`;
      return one({ value: rows.slice(skip, skip + PAGE), ...(more ? { '@odata.nextLink': next } : {}) });
    };
    if (resource === 'WhoAmI') return one({ UserId: 'user-1' });
    if (resource === 'RetrieveProvisionedLanguages()') return one({ RetrieveProvisionedLanguages: state.languages });
    if (resource === 'solutions') return many(state.hasSolution ? [{ solutionid: 'sol-1', ismanaged: state.managed }] : []);
    if (resource === 'solutioncomponents') return many(state.components);
    if (resource === 'GlobalOptionSetDefinitions') return many(state.choices);
    if (resource === 'EntityDefinitions') return many(state.tables.map(({ Attributes: _a, Keys: _k, Relationships: _r, ...t }) => t));
    let m = /^GlobalOptionSetDefinitions\((?:Name='(.*)'|(.*))\)$/.exec(resource);
    if (m) return one(this.choice(m[1] ?? m[2] ?? ''));
    m = /^RelationshipDefinitions\(SchemaName='(.*)'\)/.exec(resource);
    if (m) {
      const found = state.tables.flatMap((t) => t.Relationships).find((r: Row) => r.SchemaName === m?.[1]);
      if (!found) throw new Missing('relationship');
      return one(found);
    }
    m = /^EntityDefinitions\(LogicalName='(.*?)'\)(?:\/(\w+)(?:\(LogicalName='(.*?)'\))?(?:\/Microsoft\.Dynamics\.CRM\.(\w+))?)?$/.exec(resource);
    if (!m) throw new Missing(resource);
    const [, name = '', part, column, type] = m;
    const { Attributes, Keys, Relationships, ...table } = this.table(name);
    if (!part) return one(table);
    if (part === 'Keys') return many(Keys);
    if (part === 'ManyToOneRelationships') return many(Relationships);
    if (column) {
      // Options are a navigation property: only returned when they are expanded.
      const { OptionSet: _o, GlobalOptionSet: _g, ...row } = this.column(name, column);
      return one(row);
    }
    return many(type ? Attributes.filter((a: Row) => a.AttributeTypeName.Value === TYPE_NAMES[type]) : Attributes);
  }

  private create(target: string, body: Row): string | null {
    const { state } = this;
    const add = (type: number, row: Row): string => {
      state.components.push({ objectid: row.MetadataId, componenttype: type });
      return row.MetadataId;
    };
    if (target === 'GlobalOptionSetDefinitions') {
      const row = { ...body, Name: body.Name.toLowerCase(), MetadataId: this.id() };
      state.choices.push(row);
      return add(9, row);
    }
    if (target === 'EntityDefinitions') {
      const { Attributes, ...rest } = body;
      const row: Row = {
        TableType: 'Standard', ...rest, LogicalName: body.SchemaName.toLowerCase(), MetadataId: this.id(), Attributes: [], Keys: [],
        Relationships: [], PrimaryNameAttribute: Attributes[0].SchemaName.toLowerCase(),
      };
      row.Attributes.push({
        LogicalName: 'createdon', MetadataId: this.id(), AttributeType: 'DateTime', AttributeTypeName: { Value: 'DateTimeType' },
        IsCustomAttribute: false, SourceType: null, DisplayName: { LocalizedLabels: [] },
      });
      for (const a of Attributes) this.addColumn(row, a);
      state.tables.push(row);
      return add(1, row);
    }
    if (target === 'RelationshipDefinitions') {
      const table = this.table(body.ReferencingEntity);
      const { Lookup, ...rest } = body;
      this.addColumn(table, { ...Lookup, Targets: [body.ReferencedEntity] });
      const row = { ...rest, MetadataId: this.id(), ReferencingAttribute: Lookup.SchemaName.toLowerCase() };
      table.Relationships.push(row);
      return row.MetadataId;
    }
    if (target === 'AddSolutionComponent') {
      state.components.push({ objectid: body.ComponentId, componenttype: body.ComponentType });
      return null;
    }
    if (target === 'InsertOptionValue') {
      this.choice(body.OptionSetName).Options.push({ Value: body.Value, Label: body.Label });
      return null;
    }
    if (target === 'UpdateOptionValue') {
      if (body.OptionSetName) update(this.choice(body.OptionSetName).Options.find((o: Row) => o.Value === body.Value), { Label: body.Label });
      else {
        const { OptionSet } = this.column(body.EntityLogicalName, body.AttributeLogicalName);
        update(body.Value ? OptionSet.TrueOption : OptionSet.FalseOption, { Label: body.Label });
      }
      return null;
    }
    if (target === 'PublishXml') return null;
    const m = /^EntityDefinitions\(LogicalName='(.*?)'\)\/(Attributes|Keys)$/.exec(target);
    if (!m) throw new Missing(target);
    const table = this.table(m[1] ?? '');
    if (m[2] === 'Attributes') return this.addColumn(table, body).MetadataId;
    const row = { ...body, MetadataId: this.id(), LogicalName: body.SchemaName.toLowerCase() };
    table.Keys.push(row);
    return row.MetadataId;
  }

  private change(target: string, body: Row): null {
    const id = /\(([^()]*)\)$/.exec(target)?.[1];
    const { tables, choices } = this.state;
    const all = [...choices, ...tables, ...tables.flatMap((t) => [...t.Attributes, ...t.Relationships])];
    const row = all.find((r) => r.MetadataId === id);
    if (!row) throw new Missing(target);
    update(row, body);
    return null;
  }
}

class Missing extends Error {}
