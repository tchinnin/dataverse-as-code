/** Reads solutions unpacked in the repo (`pac solution unpack` XML layout). Never writes in them. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { decodeUtf8, isDir, isFile, listFiles, listNames, plainPath } from '../../core/files.ts';
import {
  compareText, dict, entries, equal, repr, setItem, sortBy, sortText, str, strip, toFloat, toInt,
} from '../../core/python.ts';
import type { Dict, Value } from '../../core/python.ts';
import { SolutionError, solutionManifest, xmlRoot } from '../../core/solution.ts';
import type { XmlElement } from '../../core/xml.ts';
import { loadYaml } from '../../core/yaml/load.ts';
import { CASCADE_ACTIONS, cascadeApiKey, cascadeValueFromApi } from '../cascade.ts';

export interface SolutionTable {
  entity: XmlElement;
  /** Formula by lowercase column name. */
  formulas: Map<string, string>;
}

export interface SolutionContent {
  /** `{label, description, options: [{value, label, color}]}` by name. */
  choices: Map<string, Dict>;
  tables: Map<string, SolutionTable>;
  /** `{name, target, cascade}` by `[table, column]` in lowercase. */
  relationships: Map<string, { key: [string, string]; items: Dict[] }>;
  /** `{tables, intersect, searchable}` of the many-to-many relationships, by name. */
  manyToMany: Map<string, Dict>;
  /** `[where, what]`: what dvac metadata never manages, listed so that nothing is silent. */
  outOfModel: OutOfModel[];
  /** Tables that travel without metadata (forms, views only). */
  noMetadata: string[];
}

export type OutOfModel = { table: string | null; where: string; what: string };

export interface Solution extends SolutionContent {
  uniqueName: string | null;
  prefix: string;
  lcid: number;
  languages: number[];
}

export const relationshipKey = (table: string, column: string): string => JSON.stringify([table, column]);

/** {LCID: text} of the localized labels under an element (empty texts dropped). */
export function texts(parent: XmlElement | null, tag: string): Dict {
  const out: Dict = new Map();
  for (const e of parent?.iter(tag) ?? []) {
    const lcid = e.get('languagecode');
    const text = e.get('description');
    if (lcid && text && strip(text)) setItem(out, toInt(lcid), text);
  }
  return out;
}

export const integerOf = (v: string | null): number | null => (v ? Number(toInt(v)) : null);

export function numberOf(v: string | null): Value {
  if (!v) return null;
  const f = toFloat(v);
  return Number.isInteger(f.value) ? toInt(f) : f;
}

export function readSolution(folder: string): Solution {
  const dir = plainPath(folder);
  const { root, manifest } = solutionManifest(dir);
  const solution: Solution = {
    uniqueName: manifest.findText('UniqueName'),
    prefix: (manifest.findText('Publisher/CustomizationPrefix') ?? '').toLowerCase(),
    lcid: integerOf(root.get('languagecode')) || 1033,
    languages: [],
    choices: new Map(),
    tables: new Map(),
    relationships: new Map(),
    noMetadata: [],
    outOfModel: [],
    manyToMany: new Map(),
  };
  const customizations = path.join(dir, 'Other', 'Customizations.xml');
  if (isFile(customizations)) {
    solution.languages = [...xmlRoot(customizations).iter('Language')]
      .filter((l) => strip(l.text))
      .map((l) => Number(toInt(l.text)));
  }
  for (const file of listFiles(path.join(dir, 'OptionSets'), '.xml')) readChoice(solution, xmlRoot(file));
  for (const file of listFiles(path.join(dir, 'Other', 'Relationships'), '.xml')) {
    for (const r of xmlRoot(file).iter('EntityRelationship')) readRelationship(solution, r);
  }
  const entitiesDir = path.join(dir, 'Entities');
  for (const name of listNames(entitiesDir)) {
    const file = path.join(entitiesDir, name, 'Entity.xml');
    if (isDir(path.join(entitiesDir, name)) && isFile(file)) readTable(solution, name, file);
  }
  readRootComponents(solution, manifest);
  return solution;
}

