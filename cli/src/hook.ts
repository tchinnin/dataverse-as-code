/**
 * `dvac hook validate`: validates a model file after an agent wrote or edited it.
 *
 * Reads the event of the hook on stdin. Any other file: exit 0 at once. Errors: on stderr, exit
 * 2, so that the agent sees them and fixes the file. Warnings only: additional context, exit 0.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { decodeUtf8, isFile } from './core/files.ts';
import { dumps, loads } from './core/json.ts';
import { print, printError } from './core/output.ts';
import { attributeError, get, truthy } from './core/python.ts';
import type { Value } from './core/python.ts';
import type { Report } from './core/report.ts';
import { EXT as DATA_EXT } from './data/model.ts';
import { validatePath as validateData } from './data/validate.ts';
import { EXT as METADATA_EXT } from './metadata/model.ts';
import { validatePath as validateMetadata } from './metadata/validate.ts';
import { EXT as PLUGIN_EXT } from './plugins/model.ts';
import { validatePath as validatePlugins } from './plugins/validate.ts';
import { EXT as SECURITY_EXT } from './security/model.ts';
import { validatePath as validateSecurity } from './security/validate.ts';

interface Validator {
  /** Name of the domain in the messages. */
  name: string;
  extension: string;
  validate: (file: string) => Report;
}

const VALIDATORS: readonly Validator[] = [
  { name: 'dv-metadata', extension: METADATA_EXT, validate: validateMetadata },
  { name: 'dv-security', extension: SECURITY_EXT, validate: validateSecurity },
  { name: 'dv-plugin', extension: PLUGIN_EXT, validate: validatePlugins },
  { name: 'dv-data', extension: DATA_EXT, validate: (file) => validateData(file) },
];

/** The file the event is about, or null when the event isn't JSON. */
function editedFile(raw: string): string | null {
  let event: Value;
  try {
    event = loads(raw);
  } catch {
    return null;
  }
  const input = get(event, 'tool_input');
  if (!truthy(input)) return '';
  // The name of the field depends on the agent.
  const file = ['file_path', 'filePath', 'path'].map((name) => get(input, name)).find(truthy);
  if (file === undefined) return '';
  if (typeof file !== 'string') throw attributeError(file, 'endswith');
  return file;
}

export function hookValidate(raw: string): number {
  const file = editedFile(raw);
  const validator = VALIDATORS.find((v) => file?.endsWith(v.extension));
  if (!file || !validator || !isFile(file)) return 0;
  const name = path.basename(file);
  let report: Report;
  try {
    report = validator.validate(file);
  } catch (error) {
    // Malformed YAML, unreadable file…
    printError(`${validator.name} validation failed on ${name}: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  const { errors, warnings } = report;
  if (errors.length) {
    printError(`${validator.name} model invalid after editing ${name} — fix before planning:`);
    for (const e of errors) printError(`  ✗ ${e}`);
    for (const w of warnings) printError(`  ⚠ ${w}`);
    return 2;
  }
  if (warnings.length) {
    const additionalContext = `${validator.name} model valid with warnings:\n${warnings.map((w) => `- ${w}`).join('\n')}`;
    print(dumps({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext } }, { ascii: true }));
  }
  return 0;
}

export const readStdin = (): string => decodeUtf8(fs.readFileSync(0));
