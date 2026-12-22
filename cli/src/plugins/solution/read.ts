/** The plug-in registrations of unpacked solutions, in the words of the model. */
import * as path from 'node:path';
import { globFiles } from '../../core/files.ts';
import { attributeError, lower, strip, toInt } from '../../core/python.ts';
import type { Value } from '../../core/python.ts';
import { SolutionError, solutionManifest, xmlRoot } from '../../core/solution.ts';
import type { XmlElement } from '../../core/xml.ts';
import type { FullApi, FullStep } from '../export.ts';
import { ALLOWED_STEPS, BINDINGS, IMAGE_TYPES, MODES, PARAM_TYPES, STAGES, nameOf } from '../model.ts';
import type { Image, Param, Section, UnitKind } from '../model.ts';
import { columnsOf } from '../server.ts';

/** A plug-in type known by its id: its name, and its assembly. */
export interface TypeName {
  name: string;
  assembly: string;
}

/** A step, before its class and its message are resolved. The solution doesn't say whether it is
 * enabled. */
export type SolutionStep = Omit<FullStep, 'plugin' | 'message' | 'enabled'> & {
  messageId: string;
  /** Identifies a type of a package. */
  exportKey: string | null;
  typeId: string | null;
  type: { name: string; assembly: string | null } | null;
};

export type SolutionApi = Omit<FullApi, 'plugin'> & { exportKey: string | null; typeId: string | null };

export interface Solution {
  uniqueName: string | null;
  prefix: string;
  units: Map<string, { kind: UnitKind; name: string }>;
  types: Map<string, TypeName>;
  steps: SolutionStep[];
  apis: Map<string, SolutionApi>;
}

const guid = (v: string | null): string => strip(v ?? '').replace(/^[{}]+|[{}]+$/g, '').toLowerCase();
const upper = (v: string | null): string | null => v?.toUpperCase() || null;

/** The integer of an element, or null when it is absent or empty. */
const integer = (root: XmlElement, tag: string): Value => {
  const text = root.findText(tag);
  return text ? toInt(text) : null;
};

/** Text of a `<displayname default="…">` or `<description>` element, in the base language. */
function labelOf(element: XmlElement | null): string {
  if (!element) return '';
  const label = element.find('label');
  return element.get('default') ?? (label ? label.get('description') ?? '' : element.text);
}

const required = (element: XmlElement, attribute: string): string => {
  const value = element.get(attribute);
  if (value === null) throw attributeError(null, 'lower');
  return value;
};

function readParams(folder: string, section: Section): Map<string, Param> {
  const tag = section === 'request' ? 'customapirequestparameter' : 'customapiresponseproperty';
  return new Map(globFiles(folder, `*/${tag}.xml`).map((file) => {
    const root = xmlRoot(file);
    const type = integer(root, 'type');
    const uniquename = required(root, 'uniquename');
    return [uniquename.toLowerCase(), {
      uniquename, type: nameOf(PARAM_TYPES, type), table: lower(root.findText('logicalentityname') ?? '') || null,
      name: root.findText('name') ?? '', display_name: labelOf(root.find('displayname')), description: labelOf(root.find('description')),
      ...(section === 'request' ? { optional: root.findText('isoptional') === '1' } : {}),
    }];
  }));
}

function readStep(root: XmlElement): SolutionStep {
  const [typeName = '', assembly] = (root.findText('PluginTypeName') ?? '').split(',');
  const table = lower(root.findText('PrimaryEntity') || 'none');
  return {
    name: root.get('Name') ?? '', messageId: guid(root.findText('SdkMessageId')), exportKey: upper(root.findText('PluginTypeExportKey')),
    typeId: guid(root.findText('PluginTypeId')) || null,
    type: strip(typeName) || assembly !== undefined
      ? { name: strip(typeName), assembly: assembly === undefined ? null : strip(assembly) } : null,
    table: table === 'none' ? null : table,
    stage: nameOf(STAGES, integer(root, 'Stage')) ?? root.findText('Stage'),
    mode: nameOf(MODES, integer(root, 'Mode') ?? 0) ?? root.findText('Mode'),
    rank: integer(root, 'Rank') ?? 1, filtering_attributes: columnsOf(root.findText('FilteringAttributes')),
    configuration: root.findText('Configuration') ?? '', description: root.findText('Description') ?? '',
    async_auto_delete: root.findText('AsyncAutoDelete') === '1',
    images: new Map([...root.iter('SdkMessageProcessingStepImage')].map((i): [string, Image] => [(i.get('Name') ?? '').toLowerCase(), {
      name: i.get('Name') ?? '', alias: i.findText('EntityAlias') || i.get('Name'), type: nameOf(IMAGE_TYPES, integer(i, 'ImageType')),
      attributes: columnsOf(i.findText('Attributes')), message_property: i.findText('MessagePropertyName'),
    }])),
  };
}