/** Kinds of solution components, by type: those another command manages, then the usual ones. */
const COMPONENT_KINDS: Record<string, string> = {
  20: 'security role (see dvac security)', 90: 'plug-in type (see dvac plugins)', 91: 'plug-in assembly (see dvac plugins)',
  92: 'plug-in step (see dvac plugins)', 24: 'form', 26: 'view', 29: 'process or flow', 31: 'report', 36: 'email template',
  59: 'chart', 60: 'form or dashboard', 61: 'web resource', 62: 'site map', 66: 'custom control', 70: 'column security profile',
  80: 'app', 95: 'service endpoint', 300: 'canvas app', 380: 'environment variable definition', 381: 'environment variable value',
};
/** Tables, columns, Choices, relationships and keys: read above. */
const READ_COMPONENTS = ['1', '2', '9', '10', '14'];

function readRootComponents(solution: Solution, manifest: XmlElement): void {
  const counts = new Map<string, number>();
  for (const c of manifest.find('RootComponents')?.children ?? []) {
    const type = c.get('type') ?? '?';
    if (!READ_COMPONENTS.includes(type)) counts.set(type, (counts.get(type) ?? 0) + 1);
  }
  for (const [type, count] of sortBy(counts, ([t]) => t)) {
    const kind = Object.hasOwn(COMPONENT_KINDS, type) ? COMPONENT_KINDS[type] : `component of type ${type}`;
    solution.outOfModel.push({ table: null, where: `solution ${solution.uniqueName ?? '?'}`, what: `${count} × ${kind ?? ''}` });
  }
}

/** `[{value, label, color}]` of the options of a Choice. */
export const readOptions = (options: XmlElement | null): Dict[] => (options?.children ?? []).map((o) =>
  dict({ value: toInt(o.get('value')), label: texts(o.find('labels'), 'label'), color: o.get('Color') || null }));

function readChoice(solution: Solution, root: XmlElement): void {
  const type = root.findText('OptionSetType');
  if (root.findText('IsGlobal') !== '1' || type !== 'picklist') {
    solution.outOfModel.push({ table: null, where: `choice ${root.get('Name') ?? '?'}`, what: `not a global list of options (${type ?? '?'})` });
    return;
  }
  const options = readOptions(root.find('options'));
  solution.choices.set(
    root.get('Name') ?? '',
    dict({
      label: texts(root.find('displaynames'), 'displayname'),
      description: texts(root.find('Descriptions'), 'Description'),
      options,
    }),
  );
}

function readRelationship(solution: Solution, r: XmlElement): void {
  const type = r.findText('EntityRelationshipType');
  const tables = [r.findText('FirstEntityName'), r.findText('SecondEntityName')].filter((t) => t !== null);
  if (type === 'ManyToMany' && tables.length === 2) {
    const searchable = r.findText('IsValidForAdvancedFind');
    solution.manyToMany.set(r.get('Name') ?? '', dict({
      tables, intersect: r.findText('IntersectEntityName'), searchable: searchable === null ? null : searchable === '1',
    }));
    return;
  }
  if (type !== 'OneToMany') {
    solution.outOfModel.push({
      table: null, where: `relationship ${r.get('Name') ?? '?'}`,
      what: `type '${type ?? '?'}'${type === 'ManyToMany' ? ' without its two tables' : ''}`,
    });
    return;
  }
  const table = (r.findText('ReferencingEntityName') ?? '').toLowerCase();
  const column = (r.findText('ReferencingAttributeName') ?? '').toLowerCase();
  const id = relationshipKey(table, column);
  const found = solution.relationships.get(id) ?? { key: [table, column], items: [] };
  const cascade = CASCADE_ACTIONS.map((a): [Value, Value] => [
    a, cascadeValueFromApi(r.findText(`Cascade${cascadeApiKey(a)}`)) ?? 'none',
  ]);
  found.items.push(
    dict({ name: r.get('Name'), target: r.findText('ReferencedEntityName') ?? '', cascade: new Map(cascade) }),
  );
  solution.relationships.set(id, found);
}

/** Folders of a table next to its Entity.xml, by what they hold. */
const TABLE_FOLDERS: [folder: string, what: string][] = [['FormXml', 'form'], ['SavedQueries', 'view'], ['Visualizations', 'chart']];

