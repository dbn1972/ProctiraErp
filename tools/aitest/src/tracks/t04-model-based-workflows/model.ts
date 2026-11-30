/**
 * Workflow state machines: types and the pure logic shared by the exhaustive
 * walk, the fast-check model run and the table-vs-API report.
 *
 * A machine lists its states and transitions. Each transition names the
 * states it may fire from (`from`), its target, the role allowed to fire it
 * and the API call that fires it. Anything not in `from` is forbidden from
 * that state and must be refused with the entity left unchanged.
 */
import type { ApiResponse, Principal } from '../../foundation/index.js';

/** What the model says must happen when `transition` fires from `state`. */
export type Expectation = 'allow' | 'refuse' | 'noop';

/** Status codes that count as "refused" for a forbidden transition. */
export const REFUSAL_STATUSES: readonly number[] = [400, 409, 422, 423];
/** Status codes that count as "refused" for a caller whose role may not fire it. */
export const ROLE_DENIAL_STATUSES: readonly number[] = [403];

export interface Transition<E, Env> {
  name: string;
  /** States the transition may fire from. */
  from: readonly string[];
  /** Target state, one for all sources or per source state. */
  to: string | Readonly<Record<string, string>>;
  /**
   * States where firing again is a documented idempotent replay: a 2xx (or a
   * refusal) is fine as long as the state and the observed effect do not change.
   */
  noopFrom?: readonly string[];
  /**
   * Batch operations (rollover) do not refuse a forbidden member with a 4xx;
   * they skip it. Forbidden then means 2xx with the entity unchanged.
   */
  batch?: boolean;
  /**
   * Statuses that count as a refusal for this transition instead of
   * REFUSAL_STATUSES (for example 404 when there is nothing to act on yet).
   */
  refusal?: readonly number[];
  /** Role that may fire the transition. */
  role: string;
  /** Distinct user of `role` (two approvers of one role); default the role's single user. */
  actor?: string;
  /** A role that must be refused (403) from an allowed state. Omit to skip the role check. */
  deniedRole?: string;
  /** Where the rule comes from (code table, manual section). */
  source: string;
  /**
   * Optional per-entity observation (row count, due date) that must change
   * when the transition is allowed and must not change when it is refused.
   * Self-loop transitions (register a candidate, renew) use it.
   */
  observe?: (env: Env, e: E) => Promise<string>;
  fire(env: Env, e: E, as: Principal): Promise<ApiResponse>;
}

/**
 * A fixed path that must keep matching the model. Shrunk model-run
 * counterexamples are committed here so they run every night.
 */
export interface Sequence {
  name: string;
  path: readonly string[];
  why: string;
  /**
   * While this sequence is pending a fix, the model run skips a command when
   * `avoid(history, next)` is true, so it does not keep re-finding the defect.
   */
  avoid?: (history: readonly string[], next: string) => boolean;
}

