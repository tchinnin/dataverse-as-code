/** `dvac security export`: writes the role file of an existing role. Read-only on the server. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Args } from '../core/args.ts';
import { envFlags, repeatedEnvFlags } from '../core/command.ts';
import { customizationEnvironment, findRepoRoot } from '../core/env.ts';
import { ExitError } from '../core/errors.ts';
import { plainPath, writeNativeText } from '../core/files.ts';
import { findModelDir } from '../core/model.ts';
import { commandLine, green, print, printStatus } from '../core/output.ts';
import { dict, elements, get, item, lower, sortBy, str, strip, truthy } from '../core/python.ts';
import type { Dict, Value } from '../core/python.ts';
import type { Connect } from '../core/reconcile.ts';
import { dumpYaml } from '../core/yaml/dump.ts';
import { EXT, META_FILE, ROLES_DIR, VERBS, VERB_TO_TYPE, inheritanceFromApi, loadModel, roleKey, roleSlug } from './model.ts';
import { rolePrivileges, rootBusinessUnit } from './server.ts';
import type { Held } from './server.ts';

const HEADER =
  '# Adopted from the environment by dvac security export.\n' +
  "# This file is the role's COMPLETE privilege set: a privilege it doesn't list is revoked by apply.\n";

type OnTable = { table: string; verb: string };

/** The role file describing exactly what the role holds. The privileges of a table go under
 * `tables:`, the others under `privileges:`. */
function adoptDocument(role: Dict, held: ReadonlyMap<string, Held>, onTable: ReadonlyMap<string, OnTable>): string {
  const doc: Dict = new Map([...role].filter(([, value]) => truthy(value)));
  const tables = new Map<string, Map<string, string>>();
  const named = new Map<string, string>();
  for (const [id, { name, depth }] of held) {
    const place = onTable.get(id);
    if (!place) named.set(name, depth);
    else tables.set(place.table, (tables.get(place.table) ?? new Map<string, string>()).set(place.verb, depth));
  }
  if (tables.size) {
    doc.set('tables', dict(sortBy(tables, ([t]) => t).map(([t, verbs]): [Value, Value] => [
      t, dict([...verbs].sort(([a], [b]) => VERBS.indexOf(a) - VERBS.indexOf(b))),
    ])));
  }
  if (named.size) doc.set('privileges', dict(sortBy(named, ([n]) => n.toLowerCase())));
  return HEADER + dumpYaml(doc);
}

export async function exportCommand(args: Args, open: Connect): Promise<number> {
  const [given, name] = [args.need('path'), args.need('name')];
  const modelDir = findModelDir(given, META_FILE);
  if (modelDir === null) {
    throw new ExitError(
      `ERROR: no ${META_FILE} found at or above ${given} → create ${given}/${META_FILE} (version, solution) first`,
    );
  }
  const key = roleKey(name);
  const known = loadModel(modelDir).roles.find(({ spec }) => roleKey(get(spec, 'name')) === key);
  if (known) throw new ExitError(`ERROR: role '${name}' is already described in ${known.file}`);
  const out = args.text('out') ? plainPath(args.need('out')) : path.join(modelDir, ROLES_DIR, `${roleSlug(name)}${EXT}`);
  if (fs.existsSync(out)) throw new ExitError(`ERROR: ${out} already exists → pass --out with another file name`);

  const flags = envFlags(args);
  const env = customizationEnvironment(findRepoRoot(modelDir), flags);
  const api = open(env);
  const businessUnit = await rootBusinessUnit(api);
  const rows = await api.getAll(
    `roles?$select=roleid,name,description,isinherited&$filter=_businessunitid_value eq ${businessUnit}`,
  );
  const [row, ...twins] = rows.filter((r) => roleKey(get(r, 'name')) === key);
  if (row === undefined || twins.length) {
    const count = row === undefined ? 0 : twins.length + 1;
    throw new ExitError(`ERROR: ${count} role(s) named '${name}' in the root business unit of ${env.url}`);
  }
  const role = dict({
    name: strip(str(item(row, 'name'))), description: get(row, 'description'),
    member_inheritance: inheritanceFromApi(get(row, 'isinherited')),
  });
  const { held } = await rolePrivileges(api, lower(item(row, 'roleid')));
  const onTable = new Map<string, OnTable>();
  for (const table of await api.getAll('EntityDefinitions?$select=LogicalName,Privileges')) {
    for (const p of elements(get(table, 'Privileges'))) {
      const verb = VERBS.find((v) => VERB_TO_TYPE[v] === get(p, 'PrivilegeType'));
      if (verb) onTable.set(lower(item(p, 'PrivilegeId')), { table: str(item(table, 'LogicalName')), verb });
    }
  }
  writeNativeText(out, adoptDocument(role, held, onTable));
  print(green(`Written ${out} — ${held.size} privilege(s).`));
  printStatus('written', { next: commandLine('security', 'plan', modelDir, ...repeatedEnvFlags(flags)) });
  return 0;
}
