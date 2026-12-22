/** The plug-in model: `*.dv.plugin.yaml` files, one per package or assembly, normalised to the
 * values that are compared with the server. */
import * as path from 'node:path';
import { filesBelow, hasSuffix, isDir, isFile, resolvePath } from '../core/files.ts';
import { attributeError, elements, entries, get, has, item, lower, sortText, str, truthy } from '../core/python.ts';
import type { Value } from '../core/python.ts';

export const EXT = '.dv.plugin.yaml';
const SKIPPED_FOLDERS = new Set(['bin', 'obj', 'node_modules', '.git', '.venv']);
export const isSkippedFolder = (name: string): boolean => SKIPPED_FOLDERS.has(name);

export type UnitKind = 'package' | 'assembly';

/** A name of the format ↔ the code of the Web API. */
type Codes = Readonly<Record<string, number>>;
export const STAGES = { 'pre-validation': 10, 'pre-operation': 20, 'post-operation': 40 } as const satisfies Codes;
/** Main operation. Only Dataverse registers a step there: the "CustomApi '<name>' implementation"
 * step of a Custom API that has a plug-in type. It is never read, planned or exported —
 * custom_apis.<name>.plugin owns it. */
export const MAIN_OPERATION_STAGE = 30;
export const MODES: Codes = { sync: 0, async: 1 };
export const IMAGE_TYPES: Codes = { pre: 0, post: 1, both: 2 };
export const BINDINGS: Codes = { global: 0, entity: 1, 'entity-collection': 2 };
export const ALLOWED_STEPS: Codes = { none: 0, 'async-only': 1, 'sync-and-async': 2 };
export const PARAM_TYPES: Codes = {
  boolean: 0, datetime: 1, decimal: 2, entity: 3, 'entity-collection': 4, 'entity-reference': 5, float: 6, integer: 7,
  money: 8, picklist: 9, string: 10, 'string-array': 11, guid: 12,
};
export const ENTITY_PARAM_TYPES = ['entity', 'entity-collection', 'entity-reference'];

/** The name of a code, null when it is unknown. */
export const nameOf = (codes: Codes, code: Value): string | null =>
  Object.entries(codes).find(([, c]) => c === code)?.[0] ?? null;

export function codeOf(codes: Codes, name: Value): number {
  const code = Object.entries(codes).find(([n]) => n === name)?.[1];
  if (code === undefined) throw new Error(`unknown value ${str(name)}`);
  return code;
}

/** Message property an image is taken from, per message (lowercase). Other messages need an
 * explicit message_property. */
const MESSAGE_PROPERTY = new Map([
  ['create', 'Id'], ['update', 'Target'], ['delete', 'Target'], ['assign', 'Target'], ['merge', 'Target'], ['route', 'Target'],
  ['setstate', 'EntityMoniker'], ['setstatedynamicentity', 'EntityMoniker'], ['send', 'EmailId'],
  ['deliverincoming', 'EmailId'], ['deliverpromote', 'EmailId'],
]);
export const defaultMessageProperty = (message: string): string | null => MESSAGE_PROPERTY.get(message.toLowerCase()) ?? null;

export const PARAM_SECTIONS = ['request', 'response'] as const;
export type Section = (typeof PARAM_SECTIONS)[number];

/** Fields left out of the YAML are not managed; the server and the solutions give them all. */
export const OPTIONAL_STEP_FIELDS = ['configuration', 'description', 'async_auto_delete'] as const;
export const OPTIONAL_PARAM_FIELDS = ['name', 'display_name', 'description'] as const;

export type Image = {
  name: string;
  alias: Value;
  type: Value;
  attributes: string[];
  message_property: Value;
};

export type Step = {
  name: string;
  plugin: Value;
  message: string;
  table: string | null;
  stage: Value;
  mode: Value;
  rank: Value;
  filtering_attributes: string[];
  enabled: Value;
  configuration?: Value;
  description?: Value;
  async_auto_delete?: Value;
  images: Map<string, Image>;
};

export type Param = {
  uniquename: string;
  type: Value;
  table: string | null;
  /** Request parameters only. */
  optional?: boolean;
  name?: Value;
  display_name?: Value;
  description?: Value;
};

