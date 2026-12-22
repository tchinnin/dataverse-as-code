import * as path from 'node:path';
import { DOMAINS, pluginFiles } from '../support.ts';
import type { DomainName } from '../support.ts';

/** The Python that runs the reference tool: PyYAML 6.0.3 and jsonschema 4.26.0 (see requirements.txt). */
export const PYTHON = process.env.PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3');

const SUFFIX: Record<string, [skill: string, script: string]> = {
  erd: ['-docs', '_docs'], doc: ['-docs', '_docs'], import: ['-solution', '_solution'], compare: ['-solution', '_solution'],
};
const script = (domain: DomainName, skill: string, name: string): string =>
  path.join(pluginFiles(domain).skills, `dvac-${domain}${skill}`, 'scripts', `${name}.py`);
/** The scripts of the plug-ins are in the singular, as are their files. */
const inPython = (domain: DomainName): string => (domain === 'plugins' ? 'plugin' : domain);

/** `metadata plan x` → the arguments of Python for the same command. Each plugin has its own hook. */
export function pythonCommand([group, command = '', ...args]: string[], input = ''): string[] {
  if (group === 'hook') return [script(DOMAINS.find((d) => input.includes(`.dv.${inPython(d)}.yaml`)) ?? 'metadata', '', 'hook_validate')];
  const domain = group as DomainName;
  const [skill, name] = SUFFIX[command] ?? ['', ''];
  return [script(domain, skill, `dv_${inPython(domain)}${name}`), command, ...args];
}

/** What the Python tool prints or writes, with the commands it names written as dvac commands. */
export const asDvac = (text: string): string =>
  text
    .replace(/(?:python3|python|\S*python\S*) \S*dv_(metadata|security|plugin|data)(?:_docs|_solution)?\.py /g, (_, name: string) => `dvac ${inDvac(name)} `)
    .replace(/\bdv_(metadata|security|plugin)(?:_solution)?\.py (validate|adopt|import)\b/g, (_, name: string, command: string) => `dvac ${inDvac(name)} ${command}`)
    .replace(/\bDV_(?:METADATA|SECURITY|PLUGIN|DATA)_DEBUG=1/g, 'DVAC_DEBUG=1');
const inDvac = (name: string): string => (name === 'plugin' ? 'plugins' : name);
