/**
 * t08 resilience and recovery drills (live, THROWAWAY stack only).
 *
 * Stack (suite.json): full profile, two gateway processes, etl-worker and
 * exam-document-worker, Keycloak, and the toxiproxy overlay in front of every
 * datastore. Each drill runs steady marked writes over both gateways, injects
 * one fault through the foundation composeExec / stopService (this project
 * only), heals it and checks graceful errors, liveness/readiness, recovery
 * time, no acknowledged write lost, idempotent replay, outbox delivery,
 * Keycloak sign-in and worker readiness. The backup/restore drill runs last
 * (it destroys the database) and measures RTO/RPO against
 * docs/BACKUP_RESTORE.md §2.
 *
 * AITEST_T08_DRILLS: comma list of drill ids or substrings (default all,
 * `none` = no chaos drill). AITEST_T08_RESTORE=0 skips the restore drill.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, describe, it } from 'vitest';

import { loadStackContext, ResultsRecorder, TENANTS } from '../../foundation/index.js';

import { RESTORE_CASES, runBackupRestoreDrill, writeRestoreReport } from './backup-restore.js';
import { DRILLS, drillCaseIds, selectDrills } from './drills.js';
import { clearToxics } from './faults.js';
import { defaultWriteKinds, KeycloakTokens } from './load.js';
import { OutboxProbe } from './outbox.js';
import { runDrill, type DrillEnv, type DrillReport } from './run-drill.js';

const ctx = loadStackContext();
const recorder = new ResultsRecorder(ctx.outDir, 't08-resilience-recovery', {
  trackDir: __dirname,
});
const runId = Date.now().toString(36);
const reports: DrillReport[] = [];
const log = (l: string) => process.stderr.write(`[t08 ${new Date().toISOString()}] ${l}\n`);
const S = TENANTS.S.id;
const students = ctx.fixtures.ids['students']?.S ?? [];
const kinds = defaultWriteKinds(students);
const tokens = new KeycloakTokens(ctx.state);
const env: DrillEnv = {
  s: ctx.state,
  tenantId: S,
  tokens,
  kinds,
  outbox: new OutboxProbe(ctx.state, S),
  recorder,
  runId,
  recoveryBudgetMs: 120_000,
  log,
};
const selected = selectDrills(process.env['AITEST_T08_DRILLS']);

afterAll(() => {
  recorder.coverage('drills run (target x fault)', selected.length, DRILLS.length);
  recorder.coverage(
    'fault targets covered (postgres, redis, rabbitmq, kafka, keycloak, gateway instance, network)',
    new Set(selected.map((d) => (d.kind === 'network' ? 'network' : d.target))).size,
    7,
  );
  writeFileSync(
    join(ctx.outDir, 'drills.json'),
    `${JSON.stringify({ runId, reports }, null, 2)}\n`,
  );
  recorder.write();
});

describe('t08 resilience drills', () => {
  it('stack shape: two gateways, Keycloak, workers, toxiproxy in front of the datastores', async () => {
    const shape =
      ctx.state.urls.gateways.length === 2 &&
      ctx.state.keycloak === true &&
      !!ctx.state.services['etl-worker'] &&
      !!ctx.state.services['exam-document-worker'] &&
      (ctx.state.options.extraComposeFiles ?? []).some((f) => f.includes('toxiproxy'));
    let tokensOk = true;
    try {
      await tokens.refreshAll([...new Set(kinds.map((k) => k.user))]);
    } catch {
      tokensOk = false;
    }
    await clearToxics(ctx.state);
    recorder.record('setup:stack-shape', shape && tokensOk && students.length > 0, {
      detail: `gateways ${ctx.state.urls.gateways.length}, keycloak ${String(ctx.state.keycloak)}, workers ${Object.keys(
        ctx.state.services,
      )
        .filter((s) => s.includes('worker'))
        .join(
          '+',
        )}, toxiproxy overlay ${String(shape)}, Keycloak tokens ${String(tokensOk)}, S students ${students.length}`,
    });
  });

  for (const drill of selected) {
    it(drill.id, async () => {
      log(`drill ${drill.id}: ${drill.title}`);
      try {
        reports.push(await runDrill(env, drill));
      } catch (err) {
        log(`drill ${drill.id} crashed: ${String(err)}`);
        for (const id of drillCaseIds(drill)) {
          try {
            recorder.record(id, false, {
              detail: `drill harness error: ${String(err).slice(0, 300)}`,
            });
          } catch {
            // already recorded before the crash
          }
        }
        reports.push({
          id: drill.id,
          title: drill.title,
          faultMs: drill.durationMs,
          recoveryMs: null,
          writes: '',
          duringFault: '',
          lostAcked: 0,
          duplicates: 0,
          committedUnacked: 0,
          replayed: 0,
          replayStatuses: '',
          notes: [],
          error: String(err),
        });
        await clearToxics(ctx.state).catch(() => undefined);
      }
    });
  }

  it('backup and restore: RTO / RPO against docs/BACKUP_RESTORE.md', async () => {
    if (process.env['AITEST_T08_RESTORE'] === '0') {
      for (const id of RESTORE_CASES)
        recorder.record(id, 'skip', { reason: 'AITEST_T08_RESTORE=0 (development run)' });
      return;
    }
    try {
      const r = await runBackupRestoreDrill({
        s: ctx.state,
        tenantId: S,
        tokens,
        kinds,
        recorder,
        runId: `${runId}r`,
        outDir: ctx.outDir,
        log,
      });
      writeRestoreReport(ctx.outDir, r);
    } catch (err) {
      log(`restore drill crashed: ${String(err)}`);
      for (const id of RESTORE_CASES) {
        try {
          recorder.record(id, false, {
            detail: `restore harness error: ${String(err).slice(0, 300)}`,
          });
        } catch {
          // already recorded
        }
      }
    }
  });
});
