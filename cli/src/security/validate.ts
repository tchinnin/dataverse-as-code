/** Offline validation: structure (JSON Schema), then the names that must be unique. */
import * as path from 'node:path';
import metaSchema from '../../schemas/security/meta.schema.json' with { type: 'json' };
import roleSchema from '../../schemas/security/role.schema.json' with { type: 'json' };
import { listNames, isDir } from '../core/files.ts';
import { findModelDir, loadYamlFile, schemaOf, structural } from '../core/model.ts';
import { get, has, isDict, sortText, str, strip } from '../core/python.ts';
import type { Dict, Value } from '../core/python.ts';
import { Report } from '../core/report.ts';
import { EXT, META_FILE, ROLES_DIR, roleFiles, roleKey } from './model.ts';

const META = schemaOf(metaSchema);
const ROLE = schemaOf(roleSchema);

/** Keys of a mapping; the structural validation reports any other value. */
const names = (v: Value): Value[] => (isDict(v) ? [...v.keys()] : []);

export function validateRole(report: Report, data: Dict, where: string): void {
  structural(report, data, ROLE, where);
  const name = get(data, 'name');
  if (typeof name === 'string' && name !== strip(name)) report.error(where, 'name must not start or end with spaces');
  const privileges = new Map<string, Value>();
  for (const privilege of names(get(data, 'privileges'))) {
    const low = str(privilege).toLowerCase();
    if (privileges.has(low)) {
      report.error(where, `privilege '${str(privilege)}' is listed twice ('${str(privileges.get(low))}' — names are case-insensitive)`);
    }
    privileges.set(low, privilege);
  }
  const tables = new Map<string, Value>();
  for (const table of names(get(data, 'tables'))) {
    const low = str(table).toLowerCase();
    if (tables.has(low)) report.error(where, `table '${str(table)}' is listed twice ('${str(tables.get(low))}')`);
    tables.set(low, table);
  }
}

export function validateModel(modelDir: string): Report {
  const report = new Report();
  const meta = loadYamlFile(path.join(modelDir, META_FILE));
  if (!isDict(meta)) {
    report.error(META_FILE, 'root must be a YAML mapping');
    return report;
  }
  structural(report, meta, META, META_FILE);
  const files = new Map<string, string>();
  for (const file of roleFiles(modelDir)) {
    const where = `${ROLES_DIR}/${path.basename(file)}`;
    const data = loadYamlFile(file);
    if (!isDict(data)) {
      report.error(where, 'root must be a YAML mapping');
      continue;
    }
    validateRole(report, data, where);
    const name = get(data, 'name');
    const key = typeof name === 'string' ? roleKey(name) : '';
    if (!key) continue;
    const other = files.get(key);
    if (other === undefined) files.set(key, where);
    else {
      report.error(where, `role '${str(name)}' is already described in ${other} (role names are unique, case-insensitive)`);
    }
  }
  for (const name of sortText(listNames(modelDir, EXT))) {
    if (name !== META_FILE) report.error(name, `role files belong in ${ROLES_DIR}/ — this file is ignored by plan`);
  }
  return report;
}

/** Validates the model a path belongs to, or the file alone when it has no _meta file above it. */
export function validatePath(file: string): Report {
  const modelDir = findModelDir(file, META_FILE);
  if (modelDir !== null) return validateModel(modelDir);
  const report = new Report();
  const name = path.basename(file);
  if (isDir(file)) {
    report.error(name, `no ${META_FILE} in this folder — give the folder of the model, or one of its files`);
    return report;
  }
  const data = loadYamlFile(file);
  if (!isDict(data)) {
    report.error(name, 'root must be a YAML mapping');
    return report;
  }
  if (has(data, 'solution')) structural(report, data, META, name);
  else if (has(data, 'name')) validateRole(report, data, name);
  else report.error(name, 'unrecognised file (neither _meta nor a role)');
  report.warn(name, `no ${META_FILE} found above this file — cross-file checks skipped`);
  return report;
}
