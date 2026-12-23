/**
 * Writes the rows of a plan.
 *
 * Creates, updates, changes of state and links go through CreateMultiple / UpdateMultiple when
 * the table supports them. A failed batch is split in two and sent again until the failing row is
 * alone; that row is then sent on its own request, which gives the real error. Deletes and
 * cleared lookups always go row by row.
 */
import { odataText } from '../core/api.ts';
import type { Api } from '../core/api.ts';
import { ApiError, NetworkError } from '../core/errors.ts';
import type { Json } from '../core/json.ts';
import { PyError, elements, equal, get, item, repr, str, truthy } from '../core/python.ts';
import type { Value } from '../core/python.ts';
import { PHASE } from './diff.ts';
import type { Action, CreateRow, DataDiff, UpdateRow } from './diff.ts';

/** Microsoft suggests 100 to 1,000 rows in a request, fewer with plug-ins. */
export const BATCH_SIZE = 100;

/** `link`: the lookups to rows that the same plan creates. */
export type Operation = Action['op'] | 'link';
/** One write of a plan. */
export type Step = { op: 'link'; action: CreateRow | UpdateRow } | { op: Action['op']; action: Action };
export interface Group {
  op: Operation;
  table: string;
  actions: Action[];
}

const MESSAGES: Partial<Record<Operation, string>> = {
  create: 'CreateMultiple', update: 'UpdateMultiple', activate: 'UpdateMultiple', deactivate: 'UpdateMultiple', link: 'UpdateMultiple',
};
/** A failed request on these tables writes nothing. On the others, a batch could be partly written. */
const TRANSACTIONAL = ['Standard', 'Activity'];

/** CustomAsync doesn't cover the Power Automate flows: they have their own header, which needs no privilege. */
const BYPASS: Record<string, [header: string, value: string]> = {
  sync: ['MSCRM.BypassBusinessLogicExecution', 'CustomSync'],
  async: ['MSCRM.BypassBusinessLogicExecution', 'CustomAsync'],
  flows: ['MSCRM.SuppressCallbackRegistrationExpanderJob', 'true'],
};

export function bypassHeaders(modes: readonly string[]): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const mode of modes) {
    const [name, value] = BYPASS[mode] ?? [];
    if (name !== undefined && value !== undefined) headers[name] = name in headers ? `${headers[name]},${value}` : value;
  }
  return headers;
}

/** What stops an apply. */
export abstract class ApplyFailure extends Error {
  /** Dataverse may or may not have written the last request. */
  abstract readonly unknown: boolean;
  readonly op: Operation;
  constructor(op: Operation, message: string) {
    super(message);
    this.op = op;
  }
}

/** A row failed on its own request: the cause is that row. */
export class RowFailure extends ApplyFailure {
  readonly action: Action;
  readonly unknown: boolean;
  constructor(op: Operation, action: Action, message: string, unknown = false) {
    super(op, message);
    this.action = action;
    this.unknown = unknown;
  }
}

/** A batch got no usable answer. */
export class UnknownOutcome extends ApplyFailure {
  readonly unknown = true;
  readonly table: string;
  readonly actions: readonly Action[];
  constructor(op: Operation, table: string, actions: readonly Action[], message: string) {
    super(op, message);
    this.table = table;
    this.actions = actions;
  }
}

/** Dataverse answered and rolled the batch back: its halves can be sent without writing a row
 * twice. An error of a gateway (502, 503, 504) says nothing about the rows. */
const isRolledBack = ({ status }: ApiError): boolean => status >= 400 && status <= 500;

/** The writes in order: rows, then links to the rows created meanwhile, then removals. */
export function stepsOf(actions: readonly Action[]): Step[] {
  const writes = actions.filter((a) => PHASE[a.op] <= 1);
  const linked = writes.filter((a): a is CreateRow | UpdateRow => 'links' in a && Object.keys(a.links).length > 0);
  return [
    ...writes.map((action): Step => ({ op: action.op, action })),
    ...linked.map((action): Step => ({ op: 'link', action })),
    ...actions.filter((a) => PHASE[a.op] > 1).map((action): Step => ({ op: action.op, action })),
  ];
}

/** The consecutive steps of a table in a phase, one group per operation: the rows of a table
 * don't depend on each other within a phase. */
