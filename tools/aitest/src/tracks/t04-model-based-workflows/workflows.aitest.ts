/**
 * t04 model-based workflow suite (live, nightly).
 *
 * For each machine in machines/ (admissions → offer → enrolment → promotion →
 * TC/transfer; leave and approvals; exams → marks → publish → certificates;
 * library; hostel):
 *   wf:<machine>:<state>:<transition>  exhaustive: every pair once on a fresh entity
 *   wf:<machine>:role:<transition>     the denied role is refused (403), nothing changes
 *   wf-run:<machine>                   fast-check model run (AITEST_NUM_RUNS, default 50)
 * Writes results.json/md, transitions.csv, table-vs-api.md and
 * model-runs/<machine>.json to AITEST_OUT_DIR.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadPendingFixes, loadStackContext, ResultsRecorder } from '../../foundation/index.js';

import { createWfEnv, type WfEnv } from './env.js';
import { runExhaustive, type PairLog } from './exhaustive.js';
import { ALL_MACHINES, selectedMachines } from './machines/index.js';
import { runModel } from './model-run.js';
import { allPairs, runCaseIdFor, seqCaseIdFor, validateMachine } from './model.js';
import { runSequence } from './runner.js';
import { writeReports } from './table-vs-api.js';

const ctx = loadStackContext();
const pending = loadPendingFixes(__dirname);
const recorder = new ResultsRecorder(ctx.outDir, 't04-model-based-workflows', {
  trackDir: __dirname,
});
const machines = selectedMachines();
const log: PairLog[] = [];
const failedSequences = new Set<string>();
let env: WfEnv;

beforeAll(async () => {
  env = await createWfEnv(ctx);
});

afterAll(async () => {
  await env?.close();
  // Totals come from every machine, not only the ones that ran, so a run that
  // drops a machine (or filters with AITEST_T04_MACHINES) shows below 100%.
  const pairs = ALL_MACHINES.reduce((n, m) => n + allPairs(m).length, 0);
  const fired = log.filter((l) => l.expectation !== 'deny-role' && l.status !== '').length;
  const roles = ALL_MACHINES.reduce(
    (n, m) => n + m.transitions.filter((t) => t.deniedRole).length,
    0,
  );
  const transitions = ALL_MACHINES.reduce((n, m) => n + m.transitions.length, 0);
  const untested = ALL_MACHINES.reduce((n, m) => n + (m.untested?.length ?? 0), 0);
  recorder.coverage('state × transition pairs fired through the API', fired, pairs);
  recorder.coverage(
    'denied-role checks fired',
    log.filter((l) => l.expectation === 'deny-role' && l.status !== '').length,
    roles,
  );
  recorder.coverage(
    'workflow transitions with an API (of modelled + untested)',
    transitions,
    transitions + untested,
  );
  recorder.write();
  const outcomes = new Map(recorder.summary().cases.map((c) => [c.caseId, c.outcome]));
  writeReports(ctx.outDir, machines, log, (id) => outcomes.get(id) ?? 'not-run');
});

describe('t04 model-based workflows', () => {
  for (const m of machines) {
    describe(m.id, () => {
      it('model is consistent', () => {
        expect(validateMachine(m)).toEqual([]);
      });

      it('exhaustive state × transition walk', async () => {
        await runExhaustive(env, m, recorder, log);
      });

      it('regression sequences', async () => {
        for (const q of m.sequences ?? []) {
          let ok = false;
          let detail: string;
          try {
            const r = await runSequence(env, m, q.path);
            ok = r.ok;
            detail = `${q.why} | ${r.detail}`;
          } catch (err) {
            detail = `setup: ${err instanceof Error ? err.message : String(err)}`;
          }
          recorder.record(seqCaseIdFor(m.id, q.name), ok, { detail });
          if (!ok) failedSequences.add(seqCaseIdFor(m.id, q.name));
        }
      });

      it('fast-check model run', async () => {
        const skip = new Set<string>([
          ...pending.keys(),
          ...log.filter((l) => l.machine === m.id && !l.ok).map((l) => l.caseId),
          ...failedSequences,
        ]);
        let ok = false;
        let detail: string;
        try {
          const r = await runModel(env, m, skip, ctx.outDir);
          ok = r.ok;
          detail = r.ok
            ? r.detail
            : `${r.detail} | shrunk path: ${(r.counterexample ?? []).join(' ; ')}`;
        } catch (err) {
          detail = `error: ${err instanceof Error ? err.message : String(err)}`;
        }
        recorder.record(runCaseIdFor(m.id), ok, { detail });
      });
    });
  }

  it('every expected machine recorded its model run', () => {
    // Unfiltered runs must cover every machine; a filtered run, the ones asked for.
    const expected = process.env['AITEST_T04_MACHINES']?.trim() ? machines : ALL_MACHINES;
    const recorded = new Set(recorder.summary().cases.map((c) => c.caseId));
    expect(expected.map((m) => runCaseIdFor(m.id)).filter((id) => !recorded.has(id))).toEqual([]);
  });

  it('no case failed (pending-fix cases excepted)', () => {
    expect(recorder.failures().map((f) => `${f.caseId}: ${f.detail ?? ''}`)).toEqual([]);
  });
});
