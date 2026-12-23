/** Helpers shared by the tests: samples, temporary models, captured output. */
import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { HttpRequest, HttpResponse, HttpSend } from '../src/core/http.ts';
import { main } from '../src/cli.ts';
import { loads } from '../src/core/json.ts';
import type { Dict } from '../src/core/python.ts';

export const CLI = path.resolve(fileURLToPath(import.meta.url), '..', '..');
export type DomainName = 'metadata' | 'security' | 'plugins' | 'data';
export const DOMAINS: readonly DomainName[] = ['metadata', 'security', 'plugins', 'data'];

/** The samples and examples of the skills, and the unpacked solution that matches them. */
export function pluginFiles(domain: DomainName) {
  const skills = path.join(CLI, '..', 'plugins', `dataverse-${domain}-as-code`, 'skills');
  const skill = path.join(skills, `dvac-${domain}`);
  return {
    skills,
    samples: path.join(skill, 'references', 'samples'),
    examples: path.join(skills, `dvac-${domain}-docs`, 'references', 'examples'),
    solution: path.join(CLI, 'test', 'fixtures', domain, 'prfx_crm_Core'),
  };
}
export const SAMPLES = pluginFiles('metadata').samples;
export const ERD_EXAMPLE = path.join(pluginFiles('metadata').examples, 'data-model.md');
export const SOLUTION_FIXTURE = pluginFiles('metadata').solution;

export const ORDER = 'tables/prfx_crm_Order.dv.metadata.yaml';
export const CUSTOMER = 'tables/prfx_crm_Customer.dv.metadata.yaml';
export const ACCOUNT = 'tables/Account.dv.metadata.yaml';
export const META = '_meta.dv.metadata.yaml';
export const CHOICES = 'choices.dv.metadata.yaml';

/** A temporary folder, removed at the end of the test. */
export function tempDir(t: TestContext): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dvac-test-')));
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  return dir;
}

export const copyDir = (from: string, to: string): void => { fs.cpSync(from, to, { recursive: true }); };

/** Replaces the first occurrence of a text that must be there. */
export function editFile(root: string, file: string, before: string, after: string): void {
  const target = path.join(root, file);
  const text = fs.readFileSync(target, 'utf8').replaceAll('\r\n', '\n');
  assert.ok(text.includes(before), `${file} doesn't contain ${JSON.stringify(before)}`);
  fs.writeFileSync(target, text.replace(before, () => after));
}

/** The samples of a domain copied in `<tmp>/dataverse/<domain>`. */
export class SampleModel {
  readonly root: string;
  readonly dir: string;
  private readonly samples: string;
  constructor(t: TestContext, domain: DomainName = 'metadata') {
    this.root = tempDir(t);
    this.dir = path.join(this.root, 'dataverse', domain);
    this.samples = pluginFiles(domain).samples;
    copyDir(this.samples, this.dir);
  }
  edit(file: string, before: string, after: string): void {
    editFile(this.dir, file, before, after);
  }
  reset(): void {
    fs.rmSync(this.dir, { recursive: true });
    copyDir(this.samples, this.dir);
  }
}

export interface Output {
  code: number;
  out: string;
  err: string;
}

/** Runs a function with stdout and stderr captured. */
export async function capture(run: () => number | void | Promise<number | void>): Promise<Output> {
  const streams = { out: process.stdout.write.bind(process.stdout), err: process.stderr.write.bind(process.stderr) };
  const result = { code: 0, out: '', err: '' };
  process.stdout.write = (chunk: string | Uint8Array) => ((result.out += String(chunk)), true);
  process.stderr.write = (chunk: string | Uint8Array) => ((result.err += String(chunk)), true);
  try {
    result.code = (await run()) ?? 0;
  } finally {
    process.stdout.write = streams.out;
    process.stderr.write = streams.err;
  }
  return result;
}

export const dvac = (...argv: string[]): Promise<Output> => capture(() => main(argv));

/** Environment variables for the time of a test; undefined removes one. */
export function setEnv(t: TestContext, values: Record<string, string | undefined>): void {
  for (const [name, value] of Object.entries(values)) {
    const before = process.env[name];
    t.after(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

/** The environment is given by nothing but the test. */
export const cleanEnv = (t: TestContext): void => { setEnv(t, { DATAVERSE_URL: undefined, ENVIRONMENT_STAGE: undefined, TENANT_ID: undefined }); };

/** An HTTP transport that records the requests and answers what a function returns. */
export function fakeHttp(answer: (request: HttpRequest) => Partial<HttpResponse>): { sent: HttpRequest[]; send: HttpSend } {
  const sent: HttpRequest[] = [];
  return {
    sent,
    send: (request) => {
      sent.push(request);
      const response = { status: 200, headers: {}, body: '', ...answer(request) };
      return Promise.resolve({ bytes: Buffer.from(response.body), ...response });
    },
  };
}

/** Every file below a folder. */
export const filesOf = (folder: string): string[] =>
  fs.readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).sort();

/** Name and text of every file below a folder. */
export const snapshot = (folder: string): string[][] => filesOf(folder).map((f) => [f, fs.readFileSync(f, 'utf8')]);

/** sha256 and mtime of every file below a folder. */
export const digest = (folder: string): unknown[] =>
  filesOf(folder).map((f) => [
    f, crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'), fs.statSync(f, { bigint: true }).mtimeNs,
  ]);

export const includes = (text: string, part: string): void => { assert.ok(text.includes(part), `${part}\nnot in:\n${text}`); };
export const excludes = (text: string, part: string): void => { assert.ok(!text.includes(part), `${part}\nis in:\n${text}`); };

/** A JSON text as a mapping of Python values. */
export const json = (value: unknown): Dict => loads(JSON.stringify(value)) as Dict;
