/** Relationship behavior of a lookup: presets, mappings, and their Web API form. */
import { PyError, dict, equal, get, has, isDict, item, keyError, repr, str, truthy } from '../core/python.ts';
import type { Dict, Value } from '../core/python.ts';

/** The actions the maker portal exposes. Merge and RollupView are created as NoCascade and never
 * touched on update (Archive is left to the server default). */
export const CASCADE_ACTIONS = ['delete', 'assign', 'share', 'unshare', 'reparent'] as const;

/** `delete` → `Delete`. */
export const cascadeApiKey = (action: string): string => action.charAt(0).toUpperCase() + action.slice(1);

const VALUE_TO_API: Record<string, string> = {
  none: 'NoCascade', all: 'Cascade', active: 'Active', userowned: 'UserOwned', removelink: 'RemoveLink',
  restrict: 'Restrict',
};
const VALUE_FROM_API: Record<string, string> = Object.fromEntries(Object.entries(VALUE_TO_API).map(([k, v]) => [v, k]));

export const CASCADE_PRESETS: Record<string, Dict> = {
  parental: dict({ delete: 'all', assign: 'all', share: 'all', unshare: 'all', reparent: 'all' }),
  referential: dict({ delete: 'removelink', assign: 'none', share: 'none', unshare: 'none', reparent: 'none' }),
  restrict: dict({ delete: 'restrict', assign: 'none', share: 'none', unshare: 'none', reparent: 'none' }),
};

export function cascadeValueToApi(value: Value): string {
  const api = typeof value === 'string' && Object.hasOwn(VALUE_TO_API, value) ? VALUE_TO_API[value] : undefined;
  if (api === undefined) throw keyError(value);
  return api;
}

export function cascadeValueFromApi(value: Value): string | undefined {
  return typeof value === 'string' && Object.hasOwn(VALUE_FROM_API, value) ? VALUE_FROM_API[value] : undefined;
}

/** Preset name or custom mapping → the five managed actions (omitted actions = none). */
export function expandCascade(spec: Value): Dict {
  if (typeof spec === 'string') {
    const preset = Object.hasOwn(CASCADE_PRESETS, spec) ? CASCADE_PRESETS[spec] : undefined;
    if (!preset) throw keyError(spec);
    return new Map(preset);
  }
  if (!isDict(spec) || !has(spec, 'delete')) {
    throw new PyError('ValueError', "a cascade mapping needs at least 'delete'");
  }
  return new Map(CASCADE_ACTIONS.map((a): [Value, Value] => [a, get(spec, a, 'none')]));
}

export function presetOf(cascade: Dict): string | undefined {
  return Object.keys(CASCADE_PRESETS).find((name) => equal(cascade, CASCADE_PRESETS[name]));
}

/** Expanded cascade → preset name when it matches one, otherwise a compact mapping. */
export function cascadeLabel(cascade: Dict): string {
  const shown = [...cascade].filter(([a, v]) => a === 'delete' || v !== 'none').map(([a, v]) => `${str(a)}: ${str(v)}`);
  return presetOf(cascade) ?? `{${shown.join(', ')}}`;
}

/** Dataverse allows a single parental relationship per child table. */
export const isParental = (cascade: Dict): boolean =>
  item(cascade, 'delete') === 'all' || CASCADE_ACTIONS.some((a) => a !== 'delete' && item(cascade, a) !== 'none');

export function cascadeFromApi(configuration: Value): Dict {
  const conf = truthy(configuration) ? configuration : new Map();
  return new Map(
    CASCADE_ACTIONS.map((a): [Value, Value] => {
      const value = get(conf, cascadeApiKey(a));
      return [a, cascadeValueFromApi(value) ?? (typeof value === 'string' ? value : repr(value)).toLowerCase()];
    }),
  );
}

export function cascadeToApi(cascade: Dict): Record<string, string> {
  const conf: Record<string, string> = { Merge: 'NoCascade', RollupView: 'NoCascade' };
  for (const [a, v] of cascade) conf[cascadeApiKey(str(a))] = cascadeValueToApi(v);
  return conf;
}
