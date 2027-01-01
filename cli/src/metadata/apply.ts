/** Executes the actions of a plan through the Web API. */
import type { Api } from '../core/api.ts';
import { SOLUTION_HEADER, odataText } from '../core/api.ts';
import { OperationError } from '../core/errors.ts';
import type { Json } from '../core/json.ts';
import {
  elements, entries, equal, get, has, isDict, item, lower, setItem, sortText, str, toFloat, toInt, truthy,
} from '../core/python.ts';
import type { Dict, Value } from '../core/python.ts';
import { cascadeApiKey, cascadeToApi, cascadeValueToApi } from './cascade.ts';
import type { Action } from './diff.ts';
import { normaliseFormula } from './formula.ts';
import {
  BOOL_LABELS, COMPONENT, STRING_TYPES, desiredColumn, effectiveType, isExisting, localized, lookupTargets, modelLanguages, modelLcid,
  prefixes, relatedTables, requiredLevel, solutionName,
} from './model.ts';
import type { Model } from './model.ts';
import { SOURCE_FORMULA } from './server.ts';

/** Model type → Web API metadata type. */
const ODATA_TYPE: Record<string, string> = {
  text: 'StringAttributeMetadata', email: 'StringAttributeMetadata', url: 'StringAttributeMetadata',
  phone: 'StringAttributeMetadata', autonumber: 'StringAttributeMetadata', multiline: 'MemoAttributeMetadata',
  integer: 'IntegerAttributeMetadata', decimal: 'DecimalAttributeMetadata', money: 'MoneyAttributeMetadata',
  boolean: 'BooleanAttributeMetadata', date: 'DateTimeAttributeMetadata', datetime: 'DateTimeAttributeMetadata',
  choice: 'PicklistAttributeMetadata', multichoice: 'MultiSelectPicklistAttributeMetadata',
  lookup: 'LookupAttributeMetadata', file: 'FileAttributeMetadata', image: 'ImageAttributeMetadata',
};
const REQUIRED_TO_API: Record<string, string> = {
  none: 'None', recommended: 'Recommended', required: 'ApplicationRequired',
};
const BEHAVIOR_TO_API: Record<string, string> = {
  userlocal: 'UserLocal', dateonly: 'DateOnly', timezoneindependent: 'TimeZoneIndependent',
};
const STRING_FORMAT_TO_API: Record<string, string> = {
  text: 'Text', email: 'Email', url: 'Url', phone: 'Phone', autonumber: 'Text',
};
const PRECISION_SOURCE_TO_API: Record<string, number> = { fixed: 0, pricing: 1, currency: 2 };
/** Labels stored on the options of a boolean column, by option value. */
const BOOL_OPTION_VALUE: Record<string, number> = { true_label: 1, false_label: 0 };

/** Seconds between the reads that wait for a formula to be accepted. */
const FORMULA_WAITS = [2, 4, 8, 15, 30];

const CRM = 'Microsoft.Dynamics.CRM';
type Body = { [key: string]: Json };

function translate<T>(names: Record<string, T>, value: Value): T {
  const found = Object.hasOwn(names, str(value)) ? names[str(value)] : undefined;
  if (found === undefined) throw new OperationError(`unknown value '${str(value)}'`);
  return found;
}

/** String (base language) or {LCID: text} → Label. Languages not sent are kept (MergeLabels). */
export function makeLabel(value: Value, lcid: number): Body {
  const texts: [Value, Value][] = isDict(value) ? [...value] : [[lcid, value]];
  return {
    '@odata.type': `${CRM}.Label`,
    LocalizedLabels: texts.map(([l, text]) => ({
      '@odata.type': `${CRM}.LocalizedLabel`, Label: text, LanguageCode: toInt(l),
    })),
  };
}

const boolProperty = (value: Value): Body => ({ Value: truthy(value), CanBeChanged: true });

/** `{**(body.get(name) or {}), "Value": value}` */
function setProperty(body: Dict, name: string, value: Value): void {
  const current = get(body, name);
  body.set(name, new Map(truthy(current) ? (current as Dict) : []).set('Value', value));
}

const MANY_TO_MANY = `${CRM}.ManyToManyRelationshipMetadata`;
const tablePath = (table: string): string => `EntityDefinitions(LogicalName=${odataText(table.toLowerCase())})`;

export type ApplyApi = Pick<Api, 'request' | 'requestId' | 'get' | 'getOrNull' | 'sleep'>;

