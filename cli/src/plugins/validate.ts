/** Offline validation: structure (JSON Schema), then the rules of Dataverse on steps, images and
 * Custom APIs, the build output and the classes of the project. */
import * as path from 'node:path';
import pluginSchema from '../../schemas/plugins/plugin.schema.json' with { type: 'json' };
import { plainPath } from '../core/files.ts';
import { loadYamlFile, schemaOf, structural } from '../core/model.ts';
import { elements, entries, get, has, isDict, item, lower, str, truthy } from '../core/python.ts';
import type { Dict, Value } from '../core/python.ts';
import { Report } from '../core/report.ts';
import type { SchemaError } from '../core/schema.ts';
import { isUnreadable, locateArtifact } from './artifact.ts';
import type { Artifact } from './artifact.ts';
import { ENTITY_PARAM_TYPES, EXT, PARAM_SECTIONS, findFiles, messageProperty, stepName, unitKind } from './model.ts';
import { pluginClasses, scanSources } from './sources.ts';

const SCHEMA = schemaOf(pluginSchema);

function explain({ keyword, value, path: at }: SchemaError): string | null {
  if (keyword === 'oneOf' && !at.length) return "declare exactly one of 'package' or 'assembly'";
  if (keyword === 'enum' && at[0] === 'steps' && at.at(-1) === 'stage' && ['main-operation', '30'].includes(str(value).toLowerCase())) {
    return 'stage main-operation (30) cannot be registered — Dataverse registers the Custom API ' +
      'implementation step itself; set the plug-in in custom_apis.<name>.plugin';
  }
  return null;
}

type CheckPlugin = (where: string, typeName: Value) => void;

/** Validates one file. Returns its data when it is well-formed, else null. */
export function validateUnit(file: string, report: Report): Dict | null {
  const where = path.basename(file);
  const data = loadYamlFile(file);
  if (!isDict(data)) {
    report.error(where, 'root must be a YAML mapping');
    return null;
  }
  const before = report.errors.length;
  structural(report, data, SCHEMA, where, explain);
  if (report.errors.length > before) return null; // the other checks assume a well-formed file
  const prefix = lower(item(item(data, 'publisher'), 'prefix'));
  const kind = unitKind(data);
  const spec = item(data, kind);
  const name = str(item(spec, 'name'));
  if (!where.endsWith(EXT)) report.error(where, `model files must end with ${EXT}`);
  if (kind === 'package' && !name.toLowerCase().startsWith(`${prefix}_`)) {
    report.error(where, `package name must start with the publisher prefix '${prefix}_'`);
  }

  let artifact: Artifact | null = null;
  try {
    artifact = locateArtifact(file, data);
  } catch (error) {
    if (!isUnreadable(error)) throw error;
    report.error(where, `cannot read the build output: ${error.message}`);
  }
  if (!artifact) {
    const pattern = str(get(spec, kind === 'package' ? 'nupkg' : 'dll'));
    report.warn(where, `no build output matches '${pattern}' yet — build the project before planning`);
  } else if (kind === 'package' && artifact.nuspecId && name.toLowerCase() !== `${prefix}_${artifact.nuspecId}`.toLowerCase()) {
    report.warn(where, `package name '${name}' differs from '${prefix}_${artifact.nuspecId}' (publisher prefix + NuGet package id)`);
  }

  const classes = scanSources(path.dirname(file));
  const plugins = pluginClasses(classes);
  const checkPlugin: CheckPlugin = (at, typeName) => {
    if (!classes.size) return; // no sources next to the file: nothing to check against
    const type = str(typeName);
    if (!classes.has(type)) {
      report.error(at, `plugin type '${type}' is not a class of this project (Namespace.ClassName, case-sensitive)`);
    } else if (!plugins.has(type)) {
      report.warn(at, `'${type}' does not implement IPlugin, directly or through a base class (as far as the source scan can tell)`);
    }
  };
  validateSteps(report, data, where, checkPlugin);
  for (const [uname, api] of entries(get(data, 'custom_apis'))) {
    validateApi(report, `${where}:custom_apis.${str(uname)}`, str(uname), api, prefix, checkPlugin);
  }
  return data;
}

