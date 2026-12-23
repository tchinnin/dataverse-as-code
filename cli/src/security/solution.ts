/** The role files and unpacked solutions: what `import` writes, what `compare` finds. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDir, isFile, listFiles, listNames, plainPath, readText } from '../core/files.ts';
import { loadYamlFile } from '../core/model.ts';
import {
  PyError, compareText, dict, elements, entries, equal, get, has, isDict, item, lower, repr, sortBy, sortText, str,
  strip, toInt, truthy,
} from '../core/python.ts';
import type { Dict, Value } from '../core/python.ts';
import { SolutionError, headerOf, solutionManifest, splitNames, xmlRoot } from '../core/solution.ts';
import type { Built, Comparison, SolutionOptions } from '../core/solution.ts';
import { dumpYaml } from '../core/yaml/dump.ts';
import { loadYaml } from '../core/yaml/load.ts';
import {
  EXT, LEVEL_FROM_API, META_FILE, ROLES_DIR, VERBS, VERB_TO_TYPE, declaredPrivileges, inheritanceFromApi, roleFiles, roleKey,
  roleSlug, typeOf,
} from './model.ts';

const HEADER =
  '# Imported from the unpacked solution by dvac security import.\n' +
  "# This file is the role's COMPLETE privilege set: a privilege it doesn't list is revoked by apply.\n";

/** Longest type first, so that prvAppendTo… is not read as prvAppend + "To…". */
const PREFIXES = Object.entries(VERB_TO_TYPE)
  .sort(([, a], [, b]) => b.length - a.length)
  .map(([verb, type]) => ({ verb, prefix: `prv${type}`.toLowerCase() }));

// ------------------------------------------------------------------------- //
// Reading the unpacked solutions
// ------------------------------------------------------------------------- //
interface SolutionRole {
  name: string;
  /** Access level by privilege name. */
  privileges: Map<string, string>;
  /** Null when the XML doesn't hold them: they are not compared, nor written. */
  description: string | null;
  member_inheritance: string | null;
}

interface SolutionContent {
  /** Lowercase names of the tables of the solution. */
  tables: Set<string>;
  roles: Map<string, SolutionRole>;
  skipped: [string, string][];
}

interface Solution extends SolutionContent {
  uniqueName: string | null;
}

function readSolution(folder: string): Solution {
  const dir = plainPath(folder);
  const solution: Solution = {
    uniqueName: solutionManifest(dir).manifest.findText('UniqueName'),
    tables: new Set(), roles: new Map(), skipped: [],
  };
  const entities = path.join(dir, 'Entities');
  for (const name of listNames(entities)) {
    const file = path.join(entities, name, 'Entity.xml');
    if (isDir(path.join(entities, name)) && isFile(file)) solution.tables.add(strip(xmlRoot(file).findText('Name') || name).toLowerCase());
  }
  for (const file of listFiles(path.join(dir, 'Roles'), '.xml')) readRole(solution, file);
  return solution;
}

function readRole(solution: Solution, file: string): void {
  const [role] = xmlRoot(file).iter('Role');
  const name = strip(role?.get('name') ?? '');
  if (!role || !name) {
    solution.skipped.push([`Roles/${path.basename(file)}`, 'no <Role name=…> element']);
    return;
  }
  const privileges = new Map<string, string>();
  for (const p of role.iter('RolePrivilege')) {
    const privilege = p.get('name');
    if (!privilege) continue;
    const depth = p.get('level');
    const level = Object.hasOwn(LEVEL_FROM_API, depth ?? '') ? LEVEL_FROM_API[depth ?? ''] : undefined;
    if (level === undefined) solution.skipped.push([`role ${name}`, `privilege ${privilege}: level '${str(depth)}' unknown`]);
    else privileges.set(privilege, level);
  }
  const inherited = strip(role.findText('IsInherited') ?? '');
  solution.roles.set(roleKey(name), {
    name, privileges, description: role.findText('Description'),
    member_inheritance: /^\d+$/.test(inherited) ? inheritanceFromApi(toInt(inherited)) : null,
  });
}

