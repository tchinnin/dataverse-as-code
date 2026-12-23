/** Turns the content of solutions into model documents, keeping what the solutions lack. */
import {
  compareText, dict, elements, entries, equal, findKey, get, has, hashKey, isDict, isNumber, item, lower, numericCompare, setItem,
  sortText, str, strip, toInt, toNumber, truthy,
} from '../../core/python.ts';
import type { Dict, Value } from '../../core/python.ts';
import type { XmlElement } from '../../core/xml.ts';
import { presetOf } from '../cascade.ts';
import {
  BOOL_LABELS, CUSTOM_OPTION_MIN, SOURCE_NAMES, STRING_TYPES, baseText, modelLanguages, modelLcid, prefixes, stateName,
  tryTargets,
} from '../model.ts';
import { integerOf, numberOf, readOptions, relationshipKey, texts } from './read.ts';
import type { SolutionContent, SolutionTable } from './read.ts';

const OWNERSHIP: Record<string, string> = { UserOwned: 'user', OrgOwned: 'org' };
const REQUIRED: Record<string, string> = {
  none: 'none', recommended: 'recommended', required: 'required', applicationrequired: 'required',
  systemrequired: 'required',
};
const BEHAVIOR: Record<string, string> = { 1: 'userlocal', 2: 'dateonly', 3: 'timezoneindependent' };
const PRECISION_SOURCE: Record<string, string> = { 0: 'fixed', 1: 'pricing', 2: 'currency' };
const STRING_FORMATS = ['text', 'email', 'url', 'phone'];
const FORMULA_RESULT: Record<string, string> = {
  decimal: 'decimal', int: 'integer', nvarchar: 'text', bit: 'boolean', datetime: 'datetime', picklist: 'choice',
};
const COLUMN_TYPE: Record<string, string> = {
  ntext: 'multiline', int: 'integer', decimal: 'decimal', money: 'money', bit: 'boolean', datetime: 'datetime',
  picklist: 'choice', multiselectpicklist: 'multichoice', lookup: 'lookup', file: 'file', image: 'image',
};
/** Column fields the format manages only when they are declared. A column already in the model
 * keeps its own choice of them (description is added when the solution has one); a new column gets
 * every value the solution holds. */
const OPTIONAL_COLUMN = [
  'auditing', 'searchable', 'max_length', 'min', 'max', 'precision', 'precision_source', 'default', 'true_label',
  'false_label', 'behavior', 'display', 'max_size_kb', 'primary_image',
];

const lookup = (names: Record<string, string>, key: string | null): string | undefined =>
  key !== null && Object.hasOwn(names, key) ? names[key] : undefined;

const firstText = (values: Dict): Value => values.values().next().value ?? null;

function plusS(label: Value): Value {
  return isDict(label) ? new Map([...label].map(([k, v]) => [k, `${str(v)}s`])) : `${str(label)}s`;
}

/** Whether a column of the model already describes these relationships. */
const sameTargets = (old: Value, targets: readonly [string, Dict][]): boolean =>
  truthy(old) && get(old, 'type') === 'lookup' && equal(tryTargets(old), new Map(targets.map(([name, cascade]) => [name.toLowerCase(), cascade])));

/** Expanded cascade → preset name, else the shortest mapping (as written by hand). */
const cascadeValue = (cascade: Dict): Value =>
  presetOf(cascade) ?? new Map([...cascade].filter(([a, v]) => a === 'delete' || v !== 'none'));

/** What the type of a solution column becomes: a model type, or why the format can't hold it. */
function columnType(attribute: XmlElement, xmlType: string | null, format: string): { type: string } | { reason: string } {
  if (xmlType === 'nvarchar') {
    if (attribute.findText('AutoNumberFormat')) return { type: 'autonumber' };
    if (STRING_FORMATS.includes(format)) return { type: format };
    return { reason: `text column with format '${format}' — the format has no such type` };
  }
  const type = lookup(COLUMN_TYPE, xmlType);
  if (type === undefined) return { reason: `column type '${str(xmlType)}' — the format has no such type` };
  if (xmlType === 'int' && format !== '' && format !== 'none') {
    return { reason: `whole number with format '${format}' — the format has no such type` };
  }
  return { type };
}

