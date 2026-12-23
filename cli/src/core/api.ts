/** Dataverse Web API client: token, headers, retries, paging. */
import { azToken, refusedAccount, tokenAccount } from './az.ts';
import type { Environment } from './env.ts';
import { ApiError, GuardError, NetworkError } from './errors.ts';
import { send } from './http.ts';
import type { HttpRequest, HttpResponse, HttpSend } from './http.ts';
import { dumps, loads } from './json.ts';
import type { Json } from './json.ts';
import { grey, print, printError } from './output.ts';
import { PyError, elements, get, item, str, strip, toFloat, truthy } from './python.ts';
import type { Value } from './python.ts';

export const API_VERSION = 'v9.2';

/** Associates a created or updated component with a solution. The documented name is
 * MSCRM.SolutionUniqueName: Dataverse silently ignores an unknown header, and the component
 * lands outside the solution. */
export const SOLUTION_HEADER = 'MSCRM.SolutionUniqueName';

/** Error codes of the metadata cache: the same request succeeds later. A lock is known by its message. */
const TRANSIENT_CODES = ['0x80040216', '0x80060891'];
/** SQL Server cancelled the request to end a deadlock: nothing was written. The code of the error,
 * 0x80044150, also covers lasting ones. */
const DEADLOCK = /\bSql Number: 1205\b/i;
/** "The user is not a member of the organization." */
const NOT_A_MEMBER = '0x80072560';
const ATTEMPTS = 6;

export interface ApiOptions {
  /** `dvac-<domain>`, sent as User-Agent. */
  agent: string;
  /** Environment variable that prints every call with its duration. */
  debugVariable: string;
  send?: HttpSend;
  sleep?: (seconds: number) => Promise<void>;
  getToken?: (resource: string, tenant: string | null) => [Value, string, string[]?];
}

export interface RequestOptions {
  headers?: Record<string, string>;
  /** Error codes that fail at once, even when they are usually transient. */
  fatal?: readonly string[];
}

export const sleep = (seconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, seconds * 1000));

/** `urllib.parse.quote(text, safe=safe)`. */
export const quote = (text: string, safe: string): string =>
  text.replace(/[^\w.~-]/gu, (ch) =>
    safe.includes(ch) ? ch
      : Array.from(new TextEncoder().encode(ch), (b) => `%${b.toString(16).toUpperCase().padStart(2, '0')}`).join(''),
  );
/** A text literal of an OData filter or key: quoted, its apostrophes doubled. */
export const odataText = (text: string): string => `'${text.replaceAll("'", "''")}'`;

export const quoteQuery = (query: string): string => quote(query, "=&$(),'/;");

/** Seconds asked by a Retry-After header, given in seconds or as a date. 0: nothing usable. */
export function retryAfter(value: string | undefined): number {
  const text = strip(value ?? '');
  if (/^\d+(?:\.\d+)?$/.test(text)) return Math.ceil(Number(text));
  const date = /^\w{3}, \d{1,2} \w{3} \d{4} [\d:]+ GMT$/.test(text) ? Date.parse(text) : NaN;
  return Number.isNaN(date) ? 0 : Math.max(0, Math.ceil((date - Date.now()) / 1000));
}

export class Api {
  /** Adds "Consistency: Strong": reads bypass the metadata cache and see changes made just before. */
  strong = false;
  azSession: string | null = null;
  readonly url: string;
  private readonly tenant: string | null;
  private readonly base: string;
  private readonly options: ApiOptions;
  private readonly sendRequest: HttpSend;
  readonly sleep: (seconds: number) => Promise<void>;
  private accessToken: string | null = null;
  private otherSessions: readonly string[] = [];
  private expires = 0;

  constructor(env: Pick<Environment, 'url' | 'tenant'>, options: ApiOptions) {
    this.url = env.url;
    this.tenant = env.tenant;
    this.base = `${env.url}/api/data/${API_VERSION}`;
    this.options = options;
    this.sendRequest = options.send ?? send;
    this.sleep = options.sleep ?? sleep;
  }

  token(): string {
    const now = Date.now() / 1000;
    if (this.accessToken && now < this.expires - 120) return this.accessToken;
    const [data, session, others = []] = (this.options.getToken ?? azToken)(this.url, this.tenant);
    this.azSession = session;
    this.otherSessions = others;
    this.accessToken = str(item(data, 'accessToken'));
    const expires = get(data, 'expires_on');
    this.expires = truthy(expires) ? toFloat(expires).value : now + 1800;
    return this.accessToken;
  }

