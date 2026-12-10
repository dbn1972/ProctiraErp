/**
 * PRC-L144 — live proof of the report_runs durability state (db/sql/371) under the
 * runtime role.
 *
 * Before 371 there is no idempotency_key column (RED: the insert fails) and no
 * completeRun / reapStaleRuns. After: of five concurrent inserts with one key
 * exactly one wins and a failed run frees the key; completeRun writes the artifact
 * row and the completed run together and refuses a run that is no longer running;
 * the reaper fails stale 'running' runs of several tenants and leaves fresh and
 * completed runs alone (GREEN).
 */
import { randomUUID } from 'node:crypto';
import { getSharedPgPool, withPgTenant, type PgQueryable } from '@proctira/database';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import { beforeAll, describe, expect, it } from 'vitest';
import { PgReportStore } from './pg-report-store.js';
import { ReportRunIdempotencyConflictError, type ReportRunRecord } from './report-store.js';

const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'report-run-durability.live.test' });
const sharedPool = DATABASE_URL ? getSharedPgPool(DATABASE_URL) : null;

describe.skipIf(!sharedPool)('report run durability (live, PRC-L144)', () => {
  const pool = sharedPool as PgQueryable & { query: PgQueryable['query'] };
  let store: PgReportStore;
  const tenantA = randomUUID();
  const tenantB = randomUUID();

  function run(tenantId: string, overrides: Partial<ReportRunRecord> = {}): ReportRunRecord {
    return {
      id: randomUUID(),
      tenantId,
      scheduleId: null,
      artifactId: null,
      reportKey: 'students_roster',
      format: 'csv',
      source: 'manual',
      status: 'running',
      sha256: null,
      objectKey: null,
      sizeBytes: null,
      error: null,
      createdAt: new Date(),
      completedAt: null,
      requestedBy: 'actor-1',
      idempotencyKey: null,
      requestHash: 'h',
      ...overrides,
    };
  }

  async function status(tenantId: string, id: string) {
    const { rows } = await withPgTenant(pool as never, tenantId, (client) =>
      client.query(`SELECT status, error, artifact_id FROM report_runs WHERE id = $1`, [id]),
    );
    return rows[0] as { status: string; error: string | null; artifact_id: string | null };
  }

  beforeAll(async () => {
    const role = await pool.query('SELECT current_user AS u');
    expect((role.rows[0] as { u?: string } | undefined)?.u).toBe('proctira_app');
    store = new PgReportStore(pool);
    await ensurePgTestTenant(pool as never, tenantA);
    await ensurePgTestTenant(pool as never, tenantB);
  });

  it('five concurrent runs with one Idempotency-Key: exactly one is stored', async () => {
    const key = `key-${randomUUID()}`;
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => store.insertRun(run(tenantA, { idempotencyKey: key }))),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results.filter((x) => x.status === 'rejected')) {
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(ReportRunIdempotencyConflictError);
    }
    const live = await store.findRunByIdempotencyKey(tenantA, 'actor-1', key);
    expect(live).not.toBeNull();
    // A failed run leaves the unique index, so the same key can be retried.
    await store.updateRun(tenantA, live!.id, { status: 'failed', error: 'x' });
    expect(await store.findRunByIdempotencyKey(tenantA, 'actor-1', key)).toBeNull();
    await expect(store.insertRun(run(tenantA, { idempotencyKey: key }))).resolves.toBeTruthy();
    // Keys are scoped to the actor.
    await expect(
      store.insertRun(run(tenantA, { idempotencyKey: key, requestedBy: 'actor-2' })),
    ).resolves.toBeTruthy();
  });

  it('completeRun commits the artifact and the run together; a non-running run is refused', async () => {
    const r = await store.insertRun(run(tenantA));
    const artifactId = randomUUID();
    const artifact = {
      id: artifactId,
      tenantId: tenantA,
      reportKey: 'students_roster' as const,
      format: 'csv' as const,
      objectKey: `${tenantA}/reports/${artifactId}.csv`,
      sha256: 'a'.repeat(64),
      sizeBytes: 10,
      requestedBy: 'actor-1',
      createdAt: new Date(),
    };
    const done = await store.completeRun(tenantA, r.id, artifact, {
      artifactId,
      sha256: artifact.sha256,
      objectKey: artifact.objectKey,
      sizeBytes: 10,
      completedAt: new Date(),
    });
    expect(done).toMatchObject({ status: 'completed', artifactId });
    expect(await store.getArtifact(tenantA, artifactId)).not.toBeNull();

    const reaped = await store.insertRun(run(tenantA));
    await store.updateRun(tenantA, reaped.id, { status: 'failed', error: 'reaped' });
    const lateArtifact = { ...artifact, id: randomUUID() };
    expect(
      await store.completeRun(tenantA, reaped.id, lateArtifact, {
        artifactId: lateArtifact.id,
        sha256: artifact.sha256,
        objectKey: artifact.objectKey,
        sizeBytes: 10,
        completedAt: new Date(),
      }),
    ).toBeNull();
    expect(await store.getArtifact(tenantA, lateArtifact.id)).toBeNull();
    expect(await status(tenantA, reaped.id)).toMatchObject({ status: 'failed', artifact_id: null });
  });

  it('the reaper fails stale running runs of every tenant and nothing else', async () => {
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    const staleA = await store.insertRun(run(tenantA, { createdAt: old }));
    const staleB = await store.insertRun(run(tenantB, { createdAt: old }));
    const fresh = await store.insertRun(run(tenantA));
    const completedOld = await store.insertRun(
      run(tenantB, { createdAt: old, status: 'completed', completedAt: old }),
    );
    const cutoff = new Date(Date.now() - 30 * 60_000);
    const count = await store.reapStaleRuns(cutoff, 'stale', new Date());
    expect(count).toBeGreaterThanOrEqual(2);
    expect(await status(tenantA, staleA.id)).toMatchObject({ status: 'failed', error: 'stale' });
    expect(await status(tenantB, staleB.id)).toMatchObject({ status: 'failed', error: 'stale' });
    expect(await status(tenantA, fresh.id)).toMatchObject({ status: 'running' });
    expect(await status(tenantB, completedOld.id)).toMatchObject({ status: 'completed' });
  });
});