export interface Existing {
  /** Raw YAML documents by lowercase name. */
  tables: ReadonlyMap<string, Dict>;
  choices: ReadonlyMap<string, Value>;
  relationships?: ReadonlyMap<string, Value>;
}

export class Builder {
  readonly skipped: [where: string, reason: string][] = [];
  readonly kept: [where: string, what: string][] = [];
  private readonly base: number;
  private readonly languages: number[];
  private readonly prefix: string;
  private readonly existing: Existing;
  /** Every value the solution holds, defaults included (compare only). */
  private readonly complete: boolean;

  constructor(meta: Value, existing: Existing = { tables: new Map(), choices: new Map() }, complete = false) {
    this.base = modelLcid(meta);
    this.languages = modelLanguages(meta);
    this.prefix = prefixes(meta)[0];
    this.existing = existing;
    this.complete = complete;
  }

  /** Model value of a localized text: a string, or an {LCID: text} map when the model declares
   * several languages (or the existing value already is a map). Null without a text. */
  private label(values: Dict, existing: Value = null): Value {
    if (!values.size) return null;
    const base = values.get(this.base) || firstText(values);
    if (this.languages.length < 2 && !isDict(existing)) return base;
    const out: Dict = new Map(this.languages.filter((l) => values.has(l)).map((l) => [l, values.get(l) ?? null]));
    return out.has(this.base) ? out : new Map([[this.base, base], ...out]);
  }

  owned(name: string): boolean {
    return name.toLowerCase().startsWith(`${this.prefix}_`);
  }

  // -- Choices --------------------------------------------------------------
  choice(name: string, spec: Dict): Dict {
    const found = this.existing.choices.get(name.toLowerCase());
    const old = truthy(found) ? found : new Map();
    const label = this.label(item(spec, 'label') as Dict, get(old, 'label'));
    const doc: Dict = new Map([['label', truthy(label) ? label : name]]);
    const description = this.label(item(spec, 'description') as Dict, get(old, 'description'));
    if (truthy(description)) doc.set('description', description);
    return doc.set('options', this.options(elements(item(spec, 'options')), elements(get(old, 'options')), `choice ${name}`));
  }

  /** Options of a Choice, or status reasons: those only in the model are kept. */
  private options(found: readonly Value[], old: readonly Value[], where: string, what = 'option'): Value[] {
    const previous: Dict = new Map();
    for (const o of old) setItem(previous, get(o, 'value'), o);
    const options: Value[] = [];
    const seen: Dict = new Map();
    for (const o of found) {
      const value = item(o, 'value');
      const before = truthy(get(previous, value)) ? get(previous, value) : new Map();
      const text = this.label(item(o, 'label') as Dict, get(before, 'label'));
      const option: Dict = new Map([['value', value], ['label', truthy(text) ? text : str(value)]]);
      if (has(o, 'state')) option.set('state', stateName(item(o, 'state')));
      const color = truthy(item(o, 'color')) ? item(o, 'color') : get(before, 'color');
      if (truthy(color)) option.set('color', color);
      options.push(option);
      setItem(seen, value, true);
    }
    for (const [value, option] of previous) {
      if (findKey(seen, value) !== undefined) continue;
      options.push(option);
      this.kept.push([where, `${what} ${str(value)} (not in the solution)`]);
    }
    return options;
  }