function readTable(solution: Solution, folder: string, file: string): void {
  const root = xmlRoot(file);
  const held = TABLE_FOLDERS.flatMap(([name, what]) => {
    const dir = path.join(path.dirname(file), name);
    const count = isDir(dir) ? fs.readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith('.xml')).length : 0;
    return count ? [`${count} ${what}(s)`] : [];
  });
  if (held.length) {
    const name = root.find('EntityInfo/entity')?.get('Name') || strip(root.findText('Name') || folder);
    solution.outOfModel.push({ table: name.toLowerCase(), where: `table ${name}`, what: held.join(', ') });
  }
  const entity = root.find('EntityInfo/entity');
  if (!entity) {
    solution.noMetadata.push(strip(root.findText('Name') || folder));
    return;
  }
  const formulas = new Map<string, string>();
  for (const f of listFiles(path.join(path.dirname(file), 'Formulas'), '.yaml')) {
    const text = decodeUtf8(fs.readFileSync(f)).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    for (const [name, formula] of entries(loadYaml(text))) formulas.set(str(name).toLowerCase(), str(formula));
  }
  solution.tables.set(entity.get('Name') || strip(root.findText('Name') ?? ''), { entity, formulas });
}

// ------------------------------------------------------------------------- //
// Several solutions
// ------------------------------------------------------------------------- //
/** Comparable form of an XML element, whitespace aside. */
function canonical(e: XmlElement): unknown[] {
  return [e.tag, sortBy(e.attributes, ([k]) => k), strip(e.text), e.children.map(canonical)];
}

const physicalName = (attribute: XmlElement): string => (attribute.get('PhysicalName') ?? '').toLowerCase();

/** One view of several solutions; a component described differently twice is an error. */
export function mergeSolutions(solutions: readonly Solution[]): SolutionContent {
  const merged: SolutionContent = { choices: new Map(), tables: new Map(), relationships: new Map(), manyToMany: new Map(), outOfModel: [], noMetadata: [] };
  const conflicts = new Set<string>();
  for (const solution of solutions) {
    for (const found of solution.outOfModel) {
      if (!merged.outOfModel.some((o) => equal([o.where, o.what], [found.where, found.what]))) merged.outOfModel.push(found);
    }
    for (const [name, choice] of solution.choices) {
      const other = merged.choices.get(name);
      if (other === undefined) merged.choices.set(name, choice);
      else if (!equal(other, choice)) conflicts.add(`choice ${name}`);
    }
    for (const [id, relationship] of solution.relationships) {
      const other = merged.relationships.get(id);
      if (other === undefined) merged.relationships.set(id, relationship);
      else if (!equal(other.items, relationship.items)) {
        conflicts.add(`relationship (${relationship.key.map(repr).join(', ')})`);
      }
    }
    for (const [name, relationship] of solution.manyToMany) {
      const other = merged.manyToMany.get(name);
      if (other === undefined) merged.manyToMany.set(name, relationship);
      else if (!equal(other, relationship)) conflicts.add(`relationship ${name}`);
    }
    for (const [name, table] of solution.tables) {
      const other = merged.tables.get(name);
      if (other === undefined) {
        merged.tables.set(name, { entity: table.entity.clone(), formulas: new Map(table.formulas) });
        continue;
      }
      // The same table in two solutions: columns are added, never redefined.
      const known = new Map([...other.entity.iter('attribute')].map((a) => [physicalName(a), a]));
      for (const attribute of table.entity.iter('attribute')) {
        const previous = known.get(physicalName(attribute));
        if (previous === undefined) other.entity.find('attributes')?.children.push(attribute);
        else if (JSON.stringify(canonical(previous)) !== JSON.stringify(canonical(attribute))) {
          conflicts.add(`column ${name}.${str(attribute.get('PhysicalName'))}`);
        }
      }
      const keyName = (k: XmlElement): string => (k.findText('Name') || k.findText('LogicalName') || '').toLowerCase();
      const keys = new Set([...other.entity.iter('EntityKey')].map(keyName));
      other.entity.children.push(...[...table.entity.iter('EntityKey')].filter((k) => !keys.has(keyName(k))));
      for (const [column, formula] of table.formulas) other.formulas.set(column, formula);
    }
  }
  merged.noMetadata = [...new Set(solutions.flatMap((s) => s.noMetadata))].filter((n) => !merged.tables.has(n));
  if (conflicts.size) {
    throw new SolutionError(`described differently by two solutions: ${sortText(conflicts).join(', ')}`);
  }
  return merged;
}

/** Entries sorted by name, letter case aside (stable). */
export const byName = <T>(items: ReadonlyMap<string, T>): [string, T][] =>
  [...items].sort(([a], [b]) => compareText(a.toLowerCase(), b.toLowerCase()));