function validateSteps(report: Report, data: Dict, where: string, checkPlugin: CheckPlugin): void {
  const apis = new Map(entries(get(data, 'custom_apis')).map(([name, api]) => [lower(name), api]));
  const seen = new Set<string>();
  for (const [i, step] of elements(get(data, 'steps')).entries()) {
    const name = stepName(step);
    const at = `${where}:steps[${i}] ${name}`;
    if (seen.has(name.toLowerCase())) {
      report.error(at, "duplicate step name — set an explicit, unique 'name' (two steps share plugin, message and table)");
    }
    seen.add(name.toLowerCase());
    checkPlugin(at, item(step, 'plugin'));
    const message = str(item(step, 'message'));
    const mode = get(step, 'mode', 'sync');
    const stage = item(step, 'stage');
    if (mode === 'async' && stage !== 'post-operation') report.error(at, 'async steps run only in post-operation');
    if (truthy(get(step, 'filtering_attributes')) && message.toLowerCase() !== 'update') {
      report.warn(at, 'filtering_attributes are used only by Update steps');
    }
    if (has(step, 'async_auto_delete') && mode !== 'async') report.error(at, 'async_auto_delete applies only to async steps');
    const api = apis.get(message.toLowerCase());
    if (api !== undefined) {
      const allowed = get(api, 'allowed_steps', 'none');
      if (allowed === 'none') {
        report.error(at, `Custom API '${message}' allows no custom processing steps (allowed_steps: none)`);
      } else if (allowed === 'async-only' && mode !== 'async') {
        report.error(at, `Custom API '${message}' allows async steps only`);
      }
    }
    validateImages(report, step, at);
  }
}

function validateImages(report: Report, step: Value, where: string): void {
  const message = str(item(step, 'message'));
  const seen = new Set<string>();
  for (const image of elements(get(step, 'images'))) {
    const name = str(item(image, 'name'));
    const at = `${where} image ${name}`;
    if (seen.has(name.toLowerCase())) report.error(at, 'duplicate image name in this step');
    seen.add(name.toLowerCase());
    const type = item(image, 'type');
    if (message.toLowerCase() === 'create' && type !== 'post') report.error(at, 'Create has no pre-image');
    if (message.toLowerCase() === 'delete' && type !== 'pre') report.error(at, 'Delete has no post-image');
    if (type !== 'pre' && item(step, 'stage') !== 'post-operation') report.error(at, 'post-images exist only in post-operation');
    if (!truthy(messageProperty(step, image))) {
      report.error(at, `set 'message_property' — no default for message '${message}'`);
    }
  }
}

function validateApi(report: Report, where: string, name: string, api: Value, prefix: string, checkPlugin: CheckPlugin): void {
  if (!name.toLowerCase().startsWith(`${prefix}_`)) report.error(where, `Custom API unique name must start with '${prefix}_'`);
  const binding = item(api, 'binding');
  const bound = truthy(get(api, 'bound_table'));
  if (binding === 'global' && bound) report.error(where, 'bound_table applies only to entity and entity-collection bindings');
  if (binding !== 'global' && !bound) report.error(where, `binding ${str(binding)} requires bound_table`);
  if (truthy(get(api, 'plugin'))) checkPlugin(where, get(api, 'plugin'));
  else report.warn(where, 'no plugin — the Custom API has no main operation');
  if (truthy(get(api, 'is_function')) && !truthy(get(api, 'response'))) {
    report.error(where, 'a function must have at least one response property');
  }
  for (const section of PARAM_SECTIONS) {
    for (const [param, spec] of entries(get(api, section))) {
      if (truthy(get(spec, 'table')) && !ENTITY_PARAM_TYPES.includes(str(item(spec, 'type')))) {
        report.error(`${where}.${section}.${str(param)}`, `'table' applies only to ${ENTITY_PARAM_TYPES.join(', ')}`);
      }
    }
  }
}

/** Validates a file, or every model file below a folder. */
export function validatePath(given: string): Report {
  const report = new Report();
  const files = findFiles(given);
  if (!files.length) {
    report.error(plainPath(given), `no *${EXT} file found`);
    return report;
  }
  const names = new Map<string, string>();
  for (const file of files) {
    const data = validateUnit(file, report);
    if (!data) continue;
    const name = lower(item(item(data, unitKind(data)), 'name'));
    const other = names.get(name);
    if (other !== undefined) report.error(path.basename(file), `'${name}' is already described by ${other}`);
    names.set(name, path.basename(file));
  }
  return report;
}