  /** Status reasons: the custom ones, and the built-in ones the model declares. */
  private statuses(key: string, entity: XmlElement, old: readonly Value[]): Value[] {
    const column = [...entity.iter('attribute')].find((a) => (a.findText('Name') ?? '').toLowerCase() === 'statuscode');
    const declared = new Set(old.map((o) => hashKey(get(o, 'value'))));
    const found = [...column?.find('optionset')?.iter('status') ?? []]
      .map((s) => dict({
        value: toInt(s.get('value')), state: toInt(s.get('state') ?? '0'), label: texts(s.find('labels'), 'label'), color: s.get('Color') || null,
      }))
      .filter((o) => this.complete || numericCompare(item(o, 'value') as number, CUSTOM_OPTION_MIN) >= 0 || declared.has(hashKey(item(o, 'value'))));
    return this.options(found, old, `table ${key}`, 'status reason');
  }

  // -- many-to-many relationships --------------------------------------------
  relationship(name: string, found: Dict, modelKeys: ReadonlyMap<string, string>): Dict {
    const known = this.existing.relationships?.get(name.toLowerCase()) ?? null;
    const old = truthy(known) ? known : new Map();
    const spelling = elements(get(old, 'tables')).map(str);
    const names = elements(item(found, 'tables')).map(str);
    const same = equal(sortText(spelling.map(lower)), sortText(names.map(lower)));
    const doc: Dict = new Map([['tables', same ? spelling : names.map((t) => modelKeys.get(t.toLowerCase()) ?? t)]]);
    const intersect = get(found, 'intersect');
    if (truthy(intersect) && (this.complete || has(old, 'intersect') || lower(intersect) !== name.toLowerCase())) {
      const before = get(old, 'intersect');
      doc.set('intersect', truthy(before) && lower(before) === lower(intersect) ? before : intersect);
    }
    const searchable = get(found, 'searchable');
    if (searchable !== null && (this.complete || has(old, 'searchable') || (!searchable && !truthy(old)))) doc.set('searchable', searchable);
    else if (searchable === null && has(old, 'searchable')) doc.set('searchable', get(old, 'searchable'));
    return doc;
  }

  // -- Tables ---------------------------------------------------------------
  table(key: string, raw: SolutionTable, content: SolutionContent, modelKeys: ReadonlyMap<string, string>): Dict {
    const { entity } = raw;
    const found = this.existing.tables.get(key.toLowerCase());
    const old: Dict = found && truthy(found) ? found : new Map();
    const doc: Dict = new Map([['key', get(old, 'key', key)]]);
    if (this.owned(key)) this.tableFields(doc, key, entity, old);
    else doc.set('existing', true);
    this.tableContent(doc, key, raw, content, modelKeys, old);
    return doc;
  }

  private tableFields(doc: Dict, key: string, entity: XmlElement, old: Dict): void {
    const declared = (field: string): boolean => this.complete || has(old, field);
    const label = this.label(texts(entity.find('LocalizedNames'), 'LocalizedName'), get(old, 'label'));
    doc.set('label', truthy(label) ? label : key);
    const plural = this.label(
      texts(entity.find('LocalizedCollectionNames'), 'LocalizedCollectionName'), get(old, 'label_plural'),
    );
    if (truthy(plural) && (declared('label_plural') || (!old.size && !equal(plural, plusS(item(doc, 'label')))))) {
      doc.set('label_plural', plural);
    }
    const description = this.label(texts(entity.find('Descriptions'), 'Description'), get(old, 'description'));
    if (truthy(description)) doc.set('description', description);
    const ownership = lookup(OWNERSHIP, entity.findText('OwnershipTypeMask')) ?? 'user';
    if (ownership !== 'user' || declared('ownership')) doc.set('ownership', ownership);
    let type = 'standard';
    if (entity.findText('IsActivity') === '1') type = 'activity';
    else if ((entity.findText('TableType') ?? '').toLowerCase() === 'elastic') type = 'elastic';
    if (type !== 'standard' || declared('table_type')) doc.set('table_type', type);
    const auditing = entity.findText('IsAuditEnabled') === '1';
    if (auditing || declared('auditing')) doc.set('auditing', auditing);
  }