const sameRole = (a: SolutionRole, b: SolutionRole): boolean =>
  a.name === b.name && equal(dict([...a.privileges]), dict([...b.privileges])) && a.description === b.description &&
  a.member_inheritance === b.member_inheritance;

/** One view of several solutions; a role described differently twice is an error. */
function mergeSolutions(solutions: readonly Solution[]): SolutionContent {
  const merged: SolutionContent = { tables: new Set(), roles: new Map(), skipped: [] };
  for (const { tables, roles, skipped } of solutions) {
    for (const table of tables) merged.tables.add(table);
    merged.skipped.push(...skipped);
    for (const [key, role] of roles) {
      const other = merged.roles.get(key);
      if (!other) merged.roles.set(key, role);
      else if (!sameRole(other, role)) throw new SolutionError(`role '${role.name}' is described differently by two solutions`);
    }
  }
  return merged;
}

const privilegeName = (table: Value, verb: Value): string => `prv${typeOf(verb)}${str(table)}`;

const verbOf = (name: string): string | undefined => PREFIXES.find(({ prefix }) => name.toLowerCase().startsWith(prefix))?.verb;
const MAYBE_DECLARED = 'may be one of the table privileges the role file lists';

/** `prv<Verb><table>` → table and verb when it is a known table, else null. */
function splitPrivilege(name: string, tables: ReadonlySet<string>): { table: string; verb: string } | null {
  const low = name.toLowerCase();
  for (const { verb, prefix } of PREFIXES) {
    const table = low.slice(prefix.length);
    if (low.startsWith(prefix) && tables.has(table)) return { table, verb };
  }
  return null;
}

// ------------------------------------------------------------------------- //
// Existing model
// ------------------------------------------------------------------------- //
interface ExistingRole {
  file: string;
  text: string;
  doc: Dict;
}

function existingRoles(modelDir: string): Map<string, ExistingRole> {
  const out = new Map<string, ExistingRole>();
  for (const file of roleFiles(modelDir)) {
    const doc = loadYamlFile(file);
    if (isDict(doc) && typeof get(doc, 'name') === 'string') out.set(roleKey(get(doc, 'name')), { file, text: readText(file), doc });
  }
  return out;
}

const wantedRoles = (value: string | undefined): ((key: string) => boolean) => {
  const names = splitNames(value);
  if (!names?.length) return () => true;
  const wanted = new Set(names.map(roleKey));
  return (key) => wanted.has(key);
};

// ------------------------------------------------------------------------- //
// Import
// ------------------------------------------------------------------------- //
/** `dict(v or {})` */
function mapping(v: Value): Dict {
  if (!truthy(v)) return new Map();
  if (!isDict(v)) throw new PyError('TypeError', 'a mapping was expected');
  return new Map(v);
}

type Place = { table: Value; verb: Value } | { name: Value };