export class Applier {
  private readonly api: ApplyApi;
  private readonly choices: Map<string, [string, Value]>;
  private readonly tables: Map<string, Dict>;
  private readonly lcid: number;
  private readonly languages: number[];
  private readonly solution: string;
  private readonly prefix: string;
  private readonly relationships: Map<string, [string, Value]>;
  readonly touchedTables = new Set<string>();
  readonly touchedChoices = new Set<string>();
  /** Whether the changes made so far were published before the first delete. */
  private publishedForDeletes = false;
  /** Ids of the Choices created in this run, by lowercase name. */
  private readonly createdChoices = new Map<string, string>();

  constructor(api: ApplyApi, model: Model) {
    this.api = api;
    this.choices = new Map([...model.choices].map(([name, spec]) => [lower(name), [str(name), spec]]));
    this.tables = new Map(model.tables.map((t) => [lower(item(t, 'key')), t]));
    this.relationships = new Map([...model.relationships ?? []].map(([name, spec]) => [lower(name), [str(name), spec]]));
    this.lcid = modelLcid(model.meta);
    this.languages = modelLanguages(model.meta);
    this.solution = solutionName(model.meta);
    [this.prefix] = prefixes(model.meta);
  }

  // -- requests -------------------------------------------------------------
  private async post(path: string, body: Body): Promise<void> {
    await this.api.request('POST', path, body, { headers: { [SOLUTION_HEADER]: this.solution } });
  }

  /** An action takes the solution in its body, not in the header. */
  private async call(action: string, body: Body): Promise<void> {
    await this.api.request('POST', action, body);
  }

  private async put(path: string, body: Dict): Promise<void> {
    const sent = new Map([...body].filter(([k]) => !str(k).startsWith('@odata.context')));
    await this.api.request('PUT', path, sent, {
      headers: { 'MSCRM.MergeLabels': 'true', [SOLUTION_HEADER]: this.solution },
    });
  }

  /** `alone`: a table without what it holds (its other columns, forms, views…). */
  private addComponent(id: string, type: number, alone = false): Promise<void> {
    return this.call('AddSolutionComponent', {
      ComponentId: id, ComponentType: type, SolutionUniqueName: this.solution, AddRequiredComponents: false,
      DoNotIncludeSubcomponents: alone,
    });
  }

  private label(value: Value): Body {
    return makeLabel(value, this.lcid);
  }

  async choiceId(name: string): Promise<string> {
    const created = this.createdChoices.get(name.toLowerCase());
    if (created) return created; // just created in this run: avoids a read-after-write 404
    // Dataverse stores global Choice names in lowercase, and Name='…' lookups are case-sensitive.
    const row = await this.api.get(`GlobalOptionSetDefinitions(Name=${odataText(name.toLowerCase())})?$select=MetadataId`);
    return str(item(row, 'MetadataId'));
  }

  private table(name: string | undefined): Dict {
    const table = this.tables.get((name ?? '').toLowerCase());
    if (!table) throw new OperationError(`table ${name ?? ''} is not in the model`);
    return table;
  }

  private choice(name: string): [string, Value] {
    const choice = this.choices.get(name.toLowerCase());
    if (!choice) throw new OperationError(`Choice ${name} is not in the model`);
    return choice;
  }

  private column(table: string | undefined, name: string): Value {
    const found = entries(get(this.table(table), 'columns')).find(([n]) => lower(n) === name.toLowerCase());
    if (!found) throw new OperationError(`column ${table ?? ''}.${name} is not in the model`);
    return found[1];
  }

  // -- payloads -------------------------------------------------------------
  /** The description is optional: absent from the payload when the model has none. */
  private describe(payload: Body, spec: Value): void {
    if (truthy(get(spec, 'description'))) payload.Description = this.label(get(spec, 'description'));
  }

