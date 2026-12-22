/** Random inputs through the Python tool and through dvac: same results, same messages. */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { unifiedDiff } from '../../src/core/difflib.ts';
import { isDir, isFile, readText, writeText } from '../../src/core/files.ts';
import { dumps, loads } from '../../src/core/json.ts';
import { PyError, repr } from '../../src/core/python.ts';
import { dumpYaml } from '../../src/core/yaml/dump.ts';
import { loadYaml } from '../../src/core/yaml/load.ts';
import { formulaRefs, normaliseFormula } from '../../src/metadata/formula.ts';
import { validateRoot as validateData } from '../../src/data/validate.ts';
import { validateModel as validateMetadata } from '../../src/metadata/validate.ts';
import { validatePath as validatePlugins } from '../../src/plugins/validate.ts';
import { validateModel as validateSecurity } from '../../src/security/validate.ts';
import { dvac } from '../support.ts';
import type { DomainName, Output } from '../support.ts';
import { PYTHON, asDvac } from './python.ts';

type Result<T> = { ok: T } | { error: string; kind: string };
type Case =
  | { case: 'yaml'; text: string; result: Result<string> }
  | { case: 'value'; text: string; repr: string; yaml: string; handwritten: string; json: string; sorted: string; ascii: string }
  | { case: 'diff'; before: string[]; after: string[]; lines: string[] }
  | { case: 'formula'; text: string; normal: string; refs: string[] }
  | { case: 'model'; domain: DomainName; files: Record<string, string>; result: Result<{ errors: string[]; warnings: string[] }> }
  | {
    case: 'solution'; domain: DomainName; files: Record<string, string>; commands: string[][]; runs: Result<Output>[];
    after: Record<string, string>;
  };

const VALIDATE = { metadata: validateMetadata, security: validateSecurity, plugins: validatePlugins, data: validateData };

function attempt<T>(run: () => T): Result<T> {
  try {
    return { ok: run() };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { error: error.message, kind: error instanceof PyError ? error.kind : error.name };
  }
}

function fill(folder: string, files: Record<string, string>): void {
  fs.rmSync(folder, { recursive: true, force: true });
  for (const [name, text] of Object.entries(files)) writeText(path.join(folder, name), text);
}

/** Runs the commands of a solution case in a folder that holds its files. */
async function replaySolution(c: Extract<Case, { case: 'solution' }>, folder: string): Promise<[unknown, unknown]> {
  fill(folder, c.files);
  const here = process.cwd();
  const runs: Output[] = [];
  // The detail of a syntax error comes from the XML parser, the one of an unexpected error from the language.
  const comparable = (text: string): string => text.replace(/(is not valid XML|unexpected \w+Error): .*/g, '$1').replace(/unexpected \w+Error/g, 'unexpected error');
  process.chdir(folder);
  try {
    for (const argv of c.commands) {
      const { code, out, err } = await dvac(c.domain, ...argv);
      runs.push({ code, out: comparable(out.replaceAll(folder, '<folder>')), err: comparable(err) });
    }
  } finally {
    process.chdir(here);
  }
  const after: Record<string, string> = {};
  for (const name of listTree(path.join(folder, 'model'))) after[`model/${name}`] = readText(path.join(folder, 'model', name));
  return [
    [
      c.runs.map((r) => ('error' in r ? r : { ...r.ok, out: comparable(asDvac(r.ok.out)), err: comparable(asDvac(r.ok.err)) })),
      Object.fromEntries(Object.entries(c.after).map(([k, text]) => [k, asDvac(text)])),
    ],
    [runs, Object.fromEntries(Object.keys(c.after).map((k) => [k, after[k]]))],
  ];
}

const listTree = (dir: string): string[] =>
  isDir(dir) ? fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).map((f) => f.replaceAll('\\', '/')).filter((f) => isFile(path.join(dir, f))) : [];

/** `[expected, actual]` of one case. */
async function replay(c: Case, folder: string): Promise<[unknown, unknown]> {
  switch (c.case) {
    case 'yaml': {
      const actual = attempt(() => repr(loadYaml(c.text)));
      return ['ok' in c.result ? c.result.ok : c.result.error, 'ok' in actual ? actual.ok : actual.error];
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
    case 'solution':
      return replaySolution(c, path.join(folder, 'solution'));
    case 'model': {
      const model = path.join(folder, 'model');
      fill(model, c.files);
      const actual = attempt(() => {
        const { errors, warnings } = VALIDATE[c.domain](model);
        return { errors, warnings };
      });
      // Where the Python tool crashes, dvac must stop too; the wording may differ.
      return 'error' in c.result ? ['stopped', 'error' in actual ? 'stopped' : actual] : [c.result, actual];
    }
  }
}

/** Where two results differ, null when they don't. */
export function firstDifference(a: unknown, b: unknown, at = ''): string | null {
  if (JSON.stringify(a) === JSON.stringify(b)) return null;
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const found = firstDifference((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], `${at}/${key}`);
      if (found) return found;
    }
  }
  return `${at}\n    python: ${JSON.stringify(a)}\n    dvac  : ${JSON.stringify(b)}`;
}

/** Returns the number of cases by kind; throws on the first differences. */
export async function compareCorpus(seed: number, count: number): Promise<Record<string, number>> {
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dvac-corpus-')));
  const script = path.join(import.meta.dirname, 'corpus.py');
  const python = spawn(PYTHON, [script, String(seed), String(count)], {
    stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, PYTHONUTF8: '1' },
  });
  const exit = new Promise<number | null>((resolve, reject) => python.on('error', reject).on('close', resolve));
  const counts: Record<string, number> = {};
  const differences: string[] = [];
  try {
    for await (const line of createInterface({ input: python.stdout })) {
      const c = JSON.parse(line) as Case;
      const kind = 'domain' in c ? `${c.domain} ${c.case}` : c.case;
      counts[kind] = (counts[kind] ?? 0) + 1;
      const difference = firstDifference(...(await replay(c, folder)));
      if (difference) differences.push(`${JSON.stringify(c).slice(0, 2000)}\n  ${difference}`);
    }
    if ((await exit) !== 0) throw new Error('corpus.py failed');
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
  if (differences.length) {
    throw new Error(`${differences.length} difference(s), seed ${seed}:\n${differences.slice(0, 5).join('\n\n')}`);
  }
  return counts;
}
