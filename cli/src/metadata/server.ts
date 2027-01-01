/** State of the environment, normalised to the vocabulary of the model. */
import type { Api } from '../core/api.ts';
import { checkSolution, odataText } from '../core/api.ts';
import {
  elements, entries, equal, get, isDict, item, lower, setItem, sortText, str, toInt, truthy,
} from '../core/python.ts';
import type { Dict, Value } from '../core/python.ts';
import { cascadeFromApi } from './cascade.ts';
import { normaliseFormula } from './formula.ts';
import { CHOICE_TYPES, COMPONENT, LOCAL_CHOICE, NUMERIC_TYPES, SOURCE_NAMES, STRING_TYPES, prefixes, solutionName } from './model.ts';
import type { Model } from './model.ts';
import { deletesFromSolution, readRemovals } from './removal.ts';
import type { Removal } from './removal.ts';

export const SOURCE_FORMULA = 3;

export interface ServerChoice {
  metadataId?: string;
  label: Value;
  description: Value;
  /** Label by option value. */
  options: Dict;
  /** Color by option value: null without one, absent when it isn't known. */
  colors?: Dict;
  /** Installed by a managed solution: changed in its source environment, never here. */
  managed?: boolean;
}

export interface ServerStatus {
  label: Value;
  color?: Value;
  /** `statecode` it belongs to. */
  state: Value;
  managed?: boolean;
}

export interface ServerTable {
  metadataId?: string;
  label: Value;
  label_plural: Value;
  description: Value;
  ownership: string;
  table_type: string;
  auditing: boolean | null;
  primary: string;
  /** Columns the model declares, by logical name. */
  columns: Map<string, Dict>;
  unmanagedColumns: {
    name: string;
    type: string;
    id?: string;
    managed?: boolean;
    /** Why the format can't describe it, when it can't. Only read when the model deletes. */
    problem?: string | null;
    relationships?: string[];
  }[];
  /** Sorted key columns by lowercase key name. */
  keys: Map<string, string[]>;
  keyInfo?: Map<string, { id: string; managed: boolean }>;
  /** Id of `statuscode`. */
  statusId?: string;
  /** Entity set and primary id column. */
  set?: string;
  pk?: string;
  /** Status reasons by value; absent when the table has none. */
  statuses?: Map<number, ServerStatus>;
  /** Installed by a managed solution: changed in its source environment, never here. */
  managed?: boolean;
  /** Logical names of the declared columns that a managed solution installed. */
  managedColumns?: Set<string>;
}

/** A many-to-many relationship. */
export interface ServerRelationship {
  /** Schema Name. */
  name: string;
  id?: string;
  managed?: boolean;
  /** Logical names of the two tables. */
  tables: string[];
  /** Hidden table that holds the links. */
  intersect: string;
  /** Null when it isn't known. */
  searchable: boolean | null;
}

export interface ServerState {
  /** Ids of the components of the solution. */
  components: Set<string>;
  /** Ids of the tables that are in the solution with everything they hold. */
  wholeTables?: Set<string>;
  choices: Map<string, ServerChoice>;
  tables: Map<string, ServerTable>;
  /** Many-to-many relationships, by lowercase name. */
  relationships: Map<string, ServerRelationship>;
  scopeChoices: string[];
  scopeTables: string[];
  /** Tables of the scope that the model doesn't declare. Only read when the model deletes. */
  otherTables?: Map<string, ServerTable>;
  /** What the model no longer declares, when it deletes (`deletion: solution`). */
  removals?: Removal[];
}

export const emptyState = (): ServerState => ({
  relationships: new Map(),
  components: new Set(), wholeTables: new Set(), choices: new Map(), tables: new Map(), scopeChoices: [], scopeTables: [],
});