  async attributePayload(name: string, col: Value): Promise<Body> {
    let type = str(effectiveType(col));
    if (type === 'datetime' && get(col, 'behavior') === 'dateonly') type = 'date';
    const p: Body = {
      '@odata.type': `${CRM}.${translate(ODATA_TYPE, type)}`,
      SchemaName: name,
      DisplayName: this.label(item(col, 'label')),
      RequiredLevel: { Value: translate(REQUIRED_TO_API, requiredLevel(col)) },
    };
    this.describe(p, col);
    if (has(col, 'auditing')) p.IsAuditEnabled = boolProperty(get(col, 'auditing'));
    if (has(col, 'searchable')) p.IsValidForAdvancedFind = boolProperty(get(col, 'searchable'));
    if (STRING_TYPES.includes(type)) {
      p.MaxLength = get(col, 'max_length', type === 'text' || type === 'url' ? 200 : 100);
      p.FormatName = { Value: translate(STRING_FORMAT_TO_API, type) };
      if (type === 'autonumber') p.AutoNumberFormat = item(col, 'format');
    } else if (type === 'multiline') {
      p.MaxLength = get(col, 'max_length', 4000);
      p.Format = 'Text';
    } else if (type === 'integer') {
      p.Format = 'None';
      p.MinValue = toInt(get(col, 'min', -2147483648));
      p.MaxValue = toInt(get(col, 'max', 2147483647));
    } else if (type === 'decimal' || type === 'money') {
      const decimal = type === 'decimal';
      p.Precision = get(col, 'precision', 2);
      p.MinValue = toFloat(get(col, 'min', decimal ? -100000000000 : 0));
      p.MaxValue = toFloat(get(col, 'max', decimal ? 100000000000 : 1000000000));
      if (!decimal) p.PrecisionSource = translate(PRECISION_SOURCE_TO_API, get(col, 'precision_source', 'currency'));
    } else if (type === 'boolean') {
      p.DefaultValue = truthy(get(col, 'default'));
      p.OptionSet = {
        '@odata.type': `${CRM}.BooleanOptionSetMetadata`,
        TrueOption: { Value: 1, Label: this.label(this.booleanLabels(col, 'true_label', 0)) },
        FalseOption: { Value: 0, Label: this.label(this.booleanLabels(col, 'false_label', 1)) },
        IsGlobal: false,
      };
    } else if (type === 'date' || type === 'datetime') {
      const behavior = type === 'date' ? 'dateonly' : get(col, 'behavior', 'userlocal');
      const dateOnly = behavior === 'dateonly' || get(col, 'display') === 'date';
      p.Format = dateOnly ? 'DateOnly' : 'DateAndTime';
      p.DateTimeBehavior = { Value: translate(BEHAVIOR_TO_API, behavior) };
      p.ImeMode = 'Inactive';
    } else if (type === 'choice' || type === 'multichoice') {
      if (has(col, 'options')) {
        p.OptionSet = {
          '@odata.type': `${CRM}.OptionSetMetadata`, OptionSetType: 'Picklist', IsGlobal: false, Options: this.options(item(col, 'options')),
        };
      } else {
        // The global Choice is bound by MetadataId.
        p['GlobalOptionSet@odata.bind'] = `GlobalOptionSetDefinitions(${await this.choiceId(str(item(col, 'choice')))})`;
      }
      if (type === 'choice' && get(col, 'default') !== null) p.DefaultFormValue = toInt(get(col, 'default'));
    } else if (type === 'file' || type === 'image') {
      if (has(col, 'max_size_kb')) p.MaxSizeInKB = get(col, 'max_size_kb');
      else if (type === 'file') p.MaxSizeInKB = 32768;
      if (type === 'image') p.IsPrimaryImage = truthy(get(col, 'primary_image'));
    }
    if (get(col, 'type') === 'formula') {
      // Dataverse computes the value from FormulaDefinition.
      delete p.RequiredLevel;
      delete p.DefaultValue;
      delete p.DefaultFormValue;
      p.SourceType = SOURCE_FORMULA;
      p.FormulaDefinition = normaliseFormula(item(col, 'formula'));
    }
    return p;
  }

  /** Default yes/no labels in every language of the model, replaced by those of the column. */
  private booleanLabels(col: Value, field: string, side: 0 | 1): Dict {
    const labels: Dict = new Map(this.languages.map((l) => [l, (BOOL_LABELS[l] ?? ['Yes', 'No'])[side]]));
    for (const [l, text] of localized(get(col, field), this.lcid) ?? []) setItem(labels, l, text);
    return labels;
  }

  // -- Choices --------------------------------------------------------------
  private options(options: Value): Body[] {
    return elements(options).map((o) => ({
      Value: item(o, 'value'),
      Label: this.label(item(o, 'label')),
      Color: truthy(get(o, 'color')) ? get(o, 'color') : undefined,
    }));
  }