  private tableContent(
    doc: Dict, key: string, raw: SolutionTable, content: SolutionContent, modelKeys: ReadonlyMap<string, string>, old: Dict,
  ): void {
    const { entity } = raw;
    const oldColumns = new Map(
      entries(get(old, 'columns')).map(([k, v]): [string, [string, Value]] => [lower(k), [str(k), truthy(v) ? v : new Map()]]),
    );
    const columns: Dict = new Map();
    for (const attribute of entity.iter('attribute')) {
      const name = attribute.get('PhysicalName') || attribute.findText('Name') || '';
      if (attribute.findText('IsCustomField') !== '1') continue;
      if (!this.owned(name)) {
        this.skipped.push([`${key}.${name}`, 'column without the publisher prefix']);
        continue;
      }
      const [oldName, oldColumn] = oldColumns.get(name.toLowerCase()) ?? [name, new Map()];
      const where = `${key}.${name}`;
      const column = this.column({
        where, name, attribute, old: oldColumn, formulas: raw.formulas, modelKeys,
        relationships: content.relationships.get(relationshipKey(key.toLowerCase(), name.toLowerCase()))?.items ?? [],
      });
      if (typeof column === 'string') this.skipped.push([where, column]);
      else columns.set(oldName, column);
    }
    const all = this.ordered(columns, get(old, 'columns'), `table ${key}`, 'column');
    if (all.size || !has(doc, 'existing')) doc.set('columns', all);
    const reasons = this.statuses(key, entity, elements(get(old, 'status_reasons')));
    if (reasons.length) doc.set('status_reasons', reasons);
    const keys = this.keys(key, entity, elements(get(old, 'keys')));
    if (keys.length) doc.set('keys', keys);
  }

  private keys(table: string, entity: XmlElement, old: readonly Value[]): Value[] {
    const ours = [...entity.iter('EntityKey')].filter((k) => {
      const name = k.findText('Name') || k.findText('LogicalName') || '';
      if (this.owned(table) || this.owned(name)) return true;
      this.skipped.push([`${table}.${name}`, 'key without the publisher prefix']);
      return false;
    });
    const keys: Value[] = ours.map((k) => {
      const columns = [...k.iter('AttributeName')].filter((a) => a.text).map((a) => a.text.toLowerCase());
      const entry = dict({ schema_name: k.findText('Name') || k.findText('LogicalName'), columns });
      const label = this.label(texts(k.find('displaynames'), 'displayname'));
      return truthy(label) ? entry.set('label', label) : entry;
    });
    const nameOf = (k: Value): string => lower(get(k, 'schema_name', ''));
    const seen = new Set(keys.map(nameOf));
    for (const k of old) {
      if (seen.has(nameOf(k))) continue;
      keys.push(k);
      this.kept.push([`table ${table}`, `key ${str(get(k, 'schema_name'))} (not in the solution)`]);
    }
    const oldOrder = old.map(nameOf);
    const rank = (k: Value): number => (oldOrder.includes(nameOf(k)) ? oldOrder.indexOf(nameOf(k)) : oldOrder.length);
    for (const k of keys) item(k, 'schema_name'); // its absence stops the import
    return keys.sort((a, b) => rank(a) - rank(b) || compareText(nameOf(a), nameOf(b)));
  }

  /** Existing order first, new entries after in solution order; entries only in the model are kept. */
  ordered(added: Dict, old: Value, where: string, what: string): Dict {
    const out: Dict = new Map();
    const names = new Map([...added.keys()].reverse().map((k) => [lower(k), k]));
    for (const [name, spec] of entries(old)) {
      const match = names.get(lower(name));
      if (match !== undefined) out.set(match, added.get(match) ?? null);
      else {
        out.set(name, spec);
        this.kept.push([where, `${what} ${str(name)} (not in the solution)`]);
      }
    }
    for (const [name, spec] of added) if (!out.has(name)) out.set(name, spec);
    return out;
  }

