/**
 * PRC-M013 (owner decision 2026-11-21, topic 5 extended to scholarship) — live Postgres proof
 * that scholarship mutations write their keyed audit row in the SAME transaction as the
 * domain write, as the runtime role (RLS on). A forced audit append failure rolls the
 * programme create, the atomic approval (slot claim + status flip + first instalment) and the
 * disbursement status change back; a succeeding append commits exactly one row each, with
 * real before/after values.
 *
 * Failing-first: on origin/main 5d891bf2 the repository takes no audit factory, so the forced
 * failure is never reached, the writes commit and no scholarship audit row exists.
 *
 * Skipped without DATABASE_URL; the W3-TEST-03 live gate provides it.
 */
import { randomUUID } from 'node:crypto';
import { closeSharedPgPools, withPgTenant } from '@proctira/database';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { isPgScholarshipEnabled } from './create-scholarship-repository.js';
import { getSharedScholarshipPool, PgScholarshipRepository } from './pg-scholarship-repository.js';
import type { ScholarshipAuditActor } from './scholarship-audit.js';
import { ScholarshipService } from './scholarship-service.js';

let failAudit = false;
vi.mock('@proctira/backend-audit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@proctira/backend-audit')>();
  return {
    ...actual,
    appendAuditEntryOnClient: async (
      ...args: Parameters<typeof actual.appendAuditEntryOnClient>
    ) => {
      if (failAudit) throw new Error('forced scholarship audit failure');
      return actual.appendAuditEntryOnClient(...args);
    },
  };
});

const live = isPgScholarshipEnabled();
const ACTOR: ScholarshipAuditActor = {
  userId: 'live-bursar',
  userName: 'Live Bursar',
  ipAddress: '10.0.0.9',
};

afterEach(() => {
  failAudit = false;
});

afterAll(async () => {
  if (live) await closeSharedPgPools();
});

async function query<T>(tenantId: string, sql: string, values: unknown[]): Promise<T[]> {
  return withPgTenant(getSharedScholarshipPool()!, tenantId, async (client) => {
    const res = await client.query(sql, values);
    return res.rows as T[];
  });
}

async function auditRows(tenantId: string, entityId: string) {
  return query<{
    user_id: string;
    operation: string;
    before_values: Record<string, unknown> | null;
    after_values: Record<string, unknown> | null;
    metadata: Record<string, unknown>;
  }>(
    tenantId,
    `SELECT user_id, operation, before_values, after_values, metadata
       FROM audit_log_entries WHERE tenant_id = $1 AND entity_id = $2 ORDER BY chain_seq`,
    [tenantId, entityId],
  );
}

async function seedOpenProgram(repo: PgScholarshipRepository, tenantId: string) {
  await ensurePgTestTenant(getSharedScholarshipPool()!, tenantId);
  const programId = randomUUID();
  await repo.createProgram({
    id: programId,
    tenantId,
    name: 'M013 Merit',
    description: null,
    applicationStartDate: '2026-01-01',
    applicationEndDate: '2026-12-31',
    totalSlots: 3,
    usedSlots: 0,
    amountPerRecipient: 1000,
    amountPerRecipientCents: 100_000,
    currency: 'INR',
    disbursementFrequency: 'one_time',
    eligibility: {},
    status: 'open',
    academicPeriodId: null,
    fundingSourceId: null,
  });
  const applicationId = randomUUID();
  await repo.createApplication({
    id: applicationId,
    tenantId,
    programId,
    applicantId: randomUUID(),
    institutionId: randomUUID(),
    status: 'submitted',
    academicRecords: [],
    financialInfo: {},
    documents: [],
    personalStatement: 'private statement',
    areaId: null,
    gender: null,
    workflowInstanceId: null,
    submittedAt: new Date(),
    reviewedAt: null,
    reviewerId: null,
    reviewNotes: null,
  });
  return { programId, applicationId };
}