  /** What holds the option: a global Choice, or the column of a local one (statuscode included). */
  private optionOwner(a: Action): { fields: Body; options: () => Value; touch: () => void } {
    const { choice } = a;
    if (choice !== undefined) {
      return {
        fields: { OptionSetName: choice.toLowerCase() }, options: () => item(this.choice(choice)[1], 'options'),
        touch: () => this.touchedChoices.add(choice),
      };
    }
    const table = a.table ?? '';
    return {
      fields: { EntityLogicalName: table.toLowerCase(), AttributeLogicalName: (a.column ?? 'statuscode').toLowerCase() },
      options: () => (a.column === undefined ? get(this.table(table), 'status_reasons') : item(this.column(table, a.column), 'options')),
      touch: () => this.touchedTables.add(table.toLowerCase()),
    };
  }

  private async createChoice(a: Action): Promise<void> {
    const [name, spec] = this.choice(a.name);
    // The solution header attaches the new Choice to the solution. The id of the response is
    // kept to bind columns later in this run.
    const id = await this.api.requestId(
      'POST',
      'GlobalOptionSetDefinitions',
      {
        '@odata.type': `${CRM}.OptionSetMetadata`,
        Name: name,
        OptionSetType: 'Picklist',
        IsGlobal: true,
        DisplayName: this.label(item(spec, 'label')),
        Description: this.label(get(spec, 'description', item(spec, 'label'))),
        Options: this.options(item(spec, 'options')),
      },
      { headers: { [SOLUTION_HEADER]: this.solution } },
    );
    if (id) this.createdChoices.set(name.toLowerCase(), id);
    this.touchedChoices.add(name);
  }

  private async updateChoice(a: Action): Promise<void> {
    const [name, spec] = this.choice(a.name);
    const id = await this.choiceId(name);
    if (a.solution_component) return this.addComponent(id, a.solution_component);
    const body = (await this.api.get(`GlobalOptionSetDefinitions(${id})`)) as Dict;
    body.delete('Options');
    const changes = a.changes ?? {};
    if (changes.label) body.set('DisplayName', this.dict(item(spec, 'label')));
    if (changes.description) body.set('Description', this.dict(item(spec, 'description')));
    await this.put(`GlobalOptionSetDefinitions(${id})`, body);
    this.touchedChoices.add(name);
  }

  /** Creates an option of a Choice, or a status reason, which belongs to a status. */
  private async createOption(a: Action): Promise<void> {
    const { fields, touch } = this.optionOwner(a);
    const status = a.kind === 'status';
    await this.call(status ? 'InsertStatusValue' : 'InsertOptionValue', {
      ...fields, Value: a.value, Label: this.label(a.label ?? null), Color: a.color, ...(status ? { StateCode: a.state } : {}),
      SolutionUniqueName: this.solution,
    });
    touch();
  }

  private async updateOption(a: Action): Promise<void> {
    const { fields, options, touch } = this.optionOwner(a);
    // The label is always sent: the action replaces what it is given.
    const option = elements(options()).find((o) => equal(item(o, 'value'), a.value));
    const color = newValue(a, 'color');
    await this.call('UpdateOptionValue', {
      ...fields, Value: a.value, Label: this.label(a.changes?.label ? newValue(a, 'label') : get(option, 'label')),
      Color: truthy(color) ? color : undefined, MergeLabels: true, SolutionUniqueName: this.solution,
    });
    touch();
  }

  // -- tables ---------------------------------------------------------------
  private async createTable(a: Action): Promise<void> {
    const t = this.table(a.name);
    const key = str(item(t, 'key'));
    const [name, col] = entries(get(t, 'columns')).find(([, c]) => truthy(get(c, 'primary'))) ?? ['', new Map()];
    const primary: Body = {
      '@odata.type': `${CRM}.StringAttributeMetadata`,
      SchemaName: name,
      DisplayName: this.label(item(col, 'label')),
      RequiredLevel: { Value: translate(REQUIRED_TO_API, requiredLevel(col)) },
      MaxLength: get(col, 'max_length', 100),
      FormatName: { Value: 'Text' },
      IsPrimaryName: true,
    };
    if (item(col, 'type') === 'autonumber') primary.AutoNumberFormat = item(col, 'format');
    this.describe(primary, col);
    const label = item(t, 'label');
    const plural = truthy(get(t, 'label_plural'))
      ? get(t, 'label_plural')
      : new Map([...(localized(label, this.lcid) ?? [])].map(([l, text]): [Value, Value] => [l, `${str(text)}s`]));
    const type = get(t, 'table_type', 'standard');
    const body: Body = {
      '@odata.type': `${CRM}.EntityMetadata`,
      SchemaName: key,
      DisplayName: this.label(label),
      DisplayCollectionName: this.label(plural),
      Description: this.label(get(t, 'description', label)),
      OwnershipType: get(t, 'ownership') === 'org' ? 'OrganizationOwned' : 'UserOwned',
      IsActivity: type === 'activity',
      HasActivities: false,
      HasNotes: true,
      IsAuditEnabled: boolProperty(get(t, 'auditing', false)),
      Attributes: [primary],
    };
    if (type === 'elastic') body.TableType = 'Elastic';
    await this.post('EntityDefinitions', body);
    this.touchedTables.add(key.toLowerCase());
  }