export interface Machine<E, Env> {
  id: string;
  family: 'admissions' | 'leave-approvals' | 'exams' | 'library' | 'hostel';
  module: string;
  title: string;
  states: readonly string[];
  initial: string;
  /** Tables whose tenant digest must not change on a refused transition. */
  tables: readonly string[];
  transitions: ReadonlyArray<Transition<E, Env>>;
  /** Transitions of the workflow that have no API (internal jobs, missing routes). */
  untested?: ReadonlyArray<{ name: string; reason: string; prcMatch?: string }>;
  /** Regression paths (case ids wf-seq:<machine>:<name>). */
  sequences?: readonly Sequence[];
  /** Fresh entity in the initial state, created through the API. */
  create(env: Env): Promise<E>;
  /** Current state read back through the API. */
  read(env: Env, e: E): Promise<string>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyMachine = Machine<any, any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyTransition = Transition<any, any>;

export function expectationFor(t: AnyTransition, state: string): Expectation {
  if (t.from.includes(state)) return 'allow';
  if (t.noopFrom?.includes(state)) return 'noop';
  return 'refuse';
}

export function targetOf(t: AnyTransition, from: string): string {
  if (typeof t.to === 'string') return t.to;
  const to = t.to[from];
  if (to === undefined) throw new Error(`transition ${t.name} has no target from ${from}`);
  return to;
}

/** Model consistency errors (empty when the machine is well formed). */
export function validateMachine(m: AnyMachine): string[] {
  const errors: string[] = [];
  const states = new Set(m.states);
  if (states.size !== m.states.length) errors.push(`${m.id}: duplicate state`);
  if (!states.has(m.initial)) errors.push(`${m.id}: initial ${m.initial} is not a state`);
  const names = new Set<string>();
  for (const t of m.transitions) {
    if (names.has(t.name)) errors.push(`${m.id}: duplicate transition ${t.name}`);
    names.add(t.name);
    for (const s of [...t.from, ...(t.noopFrom ?? [])])
      if (!states.has(s)) errors.push(`${m.id}.${t.name}: unknown source state ${s}`);
    for (const s of t.noopFrom ?? [])
      if (t.from.includes(s)) errors.push(`${m.id}.${t.name}: ${s} is both allowed and noop`);
    if (typeof t.to !== 'string') {
      for (const s of t.from)
        if (t.to[s] === undefined) errors.push(`${m.id}.${t.name}: no target from ${s}`);
    }
    for (const s of t.from) {
      const to = typeof t.to === 'string' ? t.to : t.to[s];
      if (to !== undefined && !states.has(to))
        errors.push(`${m.id}.${t.name}: unknown target state ${to}`);
    }
  }
  const paths = shortestPaths(m);
  for (const s of m.states) if (!paths.has(s)) errors.push(`${m.id}: state ${s} is unreachable`);
  const seqNames = new Set<string>();
  for (const q of m.sequences ?? []) {
    if (seqNames.has(q.name)) errors.push(`${m.id}: duplicate sequence ${q.name}`);
    seqNames.add(q.name);
    for (const t of q.path)
      if (!names.has(t)) errors.push(`${m.id}: sequence ${q.name} uses unknown transition ${t}`);
  }
  return errors;
}

/** Shortest allowed path (transition names) from the initial state to every reachable state. */
export function shortestPaths(m: AnyMachine): Map<string, string[]> {
  const paths = new Map<string, string[]>([[m.initial, []]]);
  const queue = [m.initial];
  while (queue.length > 0) {
    const s = queue.shift()!;
    for (const t of m.transitions) {
      if (!t.from.includes(s)) continue;
      const to = targetOf(t, s);
      if (paths.has(to)) continue;
      paths.set(to, [...paths.get(s)!, t.name]);
      queue.push(to);
    }
  }
  return paths;
}

export interface Pair {
  state: string;
  transition: string;
  expectation: Expectation;
  /** Expected state after firing. */
  expected: string;
}

/** Every (reachable state, transition) pair with its expected outcome. */
export function allPairs(m: AnyMachine): Pair[] {
  const out: Pair[] = [];
  for (const state of m.states) {
    for (const t of m.transitions) {
      const expectation = expectationFor(t, state);
      out.push({
        state,
        transition: t.name,
        expectation,
        expected: expectation === 'allow' ? targetOf(t, state) : state,
      });
    }
  }
  return out;
}

export const caseIdFor = (machine: string, state: string, transition: string) =>
  `wf:${machine}:${state}:${transition}`;
export const roleCaseIdFor = (machine: string, transition: string) =>
  `wf:${machine}:role:${transition}`;
export const runCaseIdFor = (machine: string) => `wf-run:${machine}`;
export const seqCaseIdFor = (machine: string, name: string) => `wf-seq:${machine}:${name}`;

export interface Observation {
  status: number;
  before: string;
  after: string;
  /** Observed effect before/after (undefined when the transition has no observer). */
  effectBefore?: string;
  effectAfter?: string;
  /** Tables whose digest changed (only checked for refusals). */
  changedTables?: string[];
  body?: string;
}

export interface Verdict {
  ok: boolean;
  detail: string;
}

const is2xx = (s: number) => s >= 200 && s < 300;

/** Judge one fired transition against the model's expectation. */
export function judge(
  expectation: Expectation,
  expected: string,
  o: Observation,
  opts: { batch?: boolean; refusal?: readonly number[] } = {},
): Verdict {
  const refusals = opts.refusal ?? REFUSAL_STATUSES;
  const problems: string[] = [];
  const effectChanged =
    o.effectBefore !== undefined && o.effectAfter !== undefined && o.effectBefore !== o.effectAfter;
  if (expectation === 'allow') {
    if (!is2xx(o.status)) problems.push(`expected 2xx, got ${o.status}`);
    if (o.after !== expected) problems.push(`expected state ${expected}, read ${o.after}`);
    if (o.effectBefore !== undefined && !effectChanged && is2xx(o.status))
      problems.push(`no observable effect (${o.effectBefore})`);
  } else {
    if (expectation === 'refuse') {
      const refused = opts.batch ? is2xx(o.status) : refusals.includes(o.status);
      if (!refused)
        problems.push(
          `expected ${opts.batch ? '2xx skip' : `refusal ${refusals.join('/')}`}, got ${o.status}`,
        );
    } else if (!is2xx(o.status) && !refusals.includes(o.status)) {
      problems.push(`expected 2xx replay or refusal, got ${o.status}`);
    }
    if (o.after !== o.before) problems.push(`state changed ${o.before} -> ${o.after}`);
    if (effectChanged)
      problems.push(`effect changed ${String(o.effectBefore)} -> ${String(o.effectAfter)}`);
    if (o.changedTables && o.changedTables.length > 0)
      problems.push(`tables changed: ${o.changedTables.join(', ')}`);
  }
  const head = `${o.before} --(${o.status})--> ${o.after}`;
  const tail = o.body && problems.length > 0 ? ` | ${o.body.slice(0, 200)}` : '';
  return problems.length === 0
    ? { ok: true, detail: head }
    : { ok: false, detail: `${head}: ${problems.join('; ')}${tail}` };
}

/** Judge a wrong-role attempt: 403 and nothing changed. */
export function judgeRole(o: Observation): Verdict {
  const problems: string[] = [];
  if (!ROLE_DENIAL_STATUSES.includes(o.status)) problems.push(`expected 403, got ${o.status}`);
  if (o.after !== o.before) problems.push(`state changed ${o.before} -> ${o.after}`);
  if (o.effectBefore !== undefined && o.effectBefore !== o.effectAfter)
    problems.push(`effect changed ${String(o.effectBefore)} -> ${String(o.effectAfter)}`);
  if (o.changedTables && o.changedTables.length > 0)
    problems.push(`tables changed: ${o.changedTables.join(', ')}`);
  const head = `${o.before} --(${o.status})--> ${o.after}`;
  return problems.length === 0
    ? { ok: true, detail: head }
    : { ok: false, detail: `${head}: ${problems.join('; ')}` };
}

/** State × transition coverage table (markdown) from case outcomes keyed by case id. */
export function coverageTable(m: AnyMachine, outcome: (caseId: string) => string): string {
  const cols = m.transitions.map((t) => t.name);
  const head = `| state \\ transition | ${cols.join(' | ')} |`;
  const sep = `|---|${cols.map(() => '---').join('|')}|`;
  const rows = m.states.map((s) => {
    const cells = m.transitions.map((t) => {
      const e = expectationFor(t, s);
      const mark = e === 'allow' ? `→${targetOf(t, s)}` : e === 'noop' ? 'noop' : '✗';
      return `${mark} ${outcome(caseIdFor(m.id, s, t.name))}`;
    });
    return `| ${s} | ${cells.join(' | ')} |`;
  });
  return [head, sep, ...rows].join('\n');
}
