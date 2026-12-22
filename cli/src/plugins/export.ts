/** `dvac plugins export`: the YAML of registrations that already exist, to adopt them. */
import { checkSolution, odataText } from '../core/api.ts';
import type { Args } from '../core/args.ts';
import { envFlags } from '../core/command.ts';
import { customizationEnvironment, findRepoRoot } from '../core/env.ts';
import { ExitError } from '../core/errors.ts';
import { plainPath, writeNativeText } from '../core/files.ts';
import { green, print } from '../core/output.ts';
import { dict, equal, get, lower, sortBy, truthy } from '../core/python.ts';
import type { Dict, Value } from '../core/python.ts';
import type { Connect } from '../core/reconcile.ts';
import { dumpYaml } from '../core/yaml/dump.ts';
import { PARAM_SECTIONS, defaultMessageProperty, stepName } from './model.ts';
import type { CustomApi, Image, Param, Section, Step, UnitKind } from './model.ts';
import { readCustomApi, readUnit } from './server.ts';

export const SCHEMA_LINE = '# yaml-language-server: $schema=https://raw.githubusercontent.com/tchinnin/dataverse-as-code/main/cli/schemas/plugins/plugin.schema.json\n';

const UNIT_NAME = /^[A-Za-z][A-Za-z0-9_.]*$/;

/** Steps and Custom APIs with every field, as the server and the unpacked solutions hold them. */
export type FullStep = Required<Omit<Step, 'images'>> & { images: Map<string, Image> };
export type FullApi = Required<Omit<CustomApi, Section>> & Record<Section, Map<string, Param>>;

/** A mapping of the entries that are wanted. */
const mapping = (fields: readonly (readonly [string, Value, boolean?])[]): Dict =>
  dict(fields.filter(([, , wanted = true]) => wanted).map(([name, value]): [Value, Value] => [name, value]));

const byName = <T extends { name: string }>(values: Iterable<T>): T[] => sortBy(values, (v) => v.name.toLowerCase());

function imageDocument(image: Image, message: string): Dict {
  const { name, alias, attributes, message_property: property } = image;
  return mapping([
    ['name', name],
    ['alias', alias, truthy(alias) && alias !== name],
    ['type', image.type],
    ['attributes', attributes, attributes.length > 0],
    ['message_property', property, property !== defaultMessageProperty(message)],
  ]);
}

function stepDocument(step: FullStep): Dict {
  const images = byName(step.images.values()).map((i) => imageDocument(i, step.message));
  const doc = mapping([
    ['plugin', step.plugin],
    ['message', step.message],
    ['table', step.table, step.table !== null],
    ['stage', step.stage],
    ['mode', step.mode],
    ['rank', step.rank, !equal(step.rank, 1)],
    ['filtering_attributes', step.filtering_attributes, step.filtering_attributes.length > 0],
    ['configuration', step.configuration, truthy(step.configuration)],
    ['description', step.description, truthy(step.description)],
    ['async_auto_delete', true, truthy(step.async_auto_delete) && step.mode === 'async'],
    ['enabled', false, !truthy(step.enabled)],
    ['images', images, images.length > 0],
  ]);
  return step.name === stepName(doc) ? doc : new Map([['name', step.name], ...doc]);
}

function paramDocument(param: Param, section: Section): Dict {
  const { uniquename, display_name: displayName = null, description = null } = param;
  return mapping([
    ['type', param.type],
    ['optional', true, section === 'request' && param.optional === true],
    ['table', param.table, param.table !== null],
    ['display_name', displayName, truthy(displayName) && displayName !== uniquename],
    ['description', description, truthy(description) && description !== displayName && description !== uniquename],
  ]);
}