  private async updateTable(a: Action): Promise<void> {
    const t = this.table(a.name);
    const key = str(item(t, 'key'));
    if (a.solution_component) {
      const row = await this.api.get(`${tablePath(key)}?$select=MetadataId`);
      return this.addComponent(str(item(row, 'MetadataId')), a.solution_component, isExisting(t));
    }
    const body = (await this.api.get(tablePath(key))) as Dict;
    const changes = a.changes ?? {};
    if (changes.label) body.set('DisplayName', this.dict(item(t, 'label')));
    if (changes.label_plural) body.set('DisplayCollectionName', this.dict(item(t, 'label_plural')));
    if (changes.description) body.set('Description', this.dict(item(t, 'description')));
    if (changes.auditing) setProperty(body, 'IsAuditEnabled', newValue(a, 'auditing'));
    await this.put(`EntityDefinitions(${str(item(body, 'MetadataId'))})`, body);
    this.touchedTables.add(key.toLowerCase());
  }

  // -- columns --------------------------------------------------------------
  private async createColumn(a: Action): Promise<void> {
    const table = a.table ?? '';
    const spec = this.column(table, a.name);
    await this.post(`${tablePath(table)}/Attributes`, await this.attributePayload(a.name, spec));
    if (truthy(get(spec, 'primary_image'))) {
      // IsPrimaryImage is ignored on create when the table already has an image column.
      await this.updateColumn({ ...a, type: 'image', changes: { primary_image: [false, true] } });
    }
    this.touchedTables.add(table.toLowerCase());
  }

  /** Adds a column to the solution, with the relationships of a lookup. */
  private async addColumn(a: Action): Promise<void> {
    const table = a.table ?? '';
    const name = a.name.toLowerCase();
    const row = await this.api.get(`${tablePath(table)}/Attributes(LogicalName=${odataText(name)})?$select=MetadataId`);
    await this.addComponent(str(item(row, 'MetadataId')), COMPONENT.column);
    if (a.kind !== 'lookup') return;
    const found = await this.api.get(
      `${tablePath(table)}/ManyToOneRelationships?$select=MetadataId&$filter=ReferencingAttribute eq ${odataText(name)}`,
    );
    for (const r of elements(get(found, 'value'))) await this.addComponent(str(item(r, 'MetadataId')), COMPONENT.relationship);
  }

  private async updateColumn(a: Action): Promise<void> {
    const table = a.table ?? '';
    const type = `${CRM}.${translate(ODATA_TYPE, a.type ?? null)}`;
    const body = (await this.api.get(
      `${tablePath(table)}/Attributes(LogicalName=${odataText(a.name.toLowerCase())})/${type}`,
    )) as Dict;
    body.set('@odata.type', type);
    let write = false;
    for (const field of Object.keys(a.changes ?? {})) {
      const value = newValue(a, field);
      if (Object.hasOwn(BOOL_OPTION_VALUE, field)) {
        // Option labels are not part of the column definition.
        await this.call('UpdateOptionValue', {
          EntityLogicalName: table.toLowerCase(), AttributeLogicalName: a.name.toLowerCase(),
          Value: BOOL_OPTION_VALUE[field], Label: this.label(value), MergeLabels: true,
          SolutionUniqueName: this.solution,
        });
      } else {
        write = true;
        this.setColumnField(body, field, value, a.type ?? null);
      }
    }
    if (write) await this.put(`${tablePath(table)}/Attributes(${str(item(body, 'MetadataId'))})`, body);
    this.touchedTables.add(table.toLowerCase());
  }

