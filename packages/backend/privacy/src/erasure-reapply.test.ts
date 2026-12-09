/**
 * AIT-T10-003: completed erasures of the source database are re-applied to a restored
 * database through the worker code path, and a run that does not complete is reported.
 */
import { describe, expect, it } from 'vitest';
import {
  ERASURE_REAPPLY_ACTOR,
  reapplyCompletedErasures,
  type AnonymizationJobRunner,
} from './erasure-reapply.js';
import type { AnonymizationJobEntity } from './privacy-repository.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
type Handler = (sql: string, values?: unknown[]) => { rows: unknown[] };

function fakePool(handler: Handler) {
  const queries: Array<{ sql: string; values?: unknown[] }> = [];
  const client = {
    async query(sql: string, values?: unknown[]) {
      queries.push({ sql, values });
      if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql.trim()) || sql.includes('set_config')) {
        return { rows: [] };
      }
      return handler(sql, values);
    },
    release() {},
  };
  return { pool: { connect: async () => client, query: client.query }, queries };
}

const completedRow = (id: string) => ({
  id,
  subject_type: 'student',
  row: {
    id,
    tenant_id: TENANT,
    subject_type: 'student',
    subject_id: `stu-${id}`,
    status: 'completed',
    request_type: 'erasure',
    requested_by: 'dpo-a',
    approved_by: 'dpo-b',
    completed_at: '2026-12-01T10:00:00.000Z',
  },
});

function source(ids: string[]) {
  return fakePool((sql) => {
    if (sql.includes('FROM tenants')) return { rows: [{ id: TENANT }] };
    if (sql.includes("status = 'completed'")) return { rows: ids.map(completedRow) };
    return { rows: [] };
  });
}

/** Restored database: `statuses` maps request id -> status held in the dump. */
function target(statuses: Record<string, string>) {
  return fakePool((sql, values) => {
    if (sql.startsWith('SELECT status FROM privacy_erasure_requests')) {
      const st = statuses[String(values?.[0])];
      return { rows: st ? [{ status: st }] : [] };
    }
    return { rows: [] };
  });
}

function runner(status: AnonymizationJobEntity['status'], residualNote: string | null = null) {
  const calls: Array<[string, string]> = [];
  const r: AnonymizationJobRunner = {
    async processAnonymizationJob(jobId, tenantId) {
      calls.push([jobId, tenantId]);
      return { id: jobId, tenantId, status, residualNote } as AnonymizationJobEntity;
    },
  };
  return { r, calls };
}

describe('reapplyCompletedErasures (AIT-T10-003)', () => {
  it('re-queues an erasure missing from the dump and runs its job', async () => {
    const src = source(['req-new']);
    const dst = target({});
    const { r, calls } = runner('completed');
    const out = await reapplyCompletedErasures({
      source: src.pool,
      target: dst.pool,
      runner: r,
      newId: () => 'job-1',
    });
    expect(out).toEqual([
      {
        tenantId: TENANT,
        requestId: 'req-new',
        subjectType: 'student',
        action: 'reapplied',
        jobId: 'job-1',
        jobStatus: 'completed',
      },
    ]);
    expect(calls).toEqual([['job-1', TENANT]]);
    const insert = dst.queries.find((q) => q.sql.includes('jsonb_populate_record'));
    const copied = JSON.parse(String(insert?.values?.[0])) as Record<string, unknown>;
    expect(copied).toMatchObject({ id: 'req-new', status: 'in_progress', completed_at: null });
    expect(copied['approved_by']).toBe('dpo-b');
    const job = dst.queries.find((q) => q.sql.includes('INSERT INTO privacy_anonymization_jobs'));
    expect(job?.sql).toContain("'queued'");
    expect(job?.values).toEqual(
      expect.arrayContaining(['job-1', 'req-new', ERASURE_REAPPLY_ACTOR]),
    );
  });

  it('moves a request the dump holds before completion back to in_progress', async () => {
    const src = source(['req-mid']);
    const dst = target({ 'req-mid': 'approved' });
    const { r } = runner('completed');
    const out = await reapplyCompletedErasures({ source: src.pool, target: dst.pool, runner: r });
    expect(out[0]?.action).toBe('reapplied');
    expect(dst.queries.some((q) => q.sql.includes('jsonb_populate_record'))).toBe(false);
    const upd = dst.queries.find((q) => q.sql.includes('UPDATE privacy_erasure_requests'));
    expect(upd?.sql).toContain("SET status = 'in_progress'");
  });

  it('leaves a request the dump already shows as completed alone', async () => {
    const src = source(['req-old']);
    const dst = target({ 'req-old': 'completed' });
    const { r, calls } = runner('completed');
    const out = await reapplyCompletedErasures({ source: src.pool, target: dst.pool, runner: r });
    expect(out).toEqual([
      {
        tenantId: TENANT,
        requestId: 'req-old',
        subjectType: 'student',
        action: 'already-completed',
      },
    ]);
    expect(calls).toEqual([]);
    expect(dst.queries.some((q) => /INSERT|UPDATE/.test(q.sql))).toBe(false);
  });

  it('reports a job that leaves a residual or throws as failed', async () => {
    const src = source(['req-a', 'req-b']);
    const dst = target({});
    let n = 0;
    const r: AnonymizationJobRunner = {
      async processAnonymizationJob(jobId, tenantId) {
        n += 1;
        if (n === 2) throw new Error('Anonymization blocked: subject under legal hold');
        return {
          id: jobId,
          tenantId,
          status: 'failed',
          residualNote: 'coverage: subject-linked rows not anonymised in x.student_id',
        } as AnonymizationJobEntity;
      },
    };
    const out = await reapplyCompletedErasures({ source: src.pool, target: dst.pool, runner: r });
    expect(out.map((o) => o.action)).toEqual(['failed', 'failed']);
    expect(out[0]?.detail).toContain('coverage');
    expect(out[1]?.detail).toContain('legal hold');
  });
});
