/**
 * Live Postgres proof for PgParentPortalRepository (G-732): guardian links,
 * fee plans and invoices persist through `withPgTenant`, invoice status
 * updates are tenant-bound, and a second tenant sees nothing under FORCE RLS.
 *
 * W3-C5 / W3-TEST-01 — guardian household/custody graph persists under RLS and
 * ParentPortalService enforces cross-household deny on live Postgres.
 * Skipped without DATABASE_URL.
 */
import { randomUUID } from 'node:crypto';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';

import { ConflictError, NotFoundError } from '@proctira/common';
import { withPgTenant } from '@proctira/database';
import { ensurePgTestStudent, ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { describe, expect, it } from 'vitest';

import {
  getSharedParentPortalPool,
  PgParentPortalRepository,
} from './pg-parent-portal-repository.js';
import { ParentPortalService, type ParentPortalAuditActor } from './parent-portal-service.js';

const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'pg-parent-portal-repository.live.test' });

const pool = getSharedParentPortalPool();
const live = Boolean(DATABASE_URL) && pool !== null;

async function seedTenant(tenantId: string): Promise<void> {
  await ensurePgTestTenant(pool!, tenantId);
}

describe('PgParentPortalRepository (live)', () => {
  it.skipIf(!live)('persists guardian links and enforces the per-tenant unique pair', async () => {
    const repo = new PgParentPortalRepository(pool!);
    const tenantA = randomUUID();
    const tenantB = randomUUID();
    await Promise.all([seedTenant(tenantA), seedTenant(tenantB)]);
    const parentUserId = randomUUID();
    const studentId = randomUUID();
    await ensurePgTestStudent(pool!, tenantA, studentId);

    const link = await repo.createChildLink({
      id: randomUUID(),
      tenantId: tenantA,
      parentUserId,
      studentId,
      relationship: 'mother',
      status: 'active',
      isPrimary: true,
      canConsentMedical: true,
      canViewFees: true,
      householdId: null,
    });
    expect(link.relationship).toBe('mother');
    expect(link.isPrimary).toBe(true);
    expect(link.canConsentMedical).toBe(true);
    expect(link.canViewFees).toBe(true);

    expect(await repo.hasActiveLink(tenantA, parentUserId, studentId)).toBe(true);
    expect((await repo.listChildLinksForParent(tenantA, parentUserId)).map((l) => l.id)).toEqual([
      link.id,
    ]);
    expect((await repo.findChildLink(link.id, tenantA))?.studentId).toBe(studentId);

    // Same ids under another tenant: invisible, and insertable independently.
    expect(await repo.hasActiveLink(tenantB, parentUserId, studentId)).toBe(false);
    expect(await repo.findChildLink(link.id, tenantB)).toBeNull();
    expect(await repo.listChildLinksForStudent(tenantB, studentId)).toEqual([]);

    await expect(
      repo.createChildLink({
        id: randomUUID(),
        tenantId: tenantA,
        parentUserId,
        studentId,
        relationship: 'father',
        status: 'pending',
        isPrimary: false,
        canConsentMedical: false,
        canViewFees: false,
        householdId: null,
      }),
    ).rejects.toThrow(/duplicate key|unique/i);
  });

  it.skipIf(!live)(
    'persists fee plans and invoices; status updates stay tenant-bound',
    async () => {
      const repo = new PgParentPortalRepository(pool!);
      const tenantA = randomUUID();
      const tenantB = randomUUID();
      await Promise.all([seedTenant(tenantA), seedTenant(tenantB)]);
      const studentId = randomUUID();
      await ensurePgTestStudent(pool!, tenantA, studentId);

      const plan = await repo.createFeePlan({
        id: randomUUID(),
        tenantId: tenantA,
        code: 'TERM-1',
        name: 'Term 1 tuition',
        description: 'Tuition for term 1',
        amountCents: 150_000,
        currency: 'INR',
        frequency: 'term',
        status: 'active',
        createdBy: 'finance-1',
      });
      expect((await repo.findFeePlanById(plan.id, tenantA))?.amountCents).toBe(150_000);
      expect((await repo.listFeePlans(tenantA)).map((p) => p.id)).toEqual([plan.id]);
      expect(await repo.listFeePlans(tenantB)).toEqual([]);

      const invoice = await repo.createInvoice({
        id: randomUUID(),
        tenantId: tenantA,
        studentId,
        planId: plan.id,
        title: 'Term 1 tuition',
        description: '',
        amountCents: 150_000,
        currency: 'INR',
        status: 'open',
        dueAt: new Date('2026-10-01T00:00:00Z'),
        createdBy: 'finance-1',
      });
      expect(invoice.planId).toBe(plan.id);
      expect((await repo.listInvoicesForStudentIds(tenantA, [studentId])).map((i) => i.id)).toEqual(
        [invoice.id],
      );

      // Tenant B cannot read or flip the invoice.
      expect(await repo.findInvoiceById(invoice.id, tenantB)).toBeNull();
      expect(await repo.updateInvoice(invoice.id, tenantB, { status: 'paid' })).toBeNull();
      expect((await repo.findInvoiceById(invoice.id, tenantA))?.status).toBe('open');

      const paid = await repo.updateInvoice(invoice.id, tenantA, { status: 'paid' });
      expect(paid?.status).toBe('paid');
      expect(paid?.updatedAt.getTime()).toBeGreaterThanOrEqual(invoice.updatedAt.getTime());
    },
  );

  it.skipIf(!live)(
    'requires consent_version on write and exposes it on read (W1-PRIV-01)',
    async () => {
      const repo = new PgParentPortalRepository(pool!);
      const tenantId = randomUUID();
      await seedTenant(tenantId);
      const parentUserId = randomUUID();
      const studentId = randomUUID();
      const consentVersion = 'photo-media-v2026-01';
      await ensurePgTestStudent(pool!, tenantId, studentId);

      const consentId = randomUUID();
      const consent = await repo.createConsent({
        id: consentId,
        tenantId,
        studentId,
        parentUserId,
        consentType: 'photo_media',
        title: 'Photo consent',
        description: '',
        status: 'pending',
        createdBy: 'staff-admin',
        consentVersion,
        consentChainId: consentId,
        version: 1,
        supersedesId: null,
        validFrom: new Date(),
        withdrawalReason: null,
        decidedVia: null,
      });
      expect(consent.consentVersion).toBe(consentVersion);
      expect(consent.version).toBe(1);
      expect((await repo.findConsentById(consent.id, tenantId))?.consentVersion).toBe(
        consentVersion,
      );

      await expect(
        withPgTenant(pool!, tenantId, (client) =>
          client.query(
            `INSERT INTO parent_consents (
               id, tenant_id, student_id, parent_user_id, consent_type, title, description, status
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [
              randomUUID(),
              tenantId,
              studentId,
              parentUserId,
              'photo_media',
              'Missing version',
              '',
              'pending',
            ],
          ),
        ),
      ).rejects.toThrow(/consent_version|null value/i);
    },
  );

  it.skipIf(!live)(
    'persists guardian household/custody graph and scopes list queries by tenant (W3-C5)',
    async () => {
      const repo = new PgParentPortalRepository(pool!);
      const tenantA = randomUUID();
      const tenantB = randomUUID();
      await Promise.all([seedTenant(tenantA), seedTenant(tenantB)]);

      const householdH1 = randomUUID();
      const householdH2 = randomUUID();
      const parentUserId = randomUUID();
      const studentId = randomUUID();
      await ensurePgTestStudent(pool!, tenantA, studentId);

      await repo.createHousehold({
        id: householdH1,
        tenantId: tenantA,
        label: 'Household A',
        status: 'active',
      });
      await repo.createHousehold({
        id: householdH2,
        tenantId: tenantA,
        label: 'Household B',
        status: 'active',
      });
      await repo.addHouseholdMember({
        id: randomUUID(),
        tenantId: tenantA,
        householdId: householdH1,
        parentUserId,
        role: 'primary',
        status: 'active',
      });
      await repo.assignStudentCustody({
        id: randomUUID(),
        tenantId: tenantA,
        studentId,
        householdId: householdH1,
        custodyType: 'sole',
        status: 'active',
        effectiveFrom: new Date(),
      });
      await repo.assignStudentCustody({
        id: randomUUID(),
        tenantId: tenantA,
        studentId,
        householdId: householdH2,
        custodyType: 'none',
        status: 'active',
        effectiveFrom: new Date(),
      });

      expect(await repo.listActiveCustodyHouseholdIdsForStudent(tenantA, studentId)).toEqual([
        householdH1,
      ]);
      expect(await repo.listActiveHouseholdIdsForParent(tenantA, parentUserId)).toEqual([
        householdH1,
      ]);

      // Cross-tenant: custody graph invisible under tenant B.
      expect(await repo.listActiveCustodyHouseholdIdsForStudent(tenantB, studentId)).toEqual([]);
      expect(await repo.listActiveHouseholdIdsForParent(tenantB, parentUserId)).toEqual([]);
    },
  );

  it.skipIf(!live)(
    'ParentPortalService denies cross-household child access on live Postgres (W3-C5)',
    async () => {
      const repo = new PgParentPortalRepository(pool!);
      const service = new ParentPortalService(repo);
      const tenantId = randomUUID();
      await seedTenant(tenantId);

      const householdH1 = randomUUID();
      const householdH2 = randomUUID();
      const parentUserId = randomUUID();
      const studentAllowed = randomUUID();
      const studentDenied = randomUUID();
      await Promise.all([
        ensurePgTestStudent(pool!, tenantId, studentAllowed),
        ensurePgTestStudent(pool!, tenantId, studentDenied),
      ]);

      await service.createHousehold(tenantId, { id: householdH1, label: 'Household A' });
      await service.createHousehold(tenantId, { id: householdH2, label: 'Household B' });
      await service.addHouseholdMember(tenantId, {
        householdId: householdH1,
        parentUserId,
        role: 'primary',
      });
      await service.assignStudentCustody(tenantId, {
        studentId: studentAllowed,
        householdId: householdH1,
        custodyType: 'sole',
      });
      await service.assignStudentCustody(tenantId, {
        studentId: studentDenied,
        householdId: householdH2,
        custodyType: 'sole',
      });

      await service.linkChild(
        tenantId,
        parentUserId,
        {
          studentId: studentAllowed,
          householdId: householdH1,
        },
        { isStaff: true },
      );
      await service.linkChild(
        tenantId,
        parentUserId,
        {
          studentId: studentDenied,
          householdId: householdH1,
        },
        { isStaff: true },
      );

      const listed = await service.listChildrenForParent(tenantId, parentUserId);
      expect(listed.map((link) => link.studentId)).toEqual([studentAllowed]);

      await expect(
        service.createThread(tenantId, parentUserId, {
          studentId: studentDenied,
          subject: 'Cross-household probe',
          body: 'Should not send',
        }),
      ).rejects.toThrow(NotFoundError);
    },
  );

  /**
   * PRC-M533: a real Postgres transaction proof that appendConsentVersion's domain write
   * (the consent successor INSERT) and appendAuditEntryOnClient's audit_log_entries INSERT
   * commit together. DATABASE_URL is unset in this environment, so this assertion is
   * SKIPPED here (per it.skipIf(!live), same as every other test in this file) — it will run
   * for real once a CI/live job sets DATABASE_URL. Do not treat this file's presence as proof
   * that the live-PG path for PRC-M533 was exercised in this environment.
   */
  it.skipIf(!live)(
    'appendConsentVersion with an auditFactory writes a two-row transactional audit trail (PRC-M533)',
    async () => {
      const repo = new PgParentPortalRepository(pool!);
      const tenantId = randomUUID();
      await seedTenant(tenantId);
      const parentUserId = randomUUID();
      const studentId = randomUUID();
      await ensurePgTestStudent(pool!, tenantId, studentId);

      const consentId = randomUUID();
      const pending = await repo.createConsent({
        id: consentId,
        tenantId,
        studentId,
        parentUserId,
        consentType: 'photo_media',
        title: 'Photo consent',
        description: '',
        status: 'pending',
        createdBy: 'staff-admin',
        consentVersion: 'photo-v1',
        consentChainId: consentId,
        version: 1,
        supersedesId: null,
        validFrom: new Date(),
        withdrawalReason: null,
        decidedVia: null,
      });

      const actor: ParentPortalAuditActor = {
        userId: 'staff-1',
        userName: 'Staff One',
        ipAddress: '127.0.0.1',
      };
      const decidedAt = new Date();
      const successorId = randomUUID();
      const successor = await repo.appendConsentVersion(
        tenantId,
        {
          currentId: pending.id,
          closedAt: decidedAt,
          successor: {
            id: successorId,
            tenantId,
            studentId,
            parentUserId,
            consentType: pending.consentType,
            title: pending.title,
            description: pending.description,
            status: 'approved',
            consentVersion: pending.consentVersion,
            consentChainId: pending.consentChainId,
            version: pending.version + 1,
            supersedesId: pending.id,
            validFrom: decidedAt,
            decidedAt,
            createdBy: parentUserId,
            withdrawalReason: null,
            decidedVia: null,
          },
        },
        (result) => ({
          entityType: 'parent-portal',
          entityId: result.id,
          operation: 'UPDATE',
          userId: actor.userId,
          userName: actor.userName,
          ipAddress: actor.ipAddress,
          beforeValues: { status: pending.status },
          afterValues: { status: result.status },
        }),
      );
      expect(successor.status).toBe('approved');

      // The domain write (consent successor row) and the audit write (audit_log_entries +
      // audit_chain_heads) are both visible post-commit — proving they shared one transaction.
      const auditRows = await withPgTenant(pool!, tenantId, (client) =>
        client.query(
          `SELECT entity_id, entity_type, operation, chain_seq FROM audit_log_entries
           WHERE tenant_id = $1 AND entity_id = $2`,
          [tenantId, successorId],
        ),
      );
      expect(auditRows.rows).toHaveLength(1);
      expect((auditRows.rows[0] as { entity_type: string }).entity_type).toBe('parent-portal');

      const chainHead = await withPgTenant(pool!, tenantId, (client) =>
        client.query(`SELECT head_seq FROM audit_chain_heads WHERE tenant_id = $1`, [tenantId]),
      );
      expect(Number((chainHead.rows[0] as { head_seq: number }).head_seq)).toBeGreaterThanOrEqual(
        1,
      );
    },
  );

  /**
   * PRC-M601 / PRC-M315: two concurrent guardian decisions on the same open consent version on
   * live Postgres — exactly one succeeds; the other gets ConflictError (409 at the route layer),
   * and the chain holds a single open successor.
   */
  it.skipIf(!live)(
    'concurrent decideConsent on one open version: one succeeds, the other ConflictError (PRC-M601)',
    async () => {
      const repo = new PgParentPortalRepository(pool!);
      const service = new ParentPortalService(repo);
      const tenantId = randomUUID();
      await seedTenant(tenantId);
      const householdId = randomUUID();
      const parentUserId = randomUUID();
      const studentId = randomUUID();
      await ensurePgTestStudent(pool!, tenantId, studentId);
      await service.createHousehold(tenantId, { id: householdId, label: 'Household C' });
      await service.addHouseholdMember(tenantId, { householdId, parentUserId, role: 'primary' });
      await service.assignStudentCustody(tenantId, {
        studentId,
        householdId,
        custodyType: 'sole',
      });
      await service.linkChild(
        tenantId,
        parentUserId,
        { studentId, householdId },
        { isStaff: true },
      );
      const pending = await service.createConsentRequest(tenantId, 'staff-registrar', {
        studentId,
        parentUserId,
        consentType: 'photo_media',
        title: 'Photo consent',
        consentVersion: 'photo-v1',
      });

      const results = await Promise.allSettled([
        service.decideConsent(tenantId, parentUserId, pending.id, { status: 'approved' }),
        service.decideConsent(tenantId, parentUserId, pending.id, { status: 'denied' }),
      ]);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]!.reason).toBeInstanceOf(ConflictError);
      expect((rejected[0]!.reason as ConflictError).statusCode).toBe(409);

      const open = await withPgTenant(pool!, tenantId, (client) =>
        client.query(
          `SELECT id FROM parent_consents
            WHERE tenant_id = $1 AND consent_chain_id = $2 AND valid_to IS NULL`,
          [tenantId, pending.consentChainId],
        ),
      );
      expect(open.rows).toHaveLength(1);
    },
  );
});

/**
 * PRC-M533 (owner decision 2026-11-21): parent-portal messages are audited in the insert
 * transaction. A throwing audit factory rolls the message (and the thread bump) back; a
 * succeeding one commits the message and exactly one audit row without the message body.
 */
describe('PgParentPortalRepository message audit (live, PRC-M533)', () => {
  it.skipIf(!live)('rolls a message back with its audit and commits both on success', async () => {
    const repo = new PgParentPortalRepository(pool!);
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const studentId = randomUUID();
    await ensurePgTestStudent(pool!, tenantId, studentId);
    const parentUserId = randomUUID();
    const thread = await repo.createThread({
      id: randomUUID(),
      tenantId,
      studentId,
      subject: 'Bus timing',
      createdBy: parentUserId,
      status: 'open',
    });
    const actor: ParentPortalAuditActor = {
      userId: parentUserId,
      userName: 'Guardian',
      ipAddress: '127.0.0.1',
    };
    const failedId = randomUUID();
    await expect(
      repo.createMessage(
        {
          id: failedId,
          threadId: thread.id,
          tenantId,
          senderUserId: parentUserId,
          senderRole: 'parent',
          body: 'secret body one',
        },
        () => {
          throw new Error('forced audit failure');
        },
      ),
    ).rejects.toThrow(/forced audit failure/);
    expect(await repo.listMessagesForThread(tenantId, thread.id)).toHaveLength(0);

    const okId = randomUUID();
    await repo.createMessage(
      {
        id: okId,
        threadId: thread.id,
        tenantId,
        senderUserId: parentUserId,
        senderRole: 'parent',
        body: 'secret body two',
      },
      (message) => ({
        entityType: 'parent-portal',
        entityId: message.id,
        operation: 'CREATE',
        userId: actor.userId,
        userName: actor.userName,
        ipAddress: actor.ipAddress,
        afterValues: { threadId: message.threadId, senderRole: message.senderRole },
        metadata: { regulated: 'parent-portal.message_create', atomic: true },
      }),
    );
    expect((await repo.listMessagesForThread(tenantId, thread.id)).map((m) => m.id)).toEqual([
      okId,
    ]);
    const audit = await withPgTenant(pool!, tenantId, (client) =>
      client.query(
        `SELECT entity_id, after_values::text AS after FROM audit_log_entries
          WHERE tenant_id = $1 AND entity_id = ANY($2::text[])`,
        [tenantId, [okId, failedId]],
      ),
    );
    expect(audit.rows.map((row) => (row as { entity_id: string }).entity_id)).toEqual([okId]);
    expect(String((audit.rows[0] as { after: string }).after)).not.toContain('secret body');
  });
});