  private setColumnField(body: Dict, field: string, value: Value, type: Value): void {
    switch (field) {
      case 'formula': body.set('FormulaDefinition', value); break;
      case 'label': body.set('DisplayName', this.dict(value)); break;
      case 'description': body.set('Description', this.dict(value)); break;
      case 'required_level': setProperty(body, 'RequiredLevel', translate(REQUIRED_TO_API, value)); break;
      case 'auditing': setProperty(body, 'IsAuditEnabled', value); break;
      case 'searchable': setProperty(body, 'IsValidForAdvancedFind', value); break;
      case 'max_length': body.set('MaxLength', value); break;
      case 'min': body.set('MinValue', value); break;
      case 'max': body.set('MaxValue', value); break;
      case 'precision': body.set('Precision', value); break;
      case 'precision_source': body.set('PrecisionSource', translate(PRECISION_SOURCE_TO_API, value)); break;
      case 'display': body.set('Format', value === 'date' ? 'DateOnly' : 'DateAndTime'); break;
      case 'primary_image': body.set('IsPrimaryImage', true); break;
      case 'format': body.set('AutoNumberFormat', value); break;
      case 'default': body.set(type === 'boolean' ? 'DefaultValue' : 'DefaultFormValue', value); break;
      case 'behavior':
        body.set('DateTimeBehavior', new Map([['Value', translate(BEHAVIOR_TO_API, value)]]));
        if (value === 'dateonly') body.set('Format', 'DateOnly');
    }
  }

  // -- formula columns ------------------------------------------------------
  private async createFormula(a: Action): Promise<void> {
    await this.createColumn(a);
    await this.awaitFormula(a);
  }

  private async updateFormula(a: Action): Promise<void> {
    await this.updateColumn(a);
    await this.awaitFormula(a);
  }

  /** Dataverse validates a formula after the write returns: the column is read again until the
   * stored definition matches the model. */
  private async awaitFormula(a: Action): Promise<void> {
    const table = a.table ?? '';
    const spec = this.column(table, a.name);
    const want = normaliseFormula(item(spec, 'formula'));
    const path =
      `${tablePath(table)}/Attributes(LogicalName=${odataText(a.name.toLowerCase())})/` +
      `${CRM}.${translate(ODATA_TYPE, item(desiredColumn(spec), 'result_type'))}` +
      '?$select=LogicalName,SourceType,FormulaDefinition';
    let seen = 'column not readable yet';
    for (const wait of [0, ...FORMULA_WAITS]) {
      await this.api.sleep(wait);
      const attribute = await this.api.getOrNull(path);
      if (attribute === null) continue;
      const got = normaliseFormula(get(attribute, 'FormulaDefinition'));
      if (get(attribute, 'SourceType') === SOURCE_FORMULA && got === want) return;
      seen = `SourceType ${str(get(attribute, 'SourceType'))}, FormulaDefinition "${got}"`;
    }
    throw new OperationError(
      `formula column ${table}.${a.name} was not accepted by Dataverse — expected "${want}", found ${seen}. ` +
        'Check the formula (column names, result type) in the maker portal.',
    );
  }

  // -- lookups and keys -----------------------------------------------------
  /** Deterministic, always publisher-prefixed. `target`: for one of the relationships of a polymorphic lookup. */
  private relationshipName(table: string, column: string, target?: string): string {
    const owned = table.toLowerCase().startsWith(`${this.prefix}_`) ? table : `${this.prefix}_${table}`;
    return [owned, column.slice(column.indexOf('_') + 1), ...(target === undefined ? [] : [target])].join('_');
  }

  private relationship(table: string, column: string, target: string, cascade: Dict, several: boolean): Body {
    return {
      '@odata.type': `${CRM}.OneToManyRelationshipMetadata`,
      SchemaName: this.relationshipName(table, column, several ? target : undefined),
      ReferencedEntity: target,
      ReferencingEntity: table.toLowerCase(),
      CascadeConfiguration: cascadeToApi(cascade),
    };
  }

  private lookupPayload(name: string, spec: Value): Body {
    const lookup: Body = {
      '@odata.type': `${CRM}.LookupAttributeMetadata`,
      SchemaName: name,
      DisplayName: this.label(item(spec, 'label')),
      RequiredLevel: { Value: translate(REQUIRED_TO_API, requiredLevel(spec)) },
    };
    this.describe(lookup, spec);
    return lookup;
  }