/** The role file of a solution role, keeping what the existing file decides. */
function roleDocument(role: SolutionRole, old: Dict, solutionTables: ReadonlySet<string>, namedTables: ReadonlySet<string>, { kept, skipped }: Built): Dict {
  const doc: Dict = new Map([['name', get(old, 'name', role.name)]]);
  if (role.description) doc.set('description', role.description);
  else if (has(old, 'description')) doc.set('description', get(old, 'description'));
  if (role.member_inheritance && (has(old, 'member_inheritance') || !old.size)) doc.set('member_inheritance', role.member_inheritance);
  else if (has(old, 'member_inheritance')) doc.set('member_inheritance', get(old, 'member_inheritance'));

  const oldTables = new Map(entries(get(old, 'tables')).map(([t, verbs]) => [t, mapping(verbs)]));
  const oldNamed = mapping(get(old, 'privileges'));
  /** Where the file already lists a privilege, by its lowercase name. */
  const places = new Map<string, Place>();
  for (const [table, verbs] of oldTables) {
    for (const verb of verbs.keys()) places.set(privilegeName(table, verb).toLowerCase(), { table, verb });
  }
  for (const name of oldNamed.keys()) places.set(lower(name), { name });
  const held = new Set([...role.privileges.keys()].map(lower));
  const known = new Set([...solutionTables, ...namedTables, ...[...oldTables.keys()].map(lower)]);

  const tables = new Map<Value, Dict>([...oldTables.keys()].map((t) => [t, new Map()]));
  const named: Dict = new Map();
  const setVerb = (table: Value, verb: Value, level: Value): void => {
    tables.set(table, (tables.get(table) ?? new Map<Value, Value>()).set(verb, level));
  };
  // Some table privileges carry another name than their table (prvReadUser on systemuser), unknown offline.
  const unresolved = new Set(declaredPrivileges(old).flatMap(({ on }) => (
    'table' in on && !solutionTables.has(on.table) && !held.has(privilegeName(on.table, on.verb).toLowerCase()) ? [on.verb] : [])));
  const seen = new Set<string>();
  for (const [name, level] of sortBy(role.privileges, ([n]) => n.toLowerCase())) {
    seen.add(name.toLowerCase());
    const place: Place = places.get(name.toLowerCase()) ?? splitPrivilege(name, known) ?? { name };
    const verb = 'name' in place && !places.has(name.toLowerCase()) ? verbOf(name) : undefined;
    if (verb && unresolved.has(verb)) {
      skipped.push([`role ${str(get(doc, 'name'))}`, `${name}: ${level} — ${MAYBE_DECLARED}`]);
      continue;
    }
    if ('table' in place) setVerb(place.table, place.verb, level);
    else named.set(place.name, level);
  }
  const keep = (what: string, level: Value): void => {
    if (level !== 'none') kept.push([`role ${str(get(doc, 'name'))}`, `${what}: ${str(level)} (not in the solution)`]);
  };
  for (const [table, verbs] of oldTables) {
    for (const [verb, level] of verbs) {
      if (seen.has(privilegeName(table, verb).toLowerCase())) continue;
      setVerb(table, verb, level);
      keep(`${str(table)}.${str(verb)}`, level);
    }
  }
  for (const [name, level] of oldNamed) {
    if (seen.has(lower(name))) continue;
    named.set(name, level);
    keep(str(name), level);
  }

  // The order of the file, then the new entries.
  const ordered = (values: Dict, before: Dict, compare: (a: Value, b: Value) => number): Dict => new Map([
    ...[...before.keys()].filter((k) => values.has(k)),
    ...[...values.keys()].filter((k) => !before.has(k)).sort(compare),
  ].map((k) => [k, get(values, k)]));
  const allTables: Dict = new Map();
  for (const table of [...oldTables.keys(), ...sortText([...tables.keys()].filter((t) => !oldTables.has(t)).map(str))]) {
    const verbs = tables.get(table);
    if (!verbs?.size) continue;
    allTables.set(table, ordered(verbs, oldTables.get(table) ?? new Map(), (a, b) => VERBS.indexOf(str(a)) - VERBS.indexOf(str(b))));
  }
  if (allTables.size) doc.set('tables', allTables);
  if (named.size) doc.set('privileges', ordered(named, oldNamed, (a, b) => compareText(lower(a), lower(b))));
  return ordered(doc, old, () => 0);
}