const TYPE_FROM_API: Record<string, string> = {
  MemoType: 'multiline', IntegerType: 'integer', DecimalType: 'decimal', MoneyType: 'money', BooleanType: 'boolean',
  PicklistType: 'choice', MultiSelectPicklistType: 'multichoice', LookupType: 'lookup', FileType: 'file',
  ImageType: 'image',
};
/** Types the format describes. */
const DESCRIBED = [...STRING_TYPES, ...Object.values(TYPE_FROM_API), 'date', 'datetime', 'formula'];
const STRING_FORMAT_FROM_API: Record<string, string> = { Text: 'text', Email: 'email', Url: 'url', Phone: 'phone' };
const REQUIRED_FROM_API: Record<string, string> = {
  None: 'none', Recommended: 'recommended', ApplicationRequired: 'required', SystemRequired: 'system',
};
const BEHAVIOR_FROM_API: Record<string, string> = {
  UserLocal: 'userlocal', DateOnly: 'dateonly', TimeZoneIndependent: 'timezoneindependent',
};
const PRECISION_SOURCES = ['fixed', 'pricing', 'currency'];
const OWNERSHIP: Record<string, string> = { UserOwned: 'user', TeamOwned: 'user', OrganizationOwned: 'org' };

/** Attributes read with each typed column query. */
const TYPED_SELECT: Record<string, string> = {
  StringAttributeMetadata: 'MaxLength,FormatName',
  MemoAttributeMetadata: 'MaxLength',
  IntegerAttributeMetadata: 'Format,MinValue,MaxValue',
  DecimalAttributeMetadata: 'MinValue,MaxValue,Precision',
  MoneyAttributeMetadata: 'MinValue,MaxValue,Precision,PrecisionSource',
  BooleanAttributeMetadata: 'DefaultValue',
  DateTimeAttributeMetadata: 'Format,DateTimeBehavior',
  PicklistAttributeMetadata: 'DefaultFormValue',
  MultiSelectPicklistAttributeMetadata: 'DefaultFormValue',
  LookupAttributeMetadata: 'Targets',
  FileAttributeMetadata: 'MaxSizeInKB',
  ImageAttributeMetadata: 'MaxSizeInKB,IsPrimaryImage',
};
const TYPED_EXPAND: Record<string, string> = {
  BooleanAttributeMetadata: 'OptionSet',
  PicklistAttributeMetadata: 'OptionSet,GlobalOptionSet($select=Name,IsGlobal)',
  MultiSelectPicklistAttributeMetadata: 'OptionSet,GlobalOptionSet($select=Name,IsGlobal)',
};

const lookup = (names: Record<string, string>, v: Value): string | undefined =>
  typeof v === 'string' && Object.hasOwn(names, v) ? names[v] : undefined;
/** `(v.get(outer) or {}).get(inner)` */
const nested = (v: Value, outer: string, inner: string, fallback: Value = null): Value => {
  const value = get(v, outer);
  return truthy(value) ? get(value, inner, fallback) : fallback;
};
const orElse = (v: Value, fallback: Value): Value => (truthy(v) ? v : fallback);

/** Label → {LCID: text} for every language present on the server. */
export function labelsOf(label: Value): Dict {
  const out: Dict = new Map();
  if (!isDict(label)) return out;
  for (const l of elements(get(label, 'LocalizedLabels'))) {
    if (get(l, 'Label') !== null && get(l, 'LanguageCode') !== null) setItem(out, get(l, 'LanguageCode'), get(l, 'Label'));
  }
  return out;
}

/** Labels and colors of a list of options, by value. */
export function optionsOf(options: Value): { options: Dict; colors: Dict } {
  const out = { options: new Map() as Dict, colors: new Map() as Dict };
  for (const o of elements(options)) {
    setItem(out.options, item(o, 'Value'), labelsOf(get(o, 'Label')));
    setItem(out.colors, item(o, 'Value'), orElse(get(o, 'Color'), null));
  }
  return out;
}

const managedBool = (property: Value): boolean | null => (isDict(property) ? truthy(get(property, 'Value')) : null);

/** Name of the metadata type of an attribute (`StringType`). */
const typeNameOf = (attribute: Value): Value => nested(attribute, 'AttributeTypeName', 'Value');