  private async createLookup(a: Action): Promise<void> {
    const table = a.table ?? '';
    const spec = this.column(table, a.name);
    const targets = [...lookupTargets(spec)];
    const relationships = targets.map(([target, cascade]) => this.relationship(table, a.name, target, cascade, targets.length > 1));
    const lookup = this.lookupPayload(a.name, spec);
    if (relationships.length > 1) {
      // The action takes them as complex types: with the type of the entity, it refuses the request.
      const untyped = relationships.map(({ '@odata.type': _type, ...relationship }) => relationship);
      await this.call('CreatePolymorphicLookupAttribute', {
        OneToManyRelationships: untyped,
        Lookup: { ...lookup, '@odata.type': `${CRM}.ComplexLookupAttributeMetadata`, AttributeType: 'Lookup', AttributeTypeName: { Value: 'LookupType' } },
        SolutionUniqueName: this.solution,
      });
    } else await this.post('RelationshipDefinitions', { ...relationships[0], Lookup: lookup });
    this.touchedTables.add(table.toLowerCase());
  }

  /** One more target for a polymorphic lookup: a relationship whose column already exists. */
  private async createTarget(a: Action): Promise<void> {
    const table = a.table ?? '';
    const spec = this.column(table, a.name);
    const target = a.target ?? '';
    const cascade = lookupTargets(spec).get(target);
    if (!cascade) throw new OperationError(`target ${target} of ${table}.${a.name} is not in the model`);
    await this.post('RelationshipDefinitions', {
      ...this.relationship(table, a.name, target, cascade, true), Lookup: this.lookupPayload(a.name, spec),
    });
    this.touchedTables.add(table.toLowerCase());
  }

  private async updateLookup(a: Action): Promise<void> {
    const table = a.table ?? '';
    if (!truthy(a.relationship)) {
      throw new OperationError(`relationship for ${table}.${a.name} not found on the server`);
    }
    const type = `${CRM}.OneToManyRelationshipMetadata`;
    const body = (await this.api.get(
      `RelationshipDefinitions(SchemaName=${odataText(str(a.relationship))})/${type}`,
    )) as Dict;
    body.set('@odata.type', type);
    const configuration = item(body, 'CascadeConfiguration') as Dict;
    for (const field of Object.keys(a.changes ?? {})) {
      // Only cascade.<action>: Merge and the others are left untouched.
      configuration.set(cascadeApiKey(field.slice('cascade.'.length)), cascadeValueToApi(newValue(a, field)));
    }
    await this.put(`RelationshipDefinitions(${str(item(body, 'MetadataId'))})`, body);
    this.touchedTables.add(table.toLowerCase());
  }

  // -- many-to-many relationships -------------------------------------------
  private async createManyToMany(a: Action): Promise<void> {
    const [name, spec] = this.manyToMany(a.name);
    const [first = '', second = ''] = relatedTables(spec);
    // The related menu of the forms belongs to the forms: its default, never changed afterwards.
    const menu = { Behavior: 'UseCollectionName', Group: 'Details', Order: 10000 };
    await this.post('RelationshipDefinitions', {
      '@odata.type': MANY_TO_MANY,
      SchemaName: name,
      Entity1LogicalName: first,
      Entity2LogicalName: second,
      IntersectEntityName: lower(get(spec, 'intersect', name)),
      IsValidForAdvancedFind: truthy(get(spec, 'searchable', true)),
      Entity1AssociatedMenuConfiguration: menu,
      Entity2AssociatedMenuConfiguration: menu,
    });
    this.touchedTables.add(first).add(second);
  }

  private async updateManyToMany(a: Action): Promise<void> {
    const [name, spec] = this.manyToMany(a.name);
    const body = (await this.api.get(`RelationshipDefinitions(SchemaName=${odataText(a.name)})/${MANY_TO_MANY}`)) as Dict;
    const id = str(item(body, 'MetadataId'));
    if (a.solution_component) return this.addComponent(id, a.solution_component);
    if (!a.changes?.searchable) throw new OperationError(`relationship ${name}: nothing to update`);
    body.set('@odata.type', MANY_TO_MANY).set('IsValidForAdvancedFind', newValue(a, 'searchable'));
    await this.put(`RelationshipDefinitions(${id})`, body);
    for (const table of relatedTables(spec)) this.touchedTables.add(table);
  }

  private manyToMany(name: string): [string, Value] {
    const found = this.relationships.get(name.toLowerCase());
    if (!found) throw new OperationError(`relationship ${name} is not in the model`);
    return found;
  }

