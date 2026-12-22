import * as path from 'node:path';
import { CLI } from '../support.ts';

/** The Python that runs the reference tool: PyYAML 6.0.3 and jsonschema 4.26.0 (see requirements.txt). */
export const PYTHON = process.env.PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3');

const SKILLS = path.join(CLI, '..', 'plugins', 'dataverse-metadata-as-code', 'skills');
const SCRIPTS: Record<string, string> = {
  erd: 'dvac-metadata-docs/scripts/dv_metadata_docs.py',
  import: 'dvac-metadata-solution/scripts/dv_metadata_solution.py',
  compare: 'dvac-metadata-solution/scripts/dv_metadata_solution.py',
};

/** `metadata plan x` → the arguments of Python for the same command. */
export function pythonCommand([domain, command = '', ...args]: string[]): string[] {
  if (domain === 'hook') return [path.join(SKILLS, 'dvac-metadata/scripts/hook_validate.py')];
  return [path.join(SKILLS, SCRIPTS[command] ?? 'dvac-metadata/scripts/dv_metadata.py'), command, ...args];
}

/** The output of the Python tool with the commands it shows written as dvac commands. */
export const asDvac = (output: string): string =>
  output
    .replace(/(?:python3|python|\S*python\S*) \S*dv_metadata(?:_docs|_solution)?\.py /g, 'dvac metadata ')
    .replace(/\bdv_metadata\.py validate\b/g, 'dvac metadata validate')
    .replaceAll('DV_METADATA_DEBUG=1', 'DVAC_DEBUG=1');
