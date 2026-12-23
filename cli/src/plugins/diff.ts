/** What must change on the server for it to match the model. */
import * as path from 'node:path';
import type { PlanDiff } from '../core/plan.ts';
import { equal, sortText, str, truthy } from '../core/python.ts';
import type { Value } from '../core/python.ts';
import { OPTIONAL_PARAM_FIELDS, OPTIONAL_STEP_FIELDS, PARAM_SECTIONS } from './model.ts';
import type { CustomApi, Image, Step } from './model.ts';
import { COMPONENT_TABLE } from './server.ts';
import type { ComponentKind, ServerCustomApi, ServerState, ServerStep, ServerUnit, Unit } from './server.ts';

/** `[server, model]` by field. */
export type Changes = { [field: string]: [Value, Value] };

export type Kind = ComponentKind | 'plugintype' | 'image';
export type Op = 'create' | 'update' | 'push' | 'delete';

export type Action = {
  op: Op;
  kind: Kind;
  /** Name of the package or assembly. */
  unit: string;
  name: string;
  id?: string;
  detail?: string;
  /** Component type to add to the solution: the action changes nothing else. */
  component?: number;
  changes?: Changes;
  /** The step and the name of an image. */
  step?: string;
  image?: string;
  /** The Custom API and the name of a parameter. */
  api?: string;
  param?: string;
};

export type Blocked = { kind: Kind; name: string; field: string; server: Value; model: Value; reason: string };
export type Unmanaged = { kind: Kind; name: string; detail: string };
export type PluginDiff = PlanDiff<Action, Blocked, Unmanaged> & { notes: string[] };

/** Deletes run first: a package update that removes a type still used by a step is rejected. */
const PHASES: readonly (readonly [Op, Kind])[] = [
  ['delete', 'image'], ['delete', 'step'],
  ['create', 'package'], ['create', 'assembly'], ['update', 'package'], ['update', 'assembly'],
  ['push', 'package'], ['push', 'assembly'], ['create', 'plugintype'],
  ['create', 'customapi'], ['update', 'customapi'], ['create', 'request'], ['update', 'request'],
  ['create', 'response'], ['update', 'response'],
  ['create', 'step'], ['update', 'step'], ['create', 'image'], ['update', 'image'],
];
/** The solution membership runs last, parents before children. */
const SOLUTION_ORDER: readonly Kind[] = ['package', 'assembly', 'customapi', 'request', 'response', 'step'];
const phaseOf = (a: Action): number => (a.component === undefined
  ? PHASES.findIndex(([op, kind]) => op === a.op && kind === a.kind)
  : PHASES.length + SOLUTION_ORDER.indexOf(a.kind));

/** An empty list of image columns captures them all. */
const columns = (image: Image): string => `${str(image.type)} (${image.attributes.join(', ') || 'all columns'})`;
const stepDetail = (s: Step): string => `${s.message} ${s.table ?? '(any table)'} ${str(s.stage)} ${str(s.mode)}`;

const differences = <F extends string>(
  fields: readonly F[], want: { readonly [field in F]?: Value }, have: { readonly [field in F]?: Value },
): Changes => Object.fromEntries(
  fields.filter((f) => want[f] !== undefined && !equal(have[f] ?? null, want[f])).map((f) => [f, [have[f] ?? null, want[f] ?? null]]),
);

const minus = (keys: Iterable<string>, ...others: { has: (key: string) => boolean }[]): string[] =>
  sortText([...keys].filter((k) => !others.some((o) => o.has(k))));

/** The changes of one package or assembly. */
class UnitDiff {
  private readonly unit: Unit;
  private readonly server: ServerUnit;
  private readonly state: ServerState;
  private readonly out: PluginDiff;

  constructor(unit: Unit, server: ServerUnit, state: ServerState, out: PluginDiff) {
    this.unit = unit;
    this.server = server;
    this.state = state;
    this.out = out;
  }

  private act(op: Op, kind: Kind, name: string, extra: Omit<Action, 'op' | 'kind' | 'unit' | 'name'> = {}): void {
    this.out.actions.push({ op, kind, unit: this.unit.name, name, ...extra });
  }

  private block(kind: Kind, name: string, field: string, server: Value, model: Value, reason: string): void {
    this.out.blocked.push({ kind, name, field, server, model, reason });
  }

  private membership(kind: ComponentKind, name: string, id: string, extra: Pick<Action, 'api' | 'param'> = {}): void {
    const { solution } = this.unit;
    const component = this.state.componentTypes[kind];
    if (component === null || this.state.solutions.get(solution)?.members.has(id.toLowerCase())) return;
    this.act('update', kind, name, { id, component, changes: { solution: ['absent', solution] }, ...extra });
  }

