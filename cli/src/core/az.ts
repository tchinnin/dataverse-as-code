/** Azure CLI session: access tokens for the environment, without a new login when one exists. */
import { GuardError, MissingToolError } from './errors.ts';
import { run, which } from './exec.ts';
import { loads } from './json.ts';
import { PyError, elements, get, lower, str, strip, truthy } from './python.ts';
import type { Value } from './python.ts';

export type AzJson = (args: readonly string[]) => Value;

/** Seconds: az answers in a few, unless it waits for someone. */
const AZ_LIMIT = 120;

export const azPath = (): string | null => which('az');

export const azJson: AzJson = (args) => {
  const exe = azPath();
  if (!exe) throw new MissingToolError('Azure CLI (az) not found → install it, then run: az login');
  const { code, stdout, stderr } = run(exe, [...args, '-o', 'json'], AZ_LIMIT);
  if (code !== 0) {
    throw new GuardError(
      `az ${args.join(' ')} failed: ${strip(stderr) || strip(stdout)}` +
        "\n  → check 'az account list' for a session in the right tenant before running: az login" +
        (args.includes('--tenant') ? ' --tenant <TENANT_ID>' : ''),
    );
  }
  return azAnswer(stdout, args);
};

/** The JSON az printed, also when a warning stands before or after it. */
export function azAnswer(stdout: string, args: readonly string[]): Value {
  const from = stdout.search(/^[[{]/m);
  const to = Math.max(stdout.lastIndexOf('}'), stdout.lastIndexOf(']')) + 1;
  for (const text of [stdout || 'null', from < 0 ? '' : stdout.slice(from, to)]) {
    try {
      return loads(text);
    } catch (error) {
      if (!(error instanceof PyError && error.kind === 'ValueError')) throw error;
    }
  }
  // Never the answer itself: it may hold a token.
  throw new GuardError(`az ${args.join(' ')} did not answer in JSON → run 'az ${args.join(' ')}' in a terminal to see what it prints`);
}

const userName = (account: Value): Value => {
  const user = get(account, 'user');
  return truthy(user) ? get(user, 'name') : null;
};

function sessionOf(account: Value): string {
  const name = get(account, 'name');
  return `${truthy(userName(account)) ? str(userName(account)) : '?'} (tenant ${str(get(account, 'tenantId'))}, ` +
    `subscription ${str(truthy(name) ? name : get(account, 'id'))})`;
}

/**
 * Access token for a resource, and the az session it came from.
 *
 * Without a tenant, the active az account is used. With one, a session that already exists in
 * that tenant is reused: the active account when it belongs to the tenant, else the accounts of
 * `az account list` in that tenant, else `--tenant`. A new `az login` is only needed when none
 * of them gives a token.
 *
 * The third value lists the sessions of other users in that tenant: the environment may know one of them
 * and not the account that was picked.
 */
export function azToken(resource: string, tenant: string | null, az: AzJson = azJson): [Value, string, string[]] {
  const base = ['account', 'get-access-token', '--resource', resource];
  if (!tenant) return [az(base), 'active az account', []];
  const wanted = tenant.toLowerCase();
  let accounts: Value[] = [];
  try {
    accounts = elements(az(['account', 'list', '--all']));
  } catch (error) {
    if (!(error instanceof GuardError) || error instanceof MissingToolError) throw error;
  }
  const isDefault = (a: Value): boolean => truthy(get(a, 'isDefault'));
  const rank = (a: Value): number => (isDefault(a) ? 0 : 2) + (get(a, 'state', 'Enabled') === 'Enabled' ? 0 : 1);
  const same = accounts
    .filter((a) => {
      const id = get(a, 'tenantId');
      return truthy(id) && lower(id) === wanted;
    })
    .sort((a, b) => rank(a) - rank(b));
  const attempts: [string[], string][] = [];
  const users = new Set<string>();
  const sessions: string[] = [];
  for (const a of same) {
    const user = truthy(userName(a)) ? lower(userName(a)) : '';
    const id = get(a, 'id');
    if (isDefault(a)) attempts.push([[...base, '--tenant', tenant], sessionOf(a)]);
    else if (!users.has(user) && truthy(id)) attempts.push([[...base, '--subscription', str(id)], sessionOf(a)]);
    if (!users.has(user)) sessions.push(sessionOf(a));
    users.add(user);
  }
  if (!same.some(isDefault)) attempts.push([[...base, '--tenant', tenant], `active az user, tenant ${tenant}`]);
  const errors: string[] = [];
  for (const [args, session] of attempts) {
    try {
      return [az(args), session, sessions.filter((s) => s !== session)];
    } catch (error) {
      if (!(error instanceof GuardError)) throw error;
      errors.push(error.message.split('\n')[0] ?? '');
    }
  }
  const found = same.length
    ? `${same.length} account(s) of 'az account list' in tenant ${tenant} gave no token`
    : `no account of 'az account list' is in tenant ${tenant}`;
  throw new GuardError(
    `no usable az session for tenant ${tenant}: ${found}${errors.map((e) => `\n    ${e}`).join('')}` +
      `\n  → run: az login --tenant ${tenant}`,
  );
}

/** `user (tenant id)` read from the access token — no extra az call. */
export function tokenAccount(token: string): string {
  try {
    const payload = token.split('.')[1];
    if (payload === undefined) return '?';
    const claims = loads(Buffer.from(payload, 'base64url').toString('utf8'));
    const user = ['upn', 'unique_name', 'preferred_username', 'appid'].map((k) => get(claims, k)).find(truthy);
    return `${user === undefined ? '?' : str(user)} (tenant ${str(get(claims, 'tid', '?'))})`;
  } catch {
    return '?';
  }
}

/** The tenant of an environment, named by the header of its 401. */
const tenantOf = (challenge: string | undefined): string | null =>
  /login\.[\w.]+\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/i.exec(challenge ?? '')?.[1]?.toLowerCase() ?? null;

export interface Refusal {
  token: string;
  /** The environment read the token: the user is missing there. Otherwise the token itself is refused. */
  unknownUser?: boolean;
  /** `WWW-Authenticate` of the answer. */
  challenge?: string | undefined;
  /** The tenant the command was given. */
  tenant: string | null;
  /** Sessions of other users in that tenant. */
  others: readonly string[];
}

/** Why the environment refused an account, and what to do about it. */
export function refusedAccount({ token, unknownUser = false, challenge, tenant, others }: Refusal): string {
  const account = tokenAccount(token);
  const home = tenantOf(challenge);
  const elsewhere = home !== null && !account.toLowerCase().includes(home);
  const reason = `the environment refuses the account ${account}${elsewhere ? `: it belongs to tenant ${home}` : ''}`;
  if (elsewhere || (!tenant && !unknownUser)) {
    const id = home ?? '<TENANT_ID>';
    return `${reason} → set TENANT_ID=${id} in the .env.<stage> file or pass --tenant ${id}; if no az session exists there, az login --tenant ${id}`;
  }
  const known = others.length
    ? `another az session exists in this tenant: ${others.join('; ')} — to use it, az account set --subscription <its subscription>; otherwise `
    : '';
  return `${reason} → ${known}ask an administrator to add this account to the environment, or sign in with one that has access: az login${tenant ? ` --tenant ${tenant}` : ''}`;
}
