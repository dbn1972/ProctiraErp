/**
 * Exhaustive phase: every (state, transition) pair once. A fresh entity is
 * driven to the state along the shortest allowed path, then the transition is
 * fired and judged. Each transition with a denied role is also fired once by
 * that role from an allowed state (must be 403, nothing changed).
 */
import type { ResultsRecorder } from '../../foundation/index.js';

import type { WfEnv } from './env.js';
import { allPairs, caseIdFor, roleCaseIdFor, shortestPaths, type AnyMachine } from './model.js';
import { driveTo, roleStep, step } from './runner.js';

export interface PairLog {
  machine: string;
  caseId: string;
  state: string;
  transition: string;
  expectation: string;
  expected: string;
  status: number | '';
  after: string;
  ok: boolean;
  detail: string;
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export async function runExhaustive(
  env: WfEnv,
  m: AnyMachine,
  recorder: ResultsRecorder,
  log: PairLog[],
): Promise<void> {
  const reachable = shortestPaths(m);
  for (const p of allPairs(m)) {
    const caseId = caseIdFor(m.id, p.state, p.transition);
    const entry: PairLog = {
      machine: m.id,
      caseId,
      state: p.state,
      transition: p.transition,
      expectation: p.expectation,
      expected: p.expected,
      status: '',
      after: '',
      ok: false,
      detail: '',
    };
    if (!reachable.has(p.state)) {
      entry.detail = 'state unreachable through the API';
      recorder.record(caseId, 'skip', { reason: entry.detail });
      log.push(entry);
      continue;
    }
    try {
      const { entity } = await driveTo(env, m, p.state);
      const r = await step(env, m, entity, p.state, p.transition);
      entry.status = r.observation.status;
      entry.after = r.observation.after;
      entry.ok = r.ok;
      entry.detail = `[${p.expectation}] ${r.detail}`;
    } catch (err) {
      entry.detail = `setup: ${errText(err)}`;
    }
    recorder.record(caseId, entry.ok, { detail: entry.detail });
    log.push(entry);
  }
  for (const t of m.transitions) {
    if (!t.deniedRole) continue;
    const caseId = roleCaseIdFor(m.id, t.name);
    const state = t.from.find((s) => reachable.has(s));
    const entry: PairLog = {
      machine: m.id,
      caseId,
      state: state ?? '',
      transition: `${t.name} as ${t.deniedRole}`,
      expectation: 'deny-role',
      expected: state ?? '',
      status: '',
      after: '',
      ok: false,
      detail: '',
    };
    try {
      if (!state) throw new Error('no reachable source state');
      const { entity } = await driveTo(env, m, state);
      const r = await roleStep(env, m, entity, t.name);
      entry.status = r.observation.status;
      entry.after = r.observation.after;
      entry.ok = r.ok;
      entry.detail = `[deny ${t.deniedRole}] ${r.detail}`;
    } catch (err) {
      entry.detail = `setup: ${errText(err)}`;
    }
    recorder.record(caseId, entry.ok, { detail: entry.detail });
    log.push(entry);
  }
}