  run(): void {
    const registered = this.registration();
    if (registered === null) return;
    this.types(registered.newContent);
    for (const [key, want] of this.unit.custom_apis) this.customApi(want, this.server.custom_apis.get(key));
    for (const name of this.server.scope_apis) {
      this.out.unmanaged.push({ kind: 'customapi', name, detail: `implemented by ${this.unit.name}` });
    }
    this.steps();
  }

  /** The package or assembly itself. Null: blocked, nothing else is compared. */
  private registration(): { newContent: boolean } | null {
    const { kind, name, artifact } = this.unit;
    const { id, sha256, version } = this.server;
    const modelId = this.unit.id;
    if (id === null) {
      if (modelId) {
        this.block(
          kind, name, 'id', null, modelId,
          `no ${kind} named '${name}' on the server, but the YAML holds an id — remove 'id:' only to register a new ${kind} deliberately`,
        );
        return null;
      }
      this.act('create', kind, name, {
        detail: path.basename(artifact.path) + (artifact.version ? ` version ${artifact.version}` : ''),
      });
      return { newContent: true };
    }
    if (modelId && modelId.toLowerCase() !== id.toLowerCase()) {
      this.block(kind, name, 'id', id, modelId, `the YAML id points to another ${kind} — the name is the identity; fix the id`);
      return null;
    }
    if (!modelId) this.act('update', kind, name, { id, changes: { id: [null, id] } });
    let newContent = false;
    if (sha256 !== null) {
      newContent = sha256 !== artifact.sha256;
      if (newContent) {
        const short = (sha: string): string => `sha256:${sha.slice(0, 12)}`;
        this.act('push', kind, name, { id, changes: { content: [short(sha256), short(artifact.sha256)] } });
      }
    } else if (kind === 'package') {
      this.out.notes.push(`${name}: server content not readable — compared the package version`);
      newContent = !equal(truthy(version) ? version : '', artifact.version);
      if (newContent) this.act('push', kind, name, { id, changes: { version: [version, artifact.version] } });
    } else this.out.notes.push(`${name}: server content not readable — content changes are not detected`);
    // The assemblies of a package are not solution components: the package carries them.
    this.membership(kind, name, id);
    return { newContent };
  }

  private types(newContent: boolean): void {
    const { steps, custom_apis: apis, kind } = this.unit;
    const used = [...steps.map((s) => s.plugin), ...[...apis.values()].map((a) => a.plugin ?? null).filter(truthy)];
    for (const type of new Set(used.map(str))) {
      if (this.server.types.has(type)) continue;
      if (kind === 'assembly') this.act('create', 'plugintype', type);
      else if (!newContent) {
        this.block(
          'plugintype', type, 'plugin', null, type,
          'this class is not in the package on the server — build the code that contains it; the next plan pushes the new package',
        );
      }
    }
  }

  private customApi(want: CustomApi, have: ServerCustomApi | undefined): void {
    const name = want.uniquename;
    if (!have) {
      this.act('create', 'customapi', name, {
        detail: `${str(want.binding)}${want.bound_table ? ` ${want.bound_table}` : ''} ${want.is_function ? 'function' : 'action'}` +
          `, ${want.request.size} request / ${want.response.size} response`,
      });
      return;
    }
    const fixed = differences(['binding', 'bound_table', 'is_function', 'allowed_steps', 'workflow_enabled'], want, have);
    for (const [field, [server, model]] of Object.entries(fixed)) {
      this.block(
        'customapi', name, field, server, model,
        'cannot be changed once the Custom API exists — revert the YAML, or create a new Custom API and migrate its callers',
      );
    }
    const changes = differences(['display_name', 'is_private', 'name', 'description', 'execute_privilege', 'plugin'], want, have);
    if (!Object.keys(fixed).length && Object.keys(changes).length) this.act('update', 'customapi', name, { id: have.id, changes });
    this.membership('customapi', name, have.id);
    for (const section of PARAM_SECTIONS) this.params(section, want, have);
  }

  private params(section: 'request' | 'response', want: CustomApi, have: ServerCustomApi): void {
    const api = want.uniquename;
    for (const [key, param] of want[section]) {
      const existing = have[section].get(key);
      const name = `${api}.${param.uniquename}`;
      const names = { api, param: param.uniquename };
      if (!existing) {
        this.act('create', section, name, { detail: str(param.type), ...names });
        continue;
      }
      const fixed = differences(['type', 'table', 'optional'], param, existing);
      for (const [field, [server, model]] of Object.entries(fixed)) {
        this.block(section, name, field, server, model, 'cannot be changed once created — add a new parameter instead');
      }
      const changes = differences(OPTIONAL_PARAM_FIELDS, param, existing);
      if (!Object.keys(fixed).length && Object.keys(changes).length) this.act('update', section, name, { id: existing.id, changes, ...names });
      this.membership(section, name, existing.id, names);
    }
    for (const key of minus(have[section].keys(), want[section])) {
      this.out.unmanaged.push({
        kind: section, name: `${api}.${have[section].get(key)?.uniquename ?? key}`, detail: 'never deleted — removing it breaks callers',
      });
    }
  }

