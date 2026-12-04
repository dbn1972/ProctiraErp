/**
 * Fires one transition against a live entity and judges it: state read back
 * through the API before and after, the transition's own observation, and,
 * for refusals, the tenant digest of the machine's tables (snapshotTenant).
 */
import { diffSnapshots, snapshotTenant } from '../../foundation/index.js';

import type { WfEnv } from './env.js';
import { S } from './env.js';
import {
  expectationFor,
  judge,
  judgeRole,
  shortestPaths,
  targetOf,
  type AnyMachine,
  type AnyTransition,
  type Expectation,
  type Observation,
  type Verdict,
} from './model.js';

export interface StepResult extends Verdict {
  expectation: Expectation;
  /** State the model holds after the step (the expected one). */
  modelState: string;
  observation: Observation;
}

function transitionOf(m: AnyMachine, name: string): AnyTransition {
  const t = m.transitions.find((x) => x.name === name);
  if (!t) throw new Error(`${m.id}: no transition ${name}`);
  return t;
}

async function observe(env: WfEnv, m: AnyMachine, t: AnyTransition, e: unknown) {
  const [state, effect] = await Promise.all([
    m.read(env, e),
    t.observe ? t.observe(env, e) : Promise.resolve(undefined),
  ]);
  return { state, effect };
}

/** Fire `t` from the entity's current state (as the model believes it) and judge it. */
export async function step(
  env: WfEnv,
  m: AnyMachine,
  e: unknown,
  modelState: string,
  transitionName: string,
): Promise<StepResult> {
  const t = transitionOf(m, transitionName);
  const expectation = expectationFor(t, modelState);
  const expected = expectation === 'allow' ? targetOf(t, modelState) : modelState;
  const before = await observe(env, m, t, e);
  const snapBefore =
    expectation !== 'allow' && m.tables.length > 0
      ? await snapshotTenant(env.ctx.state, S, { tables: [...m.tables] })
      : undefined;
  const r = await t.fire(env, e, env.as(t.role, t.actor));
  const after = await observe(env, m, t, e);
  const changedTables =
    snapBefore && expectation === 'refuse'
      ? diffSnapshots(
          snapBefore,
          await snapshotTenant(env.ctx.state, S, { tables: [...m.tables] }),
        ).map((d) => d.table)
      : undefined;
  const observation: Observation = {
    status: r.status,
    before: before.state,
    after: after.state,
    ...(t.observe ? { effectBefore: before.effect, effectAfter: after.effect } : {}),
    ...(changedTables ? { changedTables } : {}),
    body: r.text,
  };
  const verdict =
    before.state !== modelState
      ? {
          ok: false,
          detail: `entity is in ${before.state}, model expected ${modelState} before ${t.name}`,
        }
      : judge(expectation, expected, observation, { batch: t.batch, refusal: t.refusal });
  return { ...verdict, expectation, modelState: expected, observation };
}

/** Fire `t` as its denied role from an allowed state: must be 403 and change nothing. */
export async function roleStep(
  env: WfEnv,
  m: AnyMachine,
  e: unknown,
  transitionName: string,
): Promise<Verdict & { observation: Observation }> {
  const t = transitionOf(m, transitionName);
  if (!t.deniedRole) throw new Error(`${m.id}.${t.name}: no deniedRole`);
  const before = await observe(env, m, t, e);
  const snapBefore =
    m.tables.length > 0
      ? await snapshotTenant(env.ctx.state, S, { tables: [...m.tables] })
      : undefined;
  const r = await t.fire(env, e, env.as(t.deniedRole, 'denied'));
  const after = await observe(env, m, t, e);
  const changedTables = snapBefore
    ? diffSnapshots(
        snapBefore,
        await snapshotTenant(env.ctx.state, S, { tables: [...m.tables] }),
      ).map((d) => d.table)
    : undefined;
  const observation: Observation = {
    status: r.status,
    before: before.state,
    after: after.state,
    ...(t.observe ? { effectBefore: before.effect, effectAfter: after.effect } : {}),
    ...(changedTables ? { changedTables } : {}),
    body: r.text,
  };
  return { ...judgeRole(observation), observation };
}

/** Fire a fixed path on a fresh entity; stops at the first step that disagrees with the model. */
export async function runSequence(
  env: WfEnv,
  m: AnyMachine,
  path: readonly string[],
): Promise<Verdict> {
  const entity: unknown = await m.create(env);
  let at = m.initial;
  const trace: string[] = [];
  for (const name of path) {
    const r = await step(env, m, entity, at, name);
    trace.push(`${at} -${name}(${r.observation.status})-> ${r.observation.after}`);
    if (!r.ok) return { ok: false, detail: `${trace.join(' ; ')} | ${name}: ${r.detail}` };
    at = r.modelState;
  }
  return { ok: true, detail: trace.join(' ; ') };
}

/**
 * Fresh entity driven to `state` along the shortest allowed path. Each step
 * must succeed; otherwise the error names the step that failed.
 */
export async function driveTo(
  env: WfEnv,
  m: AnyMachine,
  state: string,
): Promise<{ entity: unknown; path: string[] }> {
  const path = shortestPaths(m).get(state);
  if (!path) throw new Error(`${m.id}: ${state} is unreachable`);
  const entity: unknown = await m.create(env);
  let at = m.initial;
  const initial = await m.read(env, entity);
  if (initial !== at) throw new Error(`${m.id}: new entity reads ${initial}, expected ${at}`);
  for (const name of path) {
    const r = await step(env, m, entity, at, name);
    if (!r.ok) throw new Error(`driving to ${state}: ${name} from ${at} failed: ${r.detail}`);
    at = r.modelState;
  }
  return { entity, path };
}
