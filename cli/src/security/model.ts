/** The security model: one `*.dv.security.yaml` file per role, with its complete privilege set. */
import * as path from 'node:path';
import { listFiles } from '../core/files.ts';
import { loadYamlFile } from '../core/model.ts';
import { attributeError, entries, get, isDict, item, keyError, lower, sortBy, str, strip, truthy } from '../core/python.ts';
import type { Dict, Value } from '../core/python.ts';

export const EXT = '.dv.security.yaml';
export const META_FILE = `_meta${EXT}`;
export const ROLES_DIR = 'roles';

/** Access levels, narrowest scope first. */
export const LEVELS = ['user', 'business_unit', 'parent_child', 'organization'] as const;
/** Access level → PrivilegeDepth. */
export const LEVEL_TO_API: Record<string, string> = {
  user: 'Basic', business_unit: 'Local', parent_child: 'Deep', organization: 'Global',
};
export const LEVEL_FROM_API: Record<string, string> = {
  Basic: 'user', Local: 'business_unit', Deep: 'parent_child', Global: 'organization',
};
/** Table privilege in the model → SecurityPrivilegeMetadata.PrivilegeType, in role-editor order. */
export const VERB_TO_TYPE: Record<string, string> = {
  create: 'Create', read: 'Read', write: 'Write', delete: 'Delete', append: 'Append', append_to: 'AppendTo',
  assign: 'Assign', share: 'Share',
};
export const VERBS = Object.keys(VERB_TO_TYPE);
/** Member's privilege inheritance → `isinherited`. */
export const INHERITANCE_TO_API: Record<string, number> = { team_only: 0, direct_and_team: 1 };

export const inheritanceFromApi = (value: Value): string | null =>
  Object.keys(INHERITANCE_TO_API).find((name) => INHERITANCE_TO_API[name] === value) ?? null;

export function typeOf(verb: Value): string {
  const type = typeof verb === 'string' && Object.hasOwn(VERB_TO_TYPE, verb) ? VERB_TO_TYPE[verb] : undefined;
  if (type === undefined) throw keyError(verb);
  return type;
}

export interface Role {
  /** `roles/<name>.dv.security.yaml` */
  file: string;
  spec: Dict;
}

export interface Model {
  meta: Value;
  roles: Role[];
}

export const roleFiles = (modelDir: string): string[] => listFiles(path.join(modelDir, ROLES_DIR), EXT);

/** Dataverse compares role names without regard to case. */
export function roleKey(name: Value): string {
  if (!truthy(name)) return '';
  if (typeof name !== 'string') throw attributeError(name, 'strip');
  return strip(name).toLowerCase();
}

/** File name of a new role. */
export const roleSlug = (name: string): string =>
  name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'role';

export function loadModel(modelDir: string): Model {
  const meta = loadYamlFile(path.join(modelDir, META_FILE));
  const roles: Role[] = [];
  for (const file of roleFiles(modelDir)) {
    const spec = loadYamlFile(file);
    if (isDict(spec)) roles.push({ file: `${ROLES_DIR}/${path.basename(file)}`, spec });
  }
  return { meta: truthy(meta) ? meta : new Map(), roles };
}

export const solutionName = (meta: Value): string => str(item(meta, 'solution'));

/** A privilege a role file grants: on a table, or by its name. */
export interface Declared {
  /** `account.read`, or the name of the privilege. */
  source: string;
  on: { table: string; verb: string } | { privilege: string };
  level: string;
}

/** Every privilege a role file grants. `none` is skipped. The validation accepts a name that is not a
 * text, as the Python tool does: the commands that use it stop here. */
export function declaredPrivileges(spec: Value): Declared[] {
  const byKey = (v: Value): [Value, Value][] => sortBy(entries(v), ([k]) => (lower(k), str(k)));
  const out: Declared[] = [];
  for (const [table, verbs] of byKey(get(spec, 'tables'))) {
    for (const [verb, level] of byKey(verbs)) {
      if (level !== 'none') out.push({ source: `${str(table)}.${str(verb)}`, on: { table: lower(table), verb: str(verb) }, level: str(level) });
    }
  }
  for (const [name, level] of byKey(get(spec, 'privileges'))) {
    if (level !== 'none') out.push({ source: str(name), on: { privilege: str(name) }, level: str(level) });
  }
  return out;
}