  /** The model column, or the reason why the format cannot describe it. */
  private column(source: ColumnSource): Dict | string {
    const { name, attribute, old } = source;
    const declared = (field: string): boolean => this.complete || has(old, field);
    const xmlType = attribute.findText('Type');
    const format = (attribute.findText('Format') ?? '').toLowerCase();
    const sourceType = attribute.findText('SourceType') || '0';
    const mask = (attribute.findText('DisplayMask') ?? '').split('|');
    const label = this.label(texts(attribute.find('displaynames'), 'displayname'), get(old, 'label'));
    const col: Dict = new Map([['label', truthy(label) ? label : name]]);

    let type: string;
    if (sourceType === '1' || sourceType === '2') return `${SOURCE_NAMES[Number(sourceType)] ?? ''} column — outside the model`;
    const isFormula = sourceType === '3';
    if (isFormula) {
      const result = lookup(FORMULA_RESULT, xmlType);
      const formula = source.formulas.get(name.toLowerCase());
      if (result === undefined) return `formula column returning '${str(xmlType)}' — not a formula result type`;
      if (formula === undefined) return 'formula column without a definition in Formulas/';
      type = result;
      col.set('type', 'formula').set('result_type', type);
      col.set('formula', strip(formula.startsWith('=') ? formula.slice(1) : formula));
    } else {
      const found = columnType(attribute, xmlType, format);
      if ('reason' in found) return found.reason;
      type = found.type;
      col.set('type', type);
    }

    if (mask.includes('PrimaryName')) col.set('primary', true);
    if (type === 'datetime') {
      const behavior = lookup(BEHAVIOR, attribute.findText('Behavior') || '1') ?? 'userlocal';
      if (behavior === 'dateonly') {
        type = 'date';
        col.set(isFormula ? 'result_type' : 'type', type);
      } else {
        if (behavior !== 'userlocal' || declared('behavior')) col.set('behavior', behavior);
        if (format === 'date' || declared('display')) col.set('display', format === 'date' ? 'date' : 'datetime');
      }
    }
    if (type === 'choice' || type === 'multichoice') {
      const choice = attribute.findText('OptionSetName');
      const before = get(old, 'choice');
      // The solution holds the logical name: the spelling of the model stays.
      if (choice) col.set('choice', truthy(before) && lower(before) === choice.toLowerCase() ? before : choice);
      else {
        const options = readOptions(attribute.find('optionset/options'));
        if (isFormula) return 'formula column with a local Choice';
        if (!options.length) return 'choice column without any option';
        col.set('options', this.options(options, elements(get(old, 'options')), source.where));
      }
    }
    if (type === 'lookup') {
      const targets = this.targets(source);
      const [first] = targets;
      if (first === undefined) return 'lookup with no relationship';
      if (sameTargets(old, targets)) {
        // The way the model writes them stays.
        for (const field of ['target', 'cascade']) if (has(old, field)) col.set(field, get(old, field));
      } else {
        col.set('target', targets.length === 1 ? first[0] : targets.map(([table, cascade]) =>
          (equal(cascade, first[1]) ? table : dict({ table, cascade: cascadeValue(cascade) }))));
        col.set('cascade', cascadeValue(first[1]));
      }
    }
    if (!isFormula) {
      const level = lookup(REQUIRED, (attribute.findText('RequiredLevel') || 'none').toLowerCase()) ?? 'none';
      if (declared('required_level')) col.set('required_level', level);
      else if (level === 'required') col.set('required', true);
      else if (level === 'recommended') col.set('required_level', 'recommended');
    }
    const description = this.label(texts(attribute.find('Descriptions'), 'Description'), get(old, 'description'));
    if (truthy(description)) col.set('description', description);
    if (declared('auditing')) col.set('auditing', attribute.findText('IsAuditEnabled') === '1');
    if (declared('searchable')) col.set('searchable', mask.includes('ValidForAdvancedFind'));
    this.typeFields(col, type, isFormula, source, mask, declared);
    if (truthy(old)) for (const field of OPTIONAL_COLUMN) if (!has(old, field)) col.delete(field);
    return col;
  }