  /** Dataverse builds the index of the key asynchronously. */
  private async createKey(a: Action): Promise<void> {
    const table = a.table ?? '';
    const key = elements(get(this.table(table), 'keys')).find((k) => lower(item(k, 'schema_name')) === a.name.toLowerCase());
    if (key === undefined) throw new OperationError(`key ${table}.${a.name} is not in the model`);
    const name = item(key, 'schema_name');
    await this.post(`${tablePath(table)}/Keys`, {
      SchemaName: name,
      DisplayName: this.label(get(key, 'label', name)),
      KeyAttributes: elements(item(key, 'columns')).map(lower),
    });
  }

  /** A Label as a value of a definition read from the server. */
  private dict(value: Value): Dict {
    return toDict(this.label(value));
  }

  // -- deletes --------------------------------------------------------------
  private async delete(a: Action): Promise<void> {
    // A formula that no longer reads a column still uses it until it is published.
    if (!this.publishedForDeletes && a.kind !== 'key') {
      this.publishedForDeletes = true;
      await this.publish();
    }
    const table = (a.table ?? '').toLowerCase();
    if (a.kind === 'option' || a.kind === 'status') {
      const { fields, touch } = this.optionOwner(a);
      await this.call('DeleteOptionValue', { ...fields, Value: a.value, SolutionUniqueName: this.solution });
      touch();
      return;
    }
    if (!a.id) throw new OperationError(`${a.kind} ${a.name}: its id is not known`);
    await this.api.request('DELETE', Applier.address(a, a.id, tablePath(table)));
    if (a.kind === 'table') this.touchedTables.delete(a.name.toLowerCase());
    else if (table) this.touchedTables.add(table);
  }

  private static address({ kind, relationship_id: relationship }: Action, id: string, table: string): string {
    switch (kind) {
      case 'table': return `EntityDefinitions(${id})`;
      case 'choice': return `GlobalOptionSetDefinitions(${id})`;
      case 'target': case 'n:n': return `RelationshipDefinitions(${id})`;
      case 'key': return `${table}/Keys(${id})`;
      // The relationship of a lookup takes its column with it.
      default: return relationship === undefined ? `${table}/Attributes(${id})` : `RelationshipDefinitions(${relationship})`;
    }
  }

  // -- entry points ---------------------------------------------------------
  async run(a: Action): Promise<void> {
    if (a.solution_component === COMPONENT.column) return this.addColumn(a);
    if (a.op === 'delete') return this.delete(a);
    switch (`${a.op} ${a.kind}` as const) {
      case 'create choice': return this.createChoice(a);
      case 'update choice': return this.updateChoice(a);
      case 'create option': return this.createOption(a);
      case 'update option': return this.updateOption(a);
      case 'create status': return this.createOption(a);
      case 'update status': return this.updateOption(a);
      case 'create table': return this.createTable(a);
      case 'update table': return this.updateTable(a);
      case 'create column': return this.createColumn(a);
      case 'update column': return this.updateColumn(a);
      case 'create formula': return this.createFormula(a);
      case 'update formula': return this.updateFormula(a);
      case 'create lookup': return this.createLookup(a);
      case 'update lookup': return this.updateLookup(a);
      case 'create target': return this.createTarget(a);
      case 'update target': throw new OperationError('a target cannot be updated');
      case 'create n:n': return this.createManyToMany(a);
      case 'update n:n': return this.updateManyToMany(a);
      case 'create key': return this.createKey(a);
      case 'update key': throw new OperationError('an alternate key cannot be updated');
    }
  }

  /** Publishes the tables and Choices this run changed. */
  async publish(): Promise<void> {
    const list = (parent: string, tag: string, names: Set<string>): string =>
      names.size
        ? `<${parent}>${sortText(names).map((n) => `<${tag}>${n.toLowerCase()}</${tag}>`).join('')}</${parent}>`
        : '';
    const content = list('entities', 'entity', this.touchedTables) + list('optionsets', 'optionset', this.touchedChoices);
    if (content) await this.call('PublishXml', { ParameterXml: `<importexportxml>${content}</importexportxml>` });
  }
}

const newValue = (a: Action, field: string): Value => (a.changes?.[field]?.[1] ?? null) as Value;

function toDict(body: Body): Dict {
  const convert = (v: Json): Value => {
    if (Array.isArray(v)) return v.map(convert);
    if (v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) return toDict(v as Body);
    return (v ?? null) as Value;
  };
  return new Map(Object.entries(body).map(([k, v]) => [k, convert(v)]));
}
