/** Reads solutions unpacked in the repo (`pac solution unpack` XML layout). Never writes in them. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { OperationError } from '../../core/errors.ts';
import { decodeUtf8, isDir, isFile, listFiles, listNames, plainPath } from '../../core/files.ts';
import {
  PyError, compareText, dict, entries, equal, repr, setItem, sortBy, sortText, str, strip, toFloat, toInt,
} from '../../core/python.ts';
import type { Dict, Value } from '../../core/python.ts';
import { readXml } from '../../core/xml.ts';
import type { XmlElement } from '../../core/xml.ts';
import { loadYaml } from '../../core/yaml/load.ts';
import { CASCADE_ACTIONS, cascadeApiKey, cascadeValueFromApi } from '../cascade.ts';

/** A solution the tool cannot read consistently. */
export class SolutionError extends OperationError {}

function xmlRoot(file: string): XmlElement {
  try {
    return readXml(file);
  } catch (error) {
    if (error instanceof PyError && error.kind === 'ParseError') throw new SolutionError(error.message);
    throw error;
  }
}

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
}

export interface Solution extends SolutionContent {
  uniqueName: string | null;
  prefix: string;
  lcid: number;
  languages: number[];
  /** Tables that travel without metadata (forms, views only). */
  noMetadata: string[];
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
  const manifestFile = path.join(dir, 'Other', 'Solution.xml');
  if (!isFile(manifestFile)) throw new SolutionError(`${dir}: no Other/Solution.xml — not an unpacked solution`);
  const root = xmlRoot(manifestFile);
  const manifest = root.find('SolutionManifest');
  const solution: Solution = {
    uniqueName: manifest?.findText('UniqueName') ?? null,
    prefix: (manifest?.findText('Publisher/CustomizationPrefix') ?? '').toLowerCase(),
    lcid: integerOf(root.get('languagecode')) || 1033,
    languages: [],
    choices: new Map(),
    tables: new Map(),
    relationships: new Map(),
    noMetadata: [],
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
  return solution;
}

function readChoice(solution: Solution, root: XmlElement): void {
  if (root.findText('IsGlobal') !== '1' || root.findText('OptionSetType') !== 'picklist') return;
  const options = (root.find('options')?.children ?? []).map((o) =>
    dict({ value: toInt(o.get('value')), label: texts(o.find('labels'), 'label'), color: o.get('Color') || null }),
  );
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
  if (r.findText('EntityRelationshipType') !== 'OneToMany') return;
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

function readTable(solution: Solution, folder: string, file: string): void {
  const root = xmlRoot(file);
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
  const merged: SolutionContent = { choices: new Map(), tables: new Map(), relationships: new Map() };
  const conflicts = new Set<string>();
  for (const solution of solutions) {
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
      for (const [column, formula] of table.formulas) other.formulas.set(column, formula);
    }
  }
  if (conflicts.size) {
    throw new SolutionError(`described differently by two solutions: ${sortText(conflicts).join(', ')}`);
  }
  return merged;
}

/** Entries sorted by name, letter case aside (stable). */
export const byName = <T>(items: ReadonlyMap<string, T>): [string, T][] =>
  [...items].sort(([a], [b]) => compareText(a.toLowerCase(), b.toLowerCase()));