  private steps(): void {
    const { duplicate_steps: shared, steps } = this.server;
    const duplicates = new Set(shared.map((n) => n.toLowerCase()));
    for (const name of shared) {
      this.block(
        'step', name, 'name', 'shared by several steps', 'unique',
        `several steps of ${this.unit.name} carry this name on the server and cannot be told apart — ` +
          'rename all but one on the server, then run export and plan again',
      );
    }
    const wanted = new Set<string>();
    for (const want of this.unit.steps) {
      const key = want.name.toLowerCase();
      wanted.add(key);
      if (duplicates.has(key)) continue;
      const have = steps.get(key);
      if (have) this.step(want, have);
      else {
        this.act('create', 'step', want.name, { detail: stepDetail(want) });
        for (const image of want.images.values()) {
          this.act('create', 'image', `${want.name} / ${image.name}`, { step: want.name, image: image.name, detail: columns(image) });
        }
      }
    }
    for (const key of minus(steps.keys(), wanted, duplicates)) {
      const step = steps.get(key);
      if (!step) continue;
      const images = step.images.size ? `, and its ${step.images.size} image(s)` : '';
      this.act('delete', 'step', step.name, { id: step.id, detail: stepDetail(step) + images });
    }
  }

  private step(want: Step, have: ServerStep): void {
    const changes = differences(
      ['plugin', 'message', 'table', 'stage', 'mode', 'rank', 'filtering_attributes', 'enabled', ...OPTIONAL_STEP_FIELDS], want, have,
    );
    if (have.message.toLowerCase() === want.message.toLowerCase()) delete changes.message;
    const moved = (['table', 'message'] as const).find((field) => field in changes);
    if (moved && !want.table) {
      this.block(
        'step', want.name, moved, have[moved], want[moved],
        'cannot be changed on an existing step that has no table in the model — rename the step so the plan recreates it',
      );
    } else if (Object.keys(changes).length) this.act('update', 'step', want.name, { id: have.id, changes });
    if (have.impersonates) {
      this.out.unmanaged.push({ kind: 'step', name: want.name, detail: 'runs as a chosen user, which the format does not describe' });
    }
    this.membership('step', want.name, have.id);
    const duplicates = new Set(have.duplicate_images.map((n) => n.toLowerCase()));
    for (const name of have.duplicate_images) {
      this.block(
        'image', `${want.name} / ${name}`, 'name', 'shared by several images', 'unique',
        'several images of this step carry this name on the server — rename all but one on the server, then run export and plan again',
      );
    }
    for (const [key, image] of want.images) {
      if (duplicates.has(key)) continue;
      const existing = have.images.get(key);
      const name = `${want.name} / ${image.name}`;
      const names = { step: want.name, image: image.name };
      if (!existing) {
        this.act('create', 'image', name, { detail: columns(image), ...names });
        continue;
      }
      const imageChanges = differences(['alias', 'type', 'attributes', 'message_property'], image, existing);
      if (Object.keys(imageChanges).length) this.act('update', 'image', name, { id: existing.id, changes: imageChanges, ...names });
    }
    for (const key of minus(have.images.keys(), want.images, duplicates)) {
      const image = have.images.get(key);
      if (image) this.act('delete', 'image', `${want.name} / ${image.name}`, { id: image.id, detail: columns(image) });
    }
  }
}

export function diff(units: readonly Unit[], state: ServerState): PluginDiff {
  const out: PluginDiff = { actions: [], blocked: [], unmanaged: [], notes: [] };
  for (const [kind, table] of Object.entries(COMPONENT_TABLE)) {
    if (state.componentTypes[kind as ComponentKind] !== null) continue;
    out.notes.push(
      `solution component type of '${table}' unknown in this environment — solution membership of ${kind} components is not checked`,
    );
  }
  for (const unit of units) {
    const server = state.units.get(unit.name.toLowerCase());
    if (!server) throw new Error(`the state of ${unit.name} was not read`);
    new UnitDiff(unit, server, state, out).run();
  }
  // Stable: keeps the order of the model within a phase.
  out.actions.sort((a, b) => phaseOf(a) - phaseOf(b));
  return out;
}

/** The actions the user must confirm twice: permanent names, immutable APIs, deletes. */
export const doubleConfirmation = (actions: readonly Action[]): string[] =>
  actions
    .filter(({ op, kind }) => op === 'delete' || (op === 'create' && ['package', 'assembly', 'customapi'].includes(kind)))
    .map(({ op, kind, name }) => `${op} ${kind} ${name}`);
