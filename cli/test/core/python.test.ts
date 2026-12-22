/** What the Python tools that dvac replaced made of random inputs, recorded once in python.jsonl: YAML 1.1,
 * numbers, texts, diffs, formulas and the messages of validation keep the same meaning. */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { unifiedDiff } from '../../src/core/difflib.ts';
import { writeText } from '../../src/core/files.ts';
import { dumps, loads } from '../../src/core/json.ts';
import { repr } from '../../src/core/python.ts';
import type { Report } from '../../src/core/report.ts';
import { dumpYaml } from '../../src/core/yaml/dump.ts';
import { loadYaml } from '../../src/core/yaml/load.ts';
import { validateRoot as data } from '../../src/data/validate.ts';
import { formulaRefs, normaliseFormula } from '../../src/metadata/formula.ts';
import { validateModel as metadata } from '../../src/metadata/validate.ts';
import { validatePath as plugins } from '../../src/plugins/validate.ts';
import { validateModel as security } from '../../src/security/validate.ts';
import { tempDir } from '../support.ts';
import type { DomainName } from '../support.ts';

type Result<T> = { ok: T } | { error: string };
type Case =
  | { case: 'yaml'; text: string; result: Result<string> }
  | { case: 'value'; text: string; repr: string; yaml: string; handwritten: string; json: string; sorted: string; ascii: string }
  | { case: 'diff'; before: string[]; after: string[]; lines: string[] }
  | { case: 'formula'; text: string; normal: string; refs: string[] }
  | { case: 'model'; domain: DomainName; files: Record<string, string>; result: Result<{ errors: string[]; warnings: string[] }> };

const VALIDATE: Record<DomainName, (folder: string) => Report> = { metadata, security, plugins, data };
const CASES = fs.readFileSync(path.join(import.meta.dirname, 'python.jsonl'), 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line) as Case);

function attempt<T>(run: () => T): Result<T> {
  try {
    return { ok: run() };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** `[expected, actual]` */
function replay(c: Case, folder: string): [unknown, unknown] {
  switch (c.case) {
    case 'yaml': {
      const { result } = c;
      return ['ok' in result ? { ok: result.ok } : { error: result.error }, attempt(() => repr(loadYaml(c.text)))];
    }
    case 'value': {
      const v = loads(c.text);
      return [
        [c.repr, c.yaml, c.handwritten, c.json, c.sorted, c.ascii],
        [repr(v), dumpYaml(v), dumpYaml(v, { handwritten: true }), dumps(v, { indent: 2 }), dumps(v, { sortKeys: true }), dumps(v, { ascii: true })],
      ];
    }
    case 'diff':
      return [c.lines, unifiedDiff(c.before, c.after, 2)];
    case 'formula':
      return [[c.normal, c.refs], [normaliseFormula(c.text), formulaRefs(c.text)]];
    case 'model': {
      for (const [name, text] of Object.entries(c.files)) writeText(path.join(folder, name), text);
      const actual = attempt(() => {
        const { errors, warnings } = VALIDATE[c.domain](folder);
        return { errors, warnings };
      });
      // An unexpected error is worded by the language.
      return 'error' in c.result ? ['stopped', 'error' in actual ? 'stopped' : actual] : [c.result, actual];
    }
  }
}

for (const kind of ['yaml', 'value', 'diff', 'formula', 'model'] as const) {
  test(`${kind}: same results as Python`, (t) => {
    const folder = tempDir(t);
    for (const [i, c] of CASES.filter((found) => found.case === kind).entries()) {
      const [expected, actual] = replay(c, path.join(folder, String(i)));
      assert.deepEqual(actual, expected, JSON.stringify(c));
    }
  });
}