export function groupsOf(steps: readonly Step[]): Group[] {
  const groups: Group[] = [];
  let current = new Map<Operation, Group>();
  let phase = '';
  for (const { op, action } of steps) {
    const at = `${op === 'link' ? op : PHASE[op]} ${action.table}`;
    if (at !== phase) current = new Map();
    phase = at;
    let group = current.get(op);
    if (!group) {
      group = { op, table: action.table, actions: [] };
      current.set(op, group);
      groups.push(group);
    }
    group.actions.push(action);
  }
  return groups;
}

type Report = (op: Operation, action: Action) => void;
export type WriteApi = Pick<Api, 'get' | 'query' | 'request' | 'requestId'>;

const rowId = ({ table, row }: Action): string => `${table}[${row}]`;

export class Applier {
  /** Requests sent to write. */
  requests = 0;
  private readonly api: WriteApi;
  private readonly batchSize: number;
  private readonly headers: Map<string, Record<string, string>>;
  /** Ids of the rows created by this apply. */
  private readonly created = new Map<string, string>();
  private readonly tables = new Map<string, { pk: string; messages: Set<string> }>();
  /** `<table> <message>` that never worked during this apply. */
  private readonly disabled = new Set<string>();
  private succeeded = 0;

  constructor(api: WriteApi, { bypass }: Pick<DataDiff, 'bypass'>, batchSize = BATCH_SIZE) {
    this.api = api;
    this.batchSize = Math.max(1, batchSize);
    this.headers = new Map(bypass.map(({ table, modes }) => [table, bypassHeaders(modes)]));
  }

  /** Runs the steps in order and reports each written row. Throws an ApplyFailure at the first failure. */
  async run(steps: readonly Step[], report: Report): Promise<void> {
    for (const { op, table, actions } of groupsOf(steps)) {
      // An update without a body only clears lookups.
      const alone = actions.filter((a) => op === 'update' && 'body' in a && !Object.keys(a.body).length);
      const bulk = actions.filter((a) => !alone.includes(a));
      if (bulk.length < 2 || !(await this.hasBulk(op, table))) {
        for (const a of actions) await this.one(op, a, report);
        continue;
      }
      for (const a of alone) await this.one(op, a, report);
      for (let i = 0; i < bulk.length; i += this.batchSize) {
        await this.batch(op, table, bulk.slice(i, i + this.batchSize), report);
      }
    }
  }

  private options(a: Action, extra: Record<string, string> = {}): { headers: Record<string, string> } {
    this.requests++;
    return { headers: { ...this.headers.get(a.table), ...extra } };
  }

  private send(a: Action, method: string, path: string, body?: Json, extra?: Record<string, string>): Promise<Value> {
    return this.api.request(method, path, body, this.options(a, extra));
  }

  // -- row by row -------------------------------------------------------------
  private idOf(a: Action): string {
    const id = 'id' in a ? a.id : this.created.get(rowId(a));
    if (id === undefined) throw new PyError('KeyError', repr(rowId(a)));
    return id;
  }

  /** What an operation writes in a row. */
  private bodyOf(op: Operation, a: Action): Record<string, Value> {
    if (op === 'link' && 'links' in a) return this.binds(a.links);
    if (a.op === 'create') return { ...a.body, ...this.binds(a.key_links ?? {}) };
    return 'body' in a ? a.body : {};
  }

  /** Links to the rows this apply created. */
  private binds(links: CreateRow['links']): Record<string, Value> {
    return Object.fromEntries(Object.entries(links).map(([navigation, { set, row }]) => {
      const id = this.created.get(row);
      if (id === undefined) throw new PyError('KeyError', repr(row));
      return [`${navigation}@odata.bind`, `/${set}(${id})`];
    }));
  }

  private async write(op: Operation, a: Action): Promise<void> {
    const body = this.bodyOf(op, a);
    if (op === 'create') {
      const id = await this.api.requestId('POST', a.set, body, this.options(a));
      this.created.set(rowId(a), id ?? 'None');
      return;
    }
    const address = `${a.set}(${this.idOf(a)})`;
    if (op === 'delete') {
      await this.send(a, 'DELETE', address);
      return;
    }
    if (Object.keys(body).length) await this.send(a, 'PATCH', address, body, { 'If-Match': '*' });
    if (op === 'update') await this.clearLookups(a);
  }

  private async clearLookups(a: Action): Promise<void> {
    if (!('unset' in a)) return;
    for (const navigation of a.unset) await this.send(a, 'DELETE', `${a.set}(${a.id})/${navigation}/$ref`);
  }