  /** `user (tenant id)` of the token. */
  account(): string {
    return tokenAccount(this.token());
  }

  private address(path: string): string {
    if (/^https?:/i.test(path)) {
      // A next page: the token only ever goes to the environment.
      if (!path.toLowerCase().startsWith(`${this.url.toLowerCase()}/`)) {
        throw new NetworkError(`the server points to another address (${path.split('?')[0] ?? ''}) — refusing to follow it`);
      }
      return path;
    }
    const at = path.indexOf('?');
    return `${this.base}/${at < 0 ? path : `${path.slice(0, at)}?${quoteQuery(path.slice(at + 1))}`}`;
  }

  /** Address of a query, with each option encoded on its own: a filter may hold `&` or `#`. Empty
   * options are left out. */
  query(path: string, options: Record<string, string>): string {
    const given = Object.entries(options).filter(([, value]) => value);
    const query = given.map(([name, value]) => `$${name}=${quote(value, "'(),$/=:")}`).join('&');
    return `${this.base}/${path}${query && '?'}${query}`;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token()}`,
      Accept: 'application/json',
      'Content-Type': 'application/json; charset=utf-8',
      'OData-MaxVersion': '4.0',
      'OData-Version': '4.0',
      'User-Agent': this.options.agent,
      ...(this.strong ? { Consistency: 'Strong' } : {}),
      ...extra,
    };
  }

  /** The error of an answer; when the account is refused, it says which one and what to do. */
  private failure({ status, headers }: Pick<HttpResponse, 'status' | 'headers'>, code: string | null, message: string, path: string): ApiError {
    if (status !== 401 && code?.toLowerCase() !== NOT_A_MEMBER) return new ApiError(status, code, message, path);
    const hint = refusedAccount({
      token: this.token(), unknownUser: status !== 401, challenge: headers['www-authenticate'], tenant: this.tenant, others: this.otherSessions,
    });
    return new ApiError(status, code, [strip(message), hint].filter(Boolean).join(' — '), path);
  }

  /** Sends a request; a read whose connection is lost is sent once more. */
  private async sendOrRepeat(request: HttpRequest): Promise<HttpResponse> {
    try {
      return await this.sendRequest(request);
    } catch (error) {
      if (request.method !== 'GET' || !(error instanceof NetworkError) || !error.lost) throw error;
      print(grey('    … connection lost during a read, trying once more'));
      return this.sendRequest(request);
    }
  }

  private async call(method: string, path: string, body?: Json, options: RequestOptions = {}): Promise<{ body: string; entity: string }> {
    const data = body === undefined ? null : dumps(body);
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const headers = this.headers(options.headers);
      const started = performance.now();
      const response = await this.sendOrRepeat({ method, url: this.address(path), headers, body: data });
      if (process.env[this.options.debugVariable]) {
        const ms = (performance.now() - started).toFixed(0).padStart(7);
        printError(`    [${ms} ms] ${response.status} ${method} ${path.slice(0, 160)}`);
      }
      if (response.status >= 200 && response.status < 300) {
        return { body: response.body, entity: response.headers['odata-entityid'] ?? '' };
      }
      const [code, message] = errorOf(response.body);
      const text = message.toLowerCase();
      // "Not found" (404, e.g. 0x80060888) is an answer, never a transient error: retrying it
      // would stall every plan on components that don't exist yet.
      const transient =
        response.status !== 404 &&
        !(options.fatal ?? []).includes((code ?? '').toLowerCase()) &&
        (response.status === 429 ||
          // Unavailable for a moment. A write is not sent again: it may have been done.
          (response.status === 503 && method === 'GET') ||
          TRANSIENT_CODES.includes(code ?? '') ||
          DEADLOCK.test(message) ||
          (text.includes('another') && (text.includes('customization') || text.includes('running'))));
      if (!transient || attempt === ATTEMPTS - 1) throw this.failure(response, code, message, path);
      const wait = retryAfter(response.headers['retry-after']) || 10 * (attempt + 1);
      print(grey(`    … transient error ${code ?? response.status}, retrying in ${wait}s`));
      await this.sleep(wait);
    }
    throw new ApiError(0, null, 'retries exhausted', path);
  }

  async request(method: string, path: string, body?: Json, options?: RequestOptions): Promise<Value> {
    const response = await this.call(method, path, body, options);
    if (!response.body) return new Map();
    try {
      return loads(response.body);
    } catch (error) {
      if (!(error instanceof PyError && error.kind === 'ValueError')) throw error;
      throw new NetworkError(
        `${this.url} answered ${pageOf(response.body) ?? 'something that is not JSON'} instead of the Web API ` +
          '→ check the environment URL with the user, and whether a proxy or a sign-in page stands in between',
      );
    }
  }

  /** Sends a request and returns the id of the OData-EntityId header: no read after the write. */
  async requestId(method: string, path: string, body?: Json, options?: RequestOptions): Promise<string | null> {
    const { entity } = await this.call(method, path, body, options);
    const at = entity.lastIndexOf('(');
    return at < 0 ? null : entity.slice(at + 1).replace(/\)+$/, '');
  }

  get(path: string, options?: RequestOptions): Promise<Value> {
    return this.request('GET', path, undefined, options);
  }

  /** Every row of a collection, page after page. */
  async getAll(path: string, options?: RequestOptions): Promise<Value[]> {
    const items: Value[] = [];
    let data = await this.get(path, options);
    for (;;) {
      items.push(...elements(get(data, 'value', [])));
      const next = get(data, '@odata.nextLink');
      if (!truthy(next)) return items;
      data = await this.get(str(next), options);
    }
  }

  async getOrNull(path: string): Promise<Value> {
    try {
      return await this.get(path);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
  }

  /** The content of a file column, or null when there is none to read. */
  async download(path: string): Promise<Uint8Array | null> {
    const headers = this.headers({ Accept: '*/*' });
    const response = await this.sendOrRepeat({ method: 'GET', url: this.address(path), headers, body: null });
    const { status, bytes, body } = response;
    if (status >= 200 && status < 300) return bytes;
    if (status === 400 || status === 404) return null;
    throw this.failure(response, null, pageOf(body) ?? body, path);
  }
}

/** What a web page is, in a few words, or null when the text is not one. */
function pageOf(text: string): string | null {
  if (!/^\s*<(?:!doctype|html|head|body)\b/i.test(text)) return null;
  const title = strip(/<title[^>]*>([^<]*)/i.exec(text)?.[1] ?? '').replace(/\s+/g, ' ').slice(0, 100);
  return `a web page${title ? ` (${title})` : ''}`;
}

function errorOf(raw: string): [string | null, string] {
  let parsed: Value;
  try {
    parsed = loads(raw);
  } catch (error) {
    if (error instanceof PyError && error.kind === 'ValueError') return [null, pageOf(raw) ?? raw];
    throw error;
  }
  const error = get(parsed, 'error', new Map());
  const code = get(error, 'code');
  const message = get(error, 'message', raw);
  return [code === null ? null : str(code), message === null ? 'None' : str(message)];
}

/** They exist, unmanaged, in every environment: they say nothing about where the work is done. */
const BUILT_IN_SOLUTIONS: readonly string[] = ['default', 'active'];

/** The guard of the customizations: they only change where their solution is unmanaged. Returns the id
 * of the solution. */
export async function checkSolution(api: Pick<Api, 'getAll' | 'url'>, solution: string): Promise<string> {
  if (BUILT_IN_SOLUTIONS.includes(solution.toLowerCase())) {
    throw new GuardError(`solution '${solution}' is built into every environment — name the solution of the project`);
  }
  const rows = await api.getAll(
    `solutions?$select=solutionid,uniquename,ismanaged&$filter=uniquename eq ${odataText(solution)}`,
  );
  const row = rows[0];
  if (row === undefined) {
    throw new GuardError(
      `solution '${solution}' not found in ${api.url} — create it first (official skill: dataverse:dv-solution)`,
    );
  }
  if (truthy(get(row, 'ismanaged'))) {
    throw new GuardError(
      `solution '${solution}' is MANAGED in ${api.url} — refusing to run. ` +
        'Customizations only change in the environment where their solution is unmanaged.',
    );
  }
  return str(item(row, 'solutionid'));
}