export function normaliseColumn(attribute: Value, typedRow: Value | undefined): Dict {
  const typeName = str(orElse(orElse(typeNameOf(attribute), get(attribute, 'AttributeType')), ''));
  const t = truthy(typedRow) ? (typedRow ?? null) : new Map();
  const col: Dict = new Map<Value, Value>([
    ['label', labelsOf(get(attribute, 'DisplayName'))],
    ['description', labelsOf(get(attribute, 'Description'))],
    ['required_level', lookup(REQUIRED_FROM_API, nested(attribute, 'RequiredLevel', 'Value')) ?? 'none'],
    ['auditing', managedBool(get(attribute, 'IsAuditEnabled'))],
    ['searchable', managedBool(get(attribute, 'IsValidForAdvancedFind'))],
    ['metadata_id', get(attribute, 'MetadataId')],
  ]);
  let type: string;
  if (typeName === 'StringType') {
    if (truthy(get(attribute, 'AutoNumberFormat'))) {
      type = 'autonumber';
      col.set('format', get(attribute, 'AutoNumberFormat'));
    } else {
      const format = nested(t, 'FormatName', 'Value', 'Text');
      type = lookup(STRING_FORMAT_FROM_API, format) ?? `string:${str(format)}`;
    }
    col.set('max_length', get(t, 'MaxLength'));
  } else if (typeName === 'DateTimeType') {
    const behavior = lookup(BEHAVIOR_FROM_API, nested(t, 'DateTimeBehavior', 'Value')) ?? 'userlocal';
    type = behavior === 'dateonly' ? 'date' : 'datetime';
    col.set('behavior', behavior);
    col.set('display', get(t, 'Format') === 'DateOnly' ? 'date' : 'datetime');
  } else {
    type = lookup(TYPE_FROM_API, typeName) ?? (typeName.replaceAll('Type', '').toLowerCase() || 'unknown');
  }
  // A number shown as a duration, a time zone… is another type for the user.
  const shown = get(t, 'Format');
  if (type === 'integer' && truthy(shown) && shown !== 'None') type = `integer:${lower(shown)}`;
  col.set('type', type);
  if (type === 'multiline') col.set('max_length', get(t, 'MaxLength'));
  if (NUMERIC_TYPES.includes(type)) {
    col.set('min', get(t, 'MinValue')).set('max', get(t, 'MaxValue'));
    if (type !== 'integer') col.set('precision', get(t, 'Precision'));
    if (type === 'money') {
      const source = PRECISION_SOURCES.findIndex((_, i) => equal(get(t, 'PrecisionSource'), i));
      col.set('precision_source', PRECISION_SOURCES[source] ?? null);
    }
  }
  if (type === 'boolean') {
    const options = orElse(get(t, 'OptionSet'), new Map());
    col.set('default', get(t, 'DefaultValue'));
    col.set('true_label', labelsOf(nested(options, 'TrueOption', 'Label')));
    col.set('false_label', labelsOf(nested(options, 'FalseOption', 'Label')));
  }
  if (CHOICE_TYPES.includes(type)) {
    // A local Choice is returned there too, under the name Dataverse gave it.
    const name = nested(t, 'GlobalOptionSet', 'IsGlobal') === false ? null : nested(t, 'GlobalOptionSet', 'Name');
    col.set('choice', truthy(name) ? lower(name) : LOCAL_CHOICE);
    if (!truthy(name)) {
      const { options, colors } = optionsOf(nested(t, 'OptionSet', 'Options'));
      col.set('options', options).set('colors', colors);
    }
    if (type === 'choice') col.set('default', get(t, 'DefaultFormValue'));
  }
  if (type === 'lookup') {
    const targets = elements(get(t, 'Targets')).map(str);
    col.set('target', sortText(targets.map(lower)).join(','));
  }
  if (type === 'file' || type === 'image') col.set('max_size_kb', get(t, 'MaxSizeInKB'));
  if (type === 'image') col.set('primary_image', truthy(get(t, 'IsPrimaryImage')));
  const source = get(attribute, 'SourceType');
  if (equal(source, 1) || equal(source, 2)) col.set('type', `${SOURCE_NAMES[Number(source)] ?? ''} ${type}`);
  if (equal(source, SOURCE_FORMULA)) {
    // Dataverse computes the value: no requirement level, the type is the result type.
    col.delete('required_level');
    col.delete('default');
    col.set('result_type', type).set('type', 'formula').set('formula', normaliseFormula(get(t, 'FormulaDefinition')));
  }
  return col;
}

export type ServerApi = Pick<Api, 'url' | 'get' | 'getAll' | 'getOrNull' | 'query'>;