  private async one(op: Operation, a: Action, report: Report): Promise<void> {
    await this.guarded(op, a, () => this.write(op, a));
    report(op, a);
  }

  private async guarded(op: Operation, a: Action, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (error) {
      if (error instanceof NetworkError) {
        throw new RowFailure(op, a, `no response (${error.message}) — Dataverse may or may not have written it`, true);
      }
      if (error instanceof ApiError || (error instanceof PyError && error.kind === 'KeyError')) throw new RowFailure(op, a, error.message);
      throw error;
    }
  }

  // -- in batches -------------------------------------------------------------
  /** Primary id column and bulk messages of a table. */
  private async tableOf(table: string): Promise<{ pk: string; messages: Set<string> }> {
    const known = this.tables.get(table);
    if (known) return known;
    let found = { pk: '', messages: new Set<string>() };
    try {
      const definition = await this.api.get(`EntityDefinitions(LogicalName=${odataText(table)})?$select=PrimaryIdAttribute,TableType`);
      const filters = await this.api.get(this.api.query('sdkmessagefilters', {
        select: 'sdkmessagefilterid',
        filter: `primaryobjecttypecode eq ${odataText(table)} and (sdkmessageid/name eq 'CreateMultiple' or sdkmessageid/name eq 'UpdateMultiple')`,
        expand: 'sdkmessageid($select=name)',
      }));
      const type = get(definition, 'TableType');
      const messages = !truthy(type) || TRANSACTIONAL.includes(str(type)) ? elements(get(filters, 'value')) : [];
      found = {
        pk: str(item(definition, 'PrimaryIdAttribute')),
        messages: new Set(messages.map((m) => get(m, 'sdkmessageid')).filter(truthy).map((m) => str(get(m, 'name')))),
      };
    } catch (error) {
      if (!(error instanceof ApiError || (error instanceof PyError && error.kind === 'KeyError'))) throw error;
    }
    this.tables.set(table, found);
    return found;
  }

  private async hasBulk(op: Operation, table: string): Promise<boolean> {
    const message = MESSAGES[op];
    if (this.batchSize === 1 || message === undefined || this.disabled.has(`${table} ${message}`)) return false;
    return (await this.tableOf(table)).messages.has(message);
  }

  private async batch(op: Operation, table: string, actions: readonly Action[], report: Report): Promise<void> {
    if (actions.length === 1 || !(await this.hasBulk(op, table))) {
      for (const a of actions) await this.one(op, a, report);
      return;
    }
    try {
      await this.sendBatch(op, table, actions);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      const before = this.succeeded;
      const middle = Math.floor(actions.length / 2);
      await this.batch(op, table, actions.slice(0, middle), report);
      await this.batch(op, table, actions.slice(middle), report);
      // Every row passed on its own but no batch did: the message doesn't work for this table.
      if (this.succeeded === before) this.disabled.add(`${table} ${MESSAGES[op] ?? ''}`);
      return;
    }
    for (const a of actions) {
      if (op === 'update') await this.guarded(op, a, () => this.clearLookups(a));
      report(op, a);
    }
  }

  /** Throws an ApiError when nothing was written, an UnknownOutcome when it can't be known. */
  private async sendBatch(op: Operation, table: string, actions: readonly Action[]): Promise<void> {
    const [first] = actions;
    if (!first) return;
    const { pk } = await this.tableOf(table);
    const targets = actions.map((a) => ({
      '@odata.type': `Microsoft.Dynamics.CRM.${table}`, ...(op === 'create' ? {} : { [pk]: this.idOf(a) }), ...this.bodyOf(op, a),
    }));
    let answer: Value;
    try {
      answer = await this.send(first, 'POST', `${first.set}/Microsoft.Dynamics.CRM.${MESSAGES[op] ?? ''}`, { Targets: targets });
    } catch (error) {
      if (error instanceof NetworkError) throw new UnknownOutcome(op, table, actions, `no response (${error.message})`);
      if (error instanceof ApiError && !isRolledBack(error)) throw new UnknownOutcome(op, table, actions, error.message);
      throw error;
    }
    if (op === 'create') {
      const ids = elements(get(answer, 'Ids'));
      if (!equal(ids.length, actions.length)) {
        throw new UnknownOutcome(op, table, actions, `CreateMultiple returned ${ids.length} id(s) for ${actions.length} row(s)`);
      }
      for (const [i, a] of actions.entries()) this.created.set(rowId(a), str(ids[i]));
    }
    this.succeeded++;
  }
}