function readApi(file: string): SolutionApi {
  const root = xmlRoot(file);
  const uniquename = required(root, 'uniquename');
  const folder = path.dirname(file);
  return {
    uniquename, name: root.findText('name') ?? '', display_name: labelOf(root.find('displayname')),
    description: labelOf(root.find('description')), binding: nameOf(BINDINGS, integer(root, 'bindingtype') ?? 0),
    bound_table: lower(root.findText('boundentitylogicalname') ?? '') || null, is_function: root.findText('isfunction') === '1',
    is_private: root.findText('isprivate') === '1',
    allowed_steps: nameOf(ALLOWED_STEPS, integer(root, 'allowedcustomprocessingsteptype') ?? 0),
    workflow_enabled: root.findText('workflowsdkstepenabled') === '1', execute_privilege: root.findText('executeprivilegename') || null,
    exportKey: upper(root.findText('plugintypeid/plugintypeexportkey')),
    typeId: guid(root.findText('plugintypeid/plugintypeid')) || null,
    request: readParams(path.join(folder, 'customapirequestparameters'), 'request'),
    response: readParams(path.join(folder, 'customapiresponseproperties'), 'response'),
  };
}

export function readSolution(dir: string): Solution {
  const { manifest } = solutionManifest(dir);
  const solution: Solution = {
    uniqueName: manifest.findText('UniqueName'), prefix: lower(manifest.findText('Publisher/CustomizationPrefix') ?? ''),
    units: new Map(), types: new Map(), steps: [], apis: new Map(),
  };
  for (const file of globFiles(dir, 'pluginpackages/*/pluginpackage.xml')) {
    const name = xmlRoot(file).get('uniquename') || path.basename(path.dirname(file));
    solution.units.set(name.toLowerCase(), { kind: 'package', name });
  }
  for (const file of globFiles(dir, 'PluginAssemblies/**/*.dll.data.xml')) {
    const root = xmlRoot(file);
    const fullName = root.get('FullName') || path.basename(file).slice(0, -'.dll.data.xml'.length);
    const name = strip(fullName.split(',')[0] ?? '');
    solution.units.set(name.toLowerCase(), { kind: 'assembly', name });
    for (const type of root.iter('PluginType')) {
      const [id, typeName] = [type.get('PluginTypeId'), type.get('Name')];
      if (id && typeName) solution.types.set(guid(id), { name: typeName, assembly: name });
    }
  }
  for (const file of globFiles(dir, 'SdkMessageProcessingSteps/*.xml')) solution.steps.push(readStep(xmlRoot(file)));
  for (const file of globFiles(dir, 'customapis/*/customapi.xml')) {
    const api = readApi(file);
    solution.apis.set(api.uniquename.toLowerCase(), api);
  }
  return solution;
}

/** Several solutions, none of which describes what another one does. */
export function readSolutions(dirs: readonly string[]): Solution[] {
  const solutions = dirs.map(readSolution);
  const seen = new Map<string, string | null>();
  for (const { uniqueName, apis, steps } of solutions) {
    for (const key of [...apis.keys(), ...steps.map((s) => s.name.toLowerCase())]) {
      const other = seen.get(key);
      if (other !== undefined && other !== uniqueName) {
        throw new SolutionError(`'${key}' is in two solutions (${other ?? 'None'}, ${uniqueName ?? 'None'})`);
      }
      seen.set(key, uniqueName);
    }
  }
  return solutions;
}