function apiDocument(name: string, api: FullApi): Dict {
  const params = (section: Section): Dict => dict(
    sortBy(api[section].values(), (p) => p.uniquename.toLowerCase()).map((p): [Value, Value] => [p.uniquename, paramDocument(p, section)]),
  );
  return mapping([
    ['plugin', api.plugin, truthy(api.plugin)],
    ['name', api.name, truthy(api.name) && api.name !== name],
    ['display_name', truthy(api.display_name) ? api.display_name : name],
    ['description', api.description, truthy(api.description)],
    ['binding', api.binding],
    ['bound_table', api.bound_table, api.bound_table !== null],
    ['is_function', api.is_function],
    ['allowed_steps', api.allowed_steps],
    ['workflow_enabled', true, api.workflow_enabled],
    ['is_private', true, api.is_private],
    ['execute_privilege', api.execute_privilege, truthy(api.execute_privilege)],
    ...PARAM_SECTIONS.map((section) => [section, params(section), api[section].size > 0] as const),
  ]);
}

export interface Registrations {
  kind: UnitKind;
  name: string;
  id: string | null;
  solution: Value;
  prefix: Value;
  steps: ReadonlyMap<string, FullStep>;
  /** By unique name. */
  apis: ReadonlyMap<string, FullApi>;
}

/** The YAML document of a package or assembly. */
export function exportDocument({ kind, name, id, solution, prefix, steps, apis }: Registrations): Dict {
  const documents = dict(sortBy(apis, ([n]) => n).map(([n, api]): [Value, Value] => [n, apiDocument(n, api)]));
  return mapping([
    ['version', '1.0'],
    ['publisher', dict({ prefix, solution })],
    [kind, dict(kind === 'package'
      ? { name, nupkg: 'bin/Release/*.nupkg', id }
      : { name, dll: `bin/Release/net48/${name}.dll`, id })],
    ['steps', byName(steps.values()).map(stepDocument), steps.size > 0],
    ['custom_apis', documents, documents.size > 0],
  ]);
}

export async function exportCommand(args: Args, open: Connect): Promise<number> {
  const env = customizationEnvironment(findRepoRoot(process.cwd()), envFlags(args));
  const api = open(env);
  const solution = args.need('solution');
  const packageName = args.text('package');
  const assemblyName = args.text('assembly');
  // The same names the schema accepts in a file.
  for (const [option, value, pattern] of [
    ['--solution', solution, /^[A-Za-z0-9_]+$/], ['--package', packageName, UNIT_NAME], ['--assembly', assemblyName, UNIT_NAME],
  ] as const) {
    if (value && !pattern.test(value)) throw new ExitError(`ERROR: ${option} '${value}' is not a valid name`);
  }
  await checkSolution(api, solution);
  const [row] = await api.getAll(
    `solutions?$select=uniquename&$expand=publisherid($select=customizationprefix)&$filter=uniquename eq ${odataText(solution)}`,
  );
  const publisher = get(row, 'publisherid');
  const prefix = truthy(publisher) ? get(publisher, 'customizationprefix') : null;
  const kind: UnitKind = packageName ? 'package' : 'assembly';
  const name = packageName ? packageName : assemblyName ?? '';
  const server = await readUnit(api, { kind, name, custom_apis: new Map() });
  if (!server.id) throw new ExitError(`ERROR: no ${kind} named '${name}' in ${env.url}`);
  const shared = [
    ...server.duplicate_steps,
    ...[...server.steps.values()].flatMap((s) => s.duplicate_images.map((image) => `${s.name} / ${image}`)),
  ];
  if (shared.length) {
    throw new ExitError(
      'ERROR: several components share these names on the server, so they cannot be told apart — ' +
        `rename all but one of each, then export again:\n  ${shared.join('\n  ')}`,
    );
  }
  const apis = new Map<string, FullApi>();
  for (const uniqueName of server.scope_apis) {
    const found = await readCustomApi(api, uniqueName, server.types);
    if (found) apis.set(uniqueName, found);
  }
  const document = exportDocument({
    kind, name, id: server.id, solution, prefix: truthy(prefix) ? lower(prefix) : '', steps: server.steps, apis,
  });
  const text = `${SCHEMA_LINE}# Exported from ${env.url} — review it, then run validate and plan.\n${dumpYaml(document)}`;
  const out = args.text('out');
  if (out) {
    writeNativeText(plainPath(out), text);
    print(green(`Written to ${out}`));
  } else process.stdout.write(text);
  return 0;
}