export function build(options: SolutionOptions, modelDir: string): Built {
  const solutions = options.solutions.map(readSolution);
  const merged = mergeSolutions(solutions);
  const existing = existingRoles(modelDir);
  const isWanted = wantedRoles(options.only);
  const named = new Set([...existing.values()].flatMap(({ doc }) => elements(get(doc, 'tables')).map(lower)));

  const built: Built = { changes: [], kept: [], skipped: merged.skipped };
  const metaFile = path.join(modelDir, META_FILE);
  if (!isFile(metaFile)) {
    built.changes.push({
      file: metaFile, before: null, after: dumpYaml(dict({ version: '1.0', solution: solutions[0]?.uniqueName ?? null })),
    });
  }
  const taken = new Set([...existing.values()].map(({ file }) => path.basename(file).toLowerCase()));
  for (const [key, role] of sortBy(merged.roles, ([k]) => k)) {
    if (!isWanted(key)) continue;
    const old = existing.get(key);
    const doc = roleDocument(role, old?.doc ?? new Map(), merged.tables, named, built);
    if (old) {
      const { file, text } = old;
      built.changes.push({ file, before: text, after: equal(loadYaml(text), doc) ? text : headerOf(text) + dumpYaml(doc) });
      continue;
    }
    const name = `${roleSlug(role.name)}${EXT}`;
    const file = path.join(modelDir, ROLES_DIR, name);
    if (taken.has(name) || fs.existsSync(file)) {
      throw new SolutionError(`${file} already describes another role — rename that file, then import again`);
    }
    taken.add(name);
    built.changes.push({ file, before: null, after: HEADER + dumpYaml(doc) });
  }
  for (const [key, { doc }] of sortBy(existing, ([k]) => k)) {
    if (!merged.roles.has(key) && isWanted(key)) {
      built.kept.push([`role ${str(get(doc, 'name'))}`, 'not in the solution — file left as is']);
    }
  }
  return built;
}

// ------------------------------------------------------------------------- //
// Compare
// ------------------------------------------------------------------------- //
export function compare(options: SolutionOptions, modelDir: string): Comparison {
  const merged = mergeSolutions(options.solutions.map(readSolution));
  const existing = existingRoles(modelDir);
  const isWanted = wantedRoles(options.only);
  const c: Comparison = {
    onlySolution: [], onlyModel: [], differs: [], undeclared: [], skipped: merged.skipped.map(([where, why]) => `${where}: ${why}`),
  };
  for (const key of sortText(new Set([...merged.roles.keys(), ...existing.keys()]))) {
    if (!isWanted(key)) continue;
    const role = merged.roles.get(key);
    const spec = existing.get(key)?.doc;
    if (role && spec) compareRole(c, role, spec, merged.tables);
    else if (role) c.onlySolution.push(`role ${role.name} (${role.privileges.size} privilege(s))`);
    else c.onlyModel.push(`role ${str(get(spec ?? new Map(), 'name'))}`);
  }
  return c;
}

function compareRole(c: Comparison, role: SolutionRole, spec: Dict, solutionTables: ReadonlySet<string>): void {
  const where = `role ${str(item(spec, 'name'))}`;
  for (const field of ['description', 'member_inheritance'] as const) {
    const have = role[field];
    if (have === null || (!have && !has(spec, field))) continue; // not carried by the role XML
    if (!has(spec, field)) c.undeclared.push(`${where}.${field} = ${repr(have)}`);
    else if (get(spec, field) !== have) c.differs.push(`${where}.${field}: model=${repr(get(spec, field))}  solution=${repr(have)}`);
  }
  const held = new Map([...role.privileges].map(([name, level]) => [name.toLowerCase(), { name, level }]));
  /** Types of the table privileges whose name is not known offline. */
  const unresolved = new Set<string>();
  for (const { source, on, level } of declaredPrivileges(spec)) {
    const expected = 'table' in on ? privilegeName(on.table, on.verb) : on.privilege;
    const found = held.get(expected.toLowerCase());
    held.delete(expected.toLowerCase());
    if (found) {
      if (found.level !== level) c.differs.push(`${where}: ${source}: model=${level}  solution=${found.level}`);
    } else if ('table' in on && !solutionTables.has(on.table)) {
      unresolved.add(on.verb);
      c.skipped.push(
        `${where}: ${source} — the privilege name of '${on.table}' is not known offline (looked for ${expected}); plan compares it`,
      );
    } else c.onlyModel.push(`${where}: ${source}: ${level}`);
  }
  for (const [low, { name, level }] of sortBy(held, ([k]) => k)) {
    const verb = verbOf(low);
    if (verb && unresolved.has(verb)) c.skipped.push(`${where}: ${name}: ${level} — ${MAYBE_DECLARED}`);
    else c.onlySolution.push(`${where}: ${name}: ${level}`);
  }
}