  /** Targets of a lookup and their cascade: in the order of the model, then by name. */
  private targets({ relationships, modelKeys, old }: ColumnSource): [string, Dict][] {
    const target = truthy(old) && get(old, 'type') === 'lookup' ? get(old, 'target') : [];
    const spelling = (Array.isArray(target) ? target : [target]).map((t) => str(isDict(t) ? get(t, 'table') : t));
    const known = spelling.map((name) => name.toLowerCase());
    const rank = (name: string): number => (known.includes(name) ? known.indexOf(name) : known.length);
    return relationships
      .map((r): [string, Dict] => [lower(item(r, 'target')), item(r, 'cascade') as Dict])
      .sort(([a], [b]) => rank(a) - rank(b) || compareText(a, b))
      .map(([name, cascade]) => [spelling[known.indexOf(name)] ?? modelKeys.get(name) ?? name, cascade]);
  }

  /** Fields that depend on the type: lengths, ranges, precision, defaults, sizes. */
  private typeFields(
    col: Dict, type: string, isFormula: boolean, { attribute, old }: ColumnSource, mask: readonly string[],
    declared: (field: string) => boolean,
  ): void {
    if (STRING_TYPES.includes(type) || type === 'multiline') {
      const length = integerOf(attribute.findText('MaxLength'));
      if (length) col.set('max_length', length);
      if (type === 'autonumber') col.set('format', attribute.findText('AutoNumberFormat'));
    }
    if (type === 'integer' || type === 'decimal' || type === 'money') {
      const min = numberOf(attribute.findText('MinValue'));
      const max = numberOf(attribute.findText('MaxValue'));
      const fullRange = isNumber(min) && isNumber(max) && toNumber(min) === -2147483648 && toNumber(max) === 2147483647;
      const shown = (field: string): boolean => type !== 'integer' || !fullRange || declared(field);
      if (min !== null && shown('min')) col.set('min', min);
      if (max !== null && shown('max')) col.set('max', max);
    }
    const precision = attribute.findText('Accuracy');
    if (type === 'decimal' && precision) col.set('precision', integerOf(precision));
    if (type === 'money') {
      const source = lookup(PRECISION_SOURCE, attribute.findText('AccuracySource') || '2') ?? 'currency';
      if (source !== 'currency' || declared('precision_source')) col.set('precision_source', source);
      if (source === 'fixed') col.set('precision', integerOf(precision));
    }
    if (type === 'boolean' && !isFormula) {
      const value = attribute.findText('AppDefaultValue');
      if (value === '0' || value === '1') col.set('default', value === '1');
      const options = new Map([...attribute.iter('option')].map((o) => [o.get('value'), texts(o.find('labels'), 'label')]));
      const standard = BOOL_LABELS[this.base] ?? ['Yes', 'No'];
      for (const [field, option, text] of [['true_label', '1', standard[0]], ['false_label', '0', standard[1]]] as const) {
        const label = this.label(options.get(option) ?? new Map(), get(old, field));
        if (truthy(label) && (declared(field) || baseText(label, this.base) !== text)) col.set(field, label);
      }
    }
    if (type === 'choice' && !isFormula) {
      const value = integerOf(attribute.findText('AppDefaultValue'));
      if (value !== null && value !== -1) col.set('default', value);
    }
    if (type === 'file' || type === 'image') {
      const size = integerOf(attribute.findText('MaxValue'));
      if (size && (size !== 32768 || type === 'image' || declared('max_size_kb'))) col.set('max_size_kb', size);
    }
    const primaryImage = mask.includes('PrimaryImage');
    if (type === 'image' && (primaryImage || declared('primary_image'))) col.set('primary_image', primaryImage);
  }
}

interface ColumnSource {
  where: string;
  name: string;
  attribute: XmlElement;
  /** The column of the model, or an empty mapping. */
  old: Value;
  formulas: ReadonlyMap<string, string>;
  relationships: readonly Dict[];
  modelKeys: ReadonlyMap<string, string>;
}