export async function readServer(api: ServerApi, model: Model): Promise<ServerState> {
  const [prefix, scope] = prefixes(model.meta);
  const solutionId = await checkSolution(api, solutionName(model.meta));
  const deletes = deletesFromSolution(model.meta);
  const state = emptyState();

  const components = await api.getAll(
    `solutioncomponents?$select=objectid,componenttype,rootcomponentbehavior&$filter=_solutionid_value eq ${solutionId} ` +
      `and (${Object.values(COMPONENT).map((type) => `componenttype eq ${type}`).join(' or ')})`,
  );
  for (const row of components) {
    const id = lower(item(row, 'objectid'));
    state.components.add(id);
    if (equal(get(row, 'componenttype'), COMPONENT.table) && !truthy(get(row, 'rootcomponentbehavior'))) state.wholeTables?.add(id);
  }

  // Global Choices
  const wanted = new Set([...model.choices.keys()].map(lower));
  for (const row of await api.getAll('GlobalOptionSetDefinitions?$select=Name,MetadataId,IsManaged')) {
    const name = lower(orElse(get(row, 'Name'), ''));
    if (name.startsWith(scope)) state.scopeChoices.push(name);
    if (!wanted.has(name) && !name.startsWith(scope)) continue;
    const id = str(item(row, 'MetadataId'));
    const full = await api.get(`GlobalOptionSetDefinitions(${id})`);
    state.choices.set(name, {
      metadataId: id,
      managed: truthy(get(row, 'IsManaged')),
      label: labelsOf(get(full, 'DisplayName')),
      description: labelsOf(get(full, 'Description')),
      ...optionsOf(get(full, 'Options')),
    });
  }

  // Tables
  const custom = await api.getAll('EntityDefinitions?$select=LogicalName,MetadataId,IsIntersect&$filter=IsCustomEntity eq true');
  // The table behind a many-to-many relationship is part of that relationship.
  const existing = new Set(custom.filter((row) => !truthy(get(row, 'IsIntersect'))).map((row) => lower(item(row, 'LogicalName'))));
  state.scopeTables = sortText([...existing].filter((n) => n.startsWith(scope)));
  for (const table of model.tables) {
    const logical = lower(item(table, 'key'));
    // Every custom table was listed above, so a missing in-scope name simply doesn't exist yet.
    // Only an out-of-scope name (e.g. a system table) needs a direct check.
    const exists =
      existing.has(logical) ||
      (!logical.startsWith(`${prefix}_`) &&
        (await api.getOrNull(`EntityDefinitions(LogicalName=${odataText(logical)})?$select=MetadataId`)) !== null);
    if (exists) state.tables.set(logical, await readTable(api, logical, table, prefix, deletes));
  }
  state.relationships = await readRelationships(api);
  if (deletes) {
    state.otherTables = new Map();
    const declared = new Set(model.tables.map((t) => lower(item(t, 'key'))));
    for (const name of state.scopeTables) {
      if (!declared.has(name)) state.otherTables.set(name, await readTable(api, name, new Map(), prefix, deletes));
    }
    state.removals = await readRemovals(api, model, state);
  }
  return state;
}

/** The custom many-to-many relationships. */
async function readRelationships(api: ServerApi): Promise<Map<string, ServerRelationship>> {
  const rows = await api.getAll(
    'RelationshipDefinitions/Microsoft.Dynamics.CRM.ManyToManyRelationshipMetadata?$select=SchemaName,MetadataId,IsCustomRelationship,' +
      'IsManaged,IsValidForAdvancedFind,Entity1LogicalName,Entity2LogicalName,IntersectEntityName',
  );
  return new Map(rows.filter((r) => truthy(get(r, 'IsCustomRelationship'))).map((r) => [lower(item(r, 'SchemaName')), {
    name: str(item(r, 'SchemaName')), id: str(item(r, 'MetadataId')), managed: truthy(get(r, 'IsManaged')),
    tables: [item(r, 'Entity1LogicalName'), item(r, 'Entity2LogicalName')].map(lower),
    intersect: lower(orElse(get(r, 'IntersectEntityName'), '')), searchable: truthy(get(r, 'IsValidForAdvancedFind')),
  }]));
}

/** A column Dataverse adds by itself to another one and leaves out of `AttributeOf`: the amount of a money
 * column in the base currency, the id of an image. It is created and deleted with that column. */
function isHelper(name: string, present: ReadonlyMap<string, Value>): boolean {
  const typeOf = (column: string): Value => typeNameOf(present.get(column) ?? null);
  return (name.endsWith('_base') && typeOf(name.slice(0, -5)) === 'MoneyType') ||
    (name.endsWith('id') && typeOf(name) === 'UniqueidentifierType' && typeOf(name.slice(0, -2)) === 'ImageType');
}

