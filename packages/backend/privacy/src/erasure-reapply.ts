/**
 * AIT-T10-003: re-apply completed erasures after a database restore.
 *
 * A backup taken before an erasure brings the erased subject back when it is restored
 * (DPDP s.12(3)). The erasure history newer than the dump lives in the source database
 * (the damaged database kept for forensics, or the database the restore replaces), so the
 * restore reads every `completed` erasure request there and, for each one the restored
 * database does not show as `completed`, writes the request back as `in_progress` with a
 * fresh queued anonymization job and runs that job through the same worker code path as
 * production (`PrivacyService.processAnonymizationJob`: legal-hold check, domain
 * anonymizers, fail-closed coverage audit, completion by compare-and-set).
 *
 * Only ids, statuses and residual notes are reported; no personal data.
 */
import { randomUUID } from 'node:crypto';

import {
  withPgTenant,
  withPlatformScope,
  type PgPoolWithConnect,
  type PgQueryable,
} from '@proctira/database';

import type { AnonymizationJobEntity } from './privacy-repository.js';

type Pool = PgPoolWithConnect | PgQueryable;

/** The part of PrivacyService the re-apply needs (the durable-worker body). */
export interface AnonymizationJobRunner {
  processAnonymizationJob(jobId: string, tenantId: string): Promise<AnonymizationJobEntity>;
}

export type ErasureReapplyAction = 'already-completed' | 'reapplied' | 'failed';

export interface ErasureReapplyOutcome {
  tenantId: string;
  requestId: string;
  subjectType: string;
  action: ErasureReapplyAction;
  jobId?: string;
  jobStatus?: string;
  detail?: string;
}

export interface CompletedErasure {
  tenantId: string;
  requestId: string;
  subjectType: string;
  /** The source row as JSON (column names), copied into the restored database. */
  row: Record<string, unknown>;
}

/** Actor recorded on the re-apply jobs (no user drives them). */
export const ERASURE_REAPPLY_ACTOR = 'system:restore-erasure-reapply';
export const ERASURE_REAPPLY_REASON = 'Re-applying a completed erasure after a database restore';

/** Tenant ids (tenants RLS lets the platform scope list every tenant). */
async function tenantIds(pool: Pool): Promise<string[]> {
  return withPlatformScope(pool, async (client) => {
    const res = await client.query(`SELECT id::text AS id FROM tenants ORDER BY id`);
    return (res.rows as Array<{ id: string }>).map((r) => r.id);
  });
}

/** Every completed erasure request of the source database, per tenant (RLS: tenant GUC). */
export async function listCompletedErasures(source: Pool): Promise<CompletedErasure[]> {
  const out: CompletedErasure[] = [];
  for (const tenantId of await tenantIds(source)) {
    const rows = await withPgTenant(source, tenantId, async (client) => {
      const res = await client.query(
        `SELECT id::text AS id, subject_type, to_jsonb(r) AS row
           FROM privacy_erasure_requests r
          WHERE tenant_id::text = $1 AND status = 'completed'
          ORDER BY completed_at NULLS LAST, id`,
        [tenantId],
      );
      return res.rows as Array<{ id: string; subject_type: string; row: Record<string, unknown> }>;
    });
    for (const r of rows) {
      out.push({ tenantId, requestId: r.id, subjectType: r.subject_type, row: r.row });
    }
  }
  return out;
}

/**
 * Writes the request back as `in_progress` (copied from the source row; a request the dump
 * already holds is updated unless it is `completed`) and adds a queued anonymization job.
 * Returns the job id, or null when the restored request is already `completed`.
 */
async function requeue(target: Pool, erasure: CompletedErasure, jobId: string) {
  return withPgTenant(target, erasure.tenantId, async (client) => {
    const current = await client.query(
      `SELECT status FROM privacy_erasure_requests WHERE id::text = $1 AND tenant_id::text = $2`,
      [erasure.requestId, erasure.tenantId],
    );
    const status = (current.rows[0] as { status?: string } | undefined)?.status;
    if (status === 'completed') return null;
    const row = {
      ...erasure.row,
      status: 'in_progress',
      status_reason: ERASURE_REAPPLY_REASON,
      completed_at: null,
    };
    if (status === undefined) {
      await client.query(
        `INSERT INTO privacy_erasure_requests
           SELECT * FROM jsonb_populate_record(NULL::privacy_erasure_requests, $1::jsonb)`,
        [JSON.stringify(row)],
      );
    } else {
      await client.query(
        `UPDATE privacy_erasure_requests
            SET status = 'in_progress', status_reason = $3, completed_at = NULL, updated_at = now()
          WHERE id::text = $1 AND tenant_id::text = $2`,
        [erasure.requestId, erasure.tenantId, ERASURE_REAPPLY_REASON],
      );
    }
    await client.query(
      `INSERT INTO privacy_anonymization_jobs
         (id, tenant_id, erasure_request_id, subject_type, subject_id, request_type, status,
          actor_id, status_reason)
       SELECT $1::uuid, tenant_id, id, subject_type, subject_id, request_type, 'queued', $3, $4
         FROM privacy_erasure_requests
        WHERE id::text = $2 AND tenant_id::text = $5`,
      [jobId, erasure.requestId, ERASURE_REAPPLY_ACTOR, ERASURE_REAPPLY_REASON, erasure.tenantId],
    );
    return jobId;
  });
}

/**
 * Re-applies every erasure completed in `source` that `target` (the restored database) does
 * not show as completed. A job that does not reach `completed` (residual, legal hold, error)
 * is reported `failed`; the caller must not switch traffic to the restored database then.
 */
export async function reapplyCompletedErasures(options: {
  source: Pool;
  target: Pool;
  runner: AnonymizationJobRunner;
  newId?: () => string;
}): Promise<ErasureReapplyOutcome[]> {
  const newId = options.newId ?? randomUUID;
  const outcomes: ErasureReapplyOutcome[] = [];
  for (const erasure of await listCompletedErasures(options.source)) {
    const base = {
      tenantId: erasure.tenantId,
      requestId: erasure.requestId,
      subjectType: erasure.subjectType,
    };
    const jobId = await requeue(options.target, erasure, newId());
    if (!jobId) {
      outcomes.push({ ...base, action: 'already-completed' });
      continue;
    }
    try {
      const job = await options.runner.processAnonymizationJob(jobId, erasure.tenantId);
      outcomes.push({
        ...base,
        action: job.status === 'completed' ? 'reapplied' : 'failed',
        jobId,
        jobStatus: job.status,
        ...(job.residualNote ? { detail: job.residualNote } : {}),
      });
    } catch (err) {
      outcomes.push({
        ...base,
        action: 'failed',
        jobId,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return outcomes;
}