describe.skipIf(!live)('scholarship same-transaction audit (PRC-M013, live)', () => {
  it('rolls a programme create back when the audit append fails, and audits it on success', async () => {
    const repo = new PgScholarshipRepository(getSharedScholarshipPool()!);
    const service = new ScholarshipService(repo);
    const tenantId = randomUUID();
    await ensurePgTestTenant(getSharedScholarshipPool()!, tenantId);
    const input = {
      name: 'M013 Create',
      applicationStartDate: '2026-01-01',
      applicationEndDate: '2026-06-30',
      totalSlots: 5,
      amountPerRecipient: 2500,
      eligibility: {},
    };

    failAudit = true;
    await expect(service.createProgram(tenantId, input, ACTOR)).rejects.toThrow(
      /forced scholarship audit failure/,
    );
    expect(
      await query(tenantId, `SELECT id FROM scholarship_programs WHERE tenant_id = $1`, [tenantId]),
    ).toHaveLength(0);

    failAudit = false;
    const program = await service.createProgram(tenantId, input, ACTOR);
    const rows = await auditRows(tenantId, program.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      user_id: ACTOR.userId,
      operation: 'CREATE',
      before_values: null,
      after_values: { name: 'M013 Create', totalSlots: 5, amountPerRecipientCents: 250_000 },
      metadata: { regulated: 'scholarship.program.create', atomic: true },
    });
  });

  it('rolls the atomic approval back (slot, status, instalment) when the audit append fails', async () => {
    const repo = new PgScholarshipRepository(getSharedScholarshipPool()!);
    const service = new ScholarshipService(repo);
    const tenantId = randomUUID();
    const { programId, applicationId } = await seedOpenProgram(repo, tenantId);

    failAudit = true;
    await expect(
      service.approveApplication(
        tenantId,
        applicationId,
        { scheduleFirstDisbursement: true },
        ACTOR,
      ),
    ).rejects.toThrow(/forced scholarship audit failure/);
    expect((await repo.findProgramById(programId, tenantId))!.usedSlots).toBe(0);
    expect((await repo.findApplicationById(applicationId, tenantId))!.status).toBe('submitted');
    expect(await repo.listDisbursementsByApplication(applicationId, tenantId)).toHaveLength(0);

    failAudit = false;
    const approved = await service.approveApplication(
      tenantId,
      applicationId,
      { scheduleFirstDisbursement: true },
      ACTOR,
    );
    expect(approved.status).toBe('approved');
    const rows = await auditRows(tenantId, applicationId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      operation: 'UPDATE',
      before_values: { status: 'submitted' },
      after_values: { status: 'approved' },
      metadata: { regulated: 'scholarship.application.approve' },
    });
    expect(JSON.stringify(rows[0])).not.toContain('private statement');
  });

  it('rolls a disbursement status change back when the audit append fails', async () => {
    const repo = new PgScholarshipRepository(getSharedScholarshipPool()!);
    const service = new ScholarshipService(repo);
    const tenantId = randomUUID();
    const { applicationId } = await seedOpenProgram(repo, tenantId);
    await service.approveApplication(tenantId, applicationId, { scheduleFirstDisbursement: true });
    const [disbursement] = await repo.listDisbursementsByApplication(applicationId, tenantId);

    failAudit = true;
    await expect(
      service.updateDisbursement(
        tenantId,
        disbursement!.id,
        { paymentStatus: 'processing' },
        ACTOR,
      ),
    ).rejects.toThrow(/forced scholarship audit failure/);
    expect((await repo.findDisbursementById(disbursement!.id, tenantId))!.paymentStatus).toBe(
      'scheduled',
    );

    failAudit = false;
    await service.updateDisbursement(
      tenantId,
      disbursement!.id,
      { paymentStatus: 'processing' },
      ACTOR,
    );
    const rows = await auditRows(tenantId, disbursement!.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      before_values: { paymentStatus: 'scheduled' },
      after_values: { paymentStatus: 'processing' },
      metadata: { regulated: 'scholarship.disbursement.update' },
    });
  });
});