async function readTable(api: ServerApi, logical: string, model: Dict, prefix: string, deletes: boolean): Promise<ServerTable> {
  const base = `EntityDefinitions(LogicalName=${odataText(logical)})`;
  const e = await api.get(
    `${base}?$select=MetadataId,LogicalName,DisplayName,DisplayCollectionName,Description,OwnershipType,` +
      'IsActivity,TableType,IsAuditEnabled,PrimaryNameAttribute,PrimaryIdAttribute,EntitySetName,IsManaged',
  );
  const ownership = get(e, 'OwnershipType');
  const table: ServerTable = {
    metadataId: str(item(e, 'MetadataId')),
    label: labelsOf(get(e, 'DisplayName')),
    label_plural: labelsOf(get(e, 'DisplayCollectionName')),
    description: labelsOf(get(e, 'Description')),
    ownership: lookup(OWNERSHIP, ownership) ?? str(ownership).toLowerCase(),
    table_type: truthy(get(e, 'IsActivity')) ? 'activity' : lower(orElse(get(e, 'TableType'), 'Standard')),
    auditing: managedBool(get(e, 'IsAuditEnabled')),
    primary: lower(orElse(get(e, 'PrimaryNameAttribute'), '')),
    columns: new Map(),
    unmanagedColumns: [],
    keys: new Map(),
    managed: truthy(get(e, 'IsManaged')),
    managedColumns: new Set(),
    keyInfo: new Map(),
    set: str(get(e, 'EntitySetName')),
    pk: lower(orElse(get(e, 'PrimaryIdAttribute'), '')),
  };
  const attributes = await api.getAll(
    `${base}/Attributes?$select=LogicalName,MetadataId,AttributeType,AttributeTypeName,DisplayName,Description,` +
      'RequiredLevel,IsAuditEnabled,IsValidForAdvancedFind,IsCustomAttribute,AttributeOf,AutoNumberFormat,SourceType,IsManaged',
  );
  const modelColumns = new Set(entries(get(model, 'columns')).map(([name]) => lower(name)));
  const present = new Map(attributes.map((a) => [lower(item(a, 'LogicalName')), a]));

  // One query per column type the model uses, instead of one per column.
  const needed = new Map<string, Set<string>>();
  const withFormula = new Set<string>();
  const own = [table.primary, table.pk];
  /** Custom columns that the model doesn't declare. */
  const others = [...present].filter(([name, a]) => !modelColumns.has(name) && truthy(get(a, 'IsCustomAttribute')) &&
    // An image is the `AttributeOf` of its own id column. The columns another product installed are not the project's.
    (!truthy(get(a, 'AttributeOf')) || typeNameOf(a) === 'ImageType') && !isHelper(name, present) && (name.startsWith(`${prefix}_`) || !truthy(get(a, 'IsManaged'))) && !own.includes(name));
  for (const name of [...modelColumns, ...(deletes ? others.map(([n]) => n) : [])]) {
    const attribute = present.get(name);
    if (attribute === undefined) continue;
    const typed = str(orElse(typeNameOf(attribute), '')).replace(/Type$/, 'AttributeMetadata');
    if (!Object.hasOwn(TYPED_SELECT, typed)) continue;
    needed.set(typed, (needed.get(typed) ?? new Set()).add(name));
    if (equal(get(attribute, 'SourceType'), SOURCE_FORMULA)) withFormula.add(typed);
  }
  const typedRows = new Map<string, Value>();
  for (const [typed, names] of needed) {
    let query = `${base}/Attributes/Microsoft.Dynamics.CRM.${typed}?$select=LogicalName,${TYPED_SELECT[typed] ?? ''}`;
    if (withFormula.has(typed)) query += ',FormulaDefinition';
    if (TYPED_EXPAND[typed]) query += `&$expand=${TYPED_EXPAND[typed]}`;
    for (const row of await api.getAll(query)) {
      const name = lower(item(row, 'LogicalName'));
      if (names.has(name)) typedRows.set(name, row);
    }
  }

  const relationships = await api.getAll(
    `${base}/ManyToOneRelationships?$select=SchemaName,ReferencingAttribute,ReferencedEntity,CascadeConfiguration,MetadataId`,
  );
  /** Relationships by column: a polymorphic lookup has one per target. */
  const byAttribute = new Map<string, Value[]>();
  for (const r of relationships) {
    const name = lower(orElse(get(r, 'ReferencingAttribute'), ''));
    byAttribute.set(name, [...byAttribute.get(name) ?? [], r]);
  }

  for (const [name, attribute] of present) {
    if (modelColumns.has(name)) {
      const col = normaliseColumn(attribute, typedRows.get(name));
      if (col.get('type') === 'lookup') setTargets(col, byAttribute.get(name) ?? []);
      table.columns.set(name, col);
      if (truthy(get(attribute, 'IsManaged'))) table.managedColumns?.add(name);
    }
  }

  for (const [name, attribute] of others) {
    const type = str(orElse(typeNameOf(attribute), get(attribute, 'AttributeType')));
    const source = get(attribute, 'SourceType');
    const computed = typeof source === 'number' ? SOURCE_NAMES[source] : undefined;
    const shown = { name, type: computed ? `${computed} ${type}` : type };
    if (!deletes) {
      table.unmanagedColumns.push(shown);
      continue;
    }
    const described = str(normaliseColumn(attribute, typedRows.get(name)).get('type'));
    const relationships = (byAttribute.get(name) ?? []).map((r) => str(item(r, 'MetadataId')));
    const known = DESCRIBED.includes(described);
    table.unmanagedColumns.push({
      name, type: known ? described : shown.type, id: str(item(attribute, 'MetadataId')), managed: truthy(get(attribute, 'IsManaged')), relationships,
      problem: !name.startsWith(`${prefix}_`) ? 'without the publisher prefix' : known ? null : `dvac can't describe a ${described} column`,
    });
  }
  const statusId = get(present.get('statuscode') ?? new Map<Value, Value>(), 'MetadataId');
  if (typeof statusId === 'string') table.statusId = statusId;

  for (const k of await api.getAll(`${base}/Keys?$select=SchemaName,LogicalName,KeyAttributes,MetadataId,IsManaged`)) {
    const name = lower(orElse(get(k, 'SchemaName'), get(k, 'LogicalName')));
    table.keyInfo?.set(name, { id: str(get(k, 'MetadataId')), managed: truthy(get(k, 'IsManaged')) });
    table.keys.set(name, sortText(elements(get(k, 'KeyAttributes')).map(lower)));
  }
  table.statuses = present.has('statuscode') ? await readStatuses(api, base) : new Map<number, ServerStatus>();
  return table;
}