export type CustomApi = {
  uniquename: string;
  binding: Value;
  bound_table: string | null;
  is_function: boolean;
  allowed_steps: Value;
  workflow_enabled: boolean;
  display_name: Value;
  is_private: boolean;
  name?: Value;
  description?: Value;
  execute_privilege?: Value;
  plugin?: Value;
  request: Map<string, Param>;
  response: Map<string, Param>;
};

/** The model files: the file itself, or every one below a folder. */
export function findFiles(given: string): string[] {
  const resolved = resolvePath(given);
  if (isFile(resolved)) return [resolved];
  return isDir(resolved) ? filesBelow(resolved, hasSuffix(EXT), isSkippedFolder) : [];
}

export const unitKind = (data: Value): UnitKind => (has(data, 'package') ? 'package' : 'assembly');

/** Step identity. Default: the Plugin Registration Tool format, so existing registrations are
 * adopted as they are. */
export function stepName(step: Value): string {
  const name = get(step, 'name');
  if (truthy(name)) {
    if (typeof name !== 'string') throw attributeError(name, 'lower');
    return name;
  }
  const base = `${str(item(step, 'plugin'))}: ${str(item(step, 'message'))}`;
  return truthy(get(step, 'table')) ? `${base} of ${str(get(step, 'table'))}` : base;
}

export const messageProperty = (step: Value, image: Value): Value =>
  truthy(get(image, 'message_property')) ? get(image, 'message_property') : defaultMessageProperty(str(get(step, 'message', '')));

const lowerOrNull = (v: Value): string | null => (truthy(v) ? lower(v) : null);
const names = (v: Value): string[] => sortText(elements(v).map(lower));

/** The fields of a list that a mapping holds. */
const given = <F extends string>(spec: Value, fields: readonly F[]): Partial<Record<F, Value>> =>
  Object.fromEntries(fields.filter((f) => has(spec, f)).map((f) => [f, get(spec, f)])) as Partial<Record<F, Value>>;

function desiredImage(step: Value, image: Value): Image {
  const name = str(item(image, 'name'));
  return {
    name, alias: get(image, 'alias', name), type: item(image, 'type'), attributes: names(get(image, 'attributes')),
    message_property: messageProperty(step, image),
  };
}

export function desiredStep(step: Value): Step {
  return {
    name: stepName(step), plugin: item(step, 'plugin'), message: str(item(step, 'message')), table: lowerOrNull(get(step, 'table')),
    stage: item(step, 'stage'), mode: get(step, 'mode', 'sync'), rank: get(step, 'rank', 1),
    filtering_attributes: names(get(step, 'filtering_attributes')), enabled: get(step, 'enabled', true),
    ...given(step, OPTIONAL_STEP_FIELDS),
    images: new Map(elements(get(step, 'images')).map((i) => [lower(item(i, 'name')), desiredImage(step, i)])),
  };
}

function desiredParams(spec: Value, section: Section): Map<string, Param> {
  return new Map(entries(get(spec, section)).map(([name, param]) => [lower(name), {
    uniquename: str(name), type: item(param, 'type'), table: lowerOrNull(get(param, 'table')),
    ...(section === 'request' ? { optional: truthy(get(param, 'optional', false)) } : {}),
    ...given(param, OPTIONAL_PARAM_FIELDS),
  }]));
}

export function desiredApi(name: string, spec: Value): CustomApi {
  return {
    uniquename: name, binding: item(spec, 'binding'), bound_table: lowerOrNull(get(spec, 'bound_table')),
    is_function: truthy(get(spec, 'is_function', false)), allowed_steps: get(spec, 'allowed_steps', 'none'),
    workflow_enabled: truthy(get(spec, 'workflow_enabled', false)), display_name: item(spec, 'display_name'),
    is_private: truthy(get(spec, 'is_private', false)),
    ...given(spec, ['name', 'description', 'execute_privilege', 'plugin']),
    request: desiredParams(spec, 'request'), response: desiredParams(spec, 'response'),
  };
}

export const desiredSteps = (data: Value): Step[] => elements(get(data, 'steps')).map(desiredStep);
export const desiredApis = (data: Value): Map<string, CustomApi> =>
  new Map(entries(get(data, 'custom_apis')).map(([name, spec]) => [lower(name), desiredApi(str(name), spec)]));

/** Path as it is shown: relative to a folder when it is in it. */
export function relativeTo(file: string, folder: string): string {
  const relative = path.relative(folder, resolvePath(file));
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ? file : relative;
}