/** The relationships behind a lookup, by target. */
export function setTargets(col: Dict, relationships: readonly Value[]): void {
  const [targets, names, ids]: Dict[] = [new Map(), new Map(), new Map()];
  for (const r of relationships) {
    const target = lower(orElse(get(r, 'ReferencedEntity'), ''));
    targets?.set(target, cascadeFromApi(get(r, 'CascadeConfiguration')));
    names?.set(target, get(r, 'SchemaName'));
    ids?.set(target, get(r, 'MetadataId'));
  }
  col.set('targets', targets ?? null).set('relationships', names ?? null).set('relationship_ids', ids ?? null);
}

async function readStatuses(api: ServerApi, base: string): Promise<Map<number, ServerStatus>> {
  const rows: readonly Value[] = await api.getAll(
    `${base}/Attributes/Microsoft.Dynamics.CRM.StatusAttributeMetadata?$select=LogicalName&$expand=OptionSet`,
  );
  const entry = (o: Value): [number, ServerStatus] => [Number(item(o, 'Value')), {
    label: labelsOf(get(o, 'Label')), color: orElse(get(o, 'Color'), null), state: get(o, 'State'), managed: truthy(get(o, 'IsManaged')),
  }];
  const none: Dict = new Map();
  return new Map(elements(nested(rows[0] ?? none, 'OptionSet', 'Options')).map(entry));
}

export async function provisionedLanguages(api: Pick<Api, 'get'>): Promise<Set<number>> {
  const response = await api.get('RetrieveProvisionedLanguages()');
  const list = truthy(response) ? get(response, 'RetrieveProvisionedLanguages') : null;
  return new Set(elements(list).map((l) => Number(toInt(l))));
}
