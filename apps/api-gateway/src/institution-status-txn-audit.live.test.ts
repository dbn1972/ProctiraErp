/**
 * PRC-L326 (owner decision 2026-11-21, fail-closed) — live Postgres proof that an institution
 * deactivate/reactivate writes its audit row in the SAME transaction as the status change,
 * through the gateway's production port (`institutionStatusTxnAuditPort`). A forced audit
 * failure must roll the status change back.
 *
 * Failing-first contract: on origin/main 5d891bf2 the Prisma institution repository takes no
 * audit port and the route writes the audit post-hoc (swallowing a failure), so a throwing
 * audit still leaves the institution INACTIVE and no audit row is written in the update
 * transaction: the rollback and atomic-row assertions fail.
 *
 * Runs as the non-owner runtime role so RLS is real. Skipped without DATABASE_URL; the
 * W3-TEST-03 live gate provides it.
 */
import { randomUUID } from 'node:crypto';
import {
  InstitutionService,
  PrismaInstitutionRepository,
  type InstitutionTxnAuditPort,
} from '@proctira/backend-institution';
import {
  closeSharedPgPools,
  createPrismaClient,
  getSharedPgPool,
  withPgTenant,
} from '@proctira/database';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import { afterAll, describe, expect, it } from 'vitest';
import { institutionStatusTxnAuditPort } from './domain-audit-sink.js';

const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'institution-status-txn-audit.live.test' });
const pool = DATABASE_URL ? getSharedPgPool() : null;
const live = Boolean(DATABASE_URL) && pool !== null;

const throwingAudit: InstitutionTxnAuditPort = {
  async appendAuditInTxn() {
    throw new Error('forced institution audit failure');
  },
};

const ACTOR = {
  actorId: 'live-principal',
  actorName: 'Live Principal',
  ipAddress: '10.0.0.7',
};

describe.skipIf(!live)('institution status-change same-transaction audit (PRC-L326, live)', () => {
  const prisma = DATABASE_URL ? createPrismaClient({ datasourceUrl: DATABASE_URL }) : null;

  afterAll(async () => {
    await prisma?.$disconnect();
    await closeSharedPgPools();
  });

  async function seedInstitution(service: InstitutionService, tenantId: string) {
    await ensurePgTestTenant(pool!, tenantId);
    const areaId = randomUUID();
    await withPgTenant(pool!, tenantId, async (client) => {
      await client.query(
        `INSERT INTO geographic_areas
           (id, tenant_id, name, code, level, parent_id, path, lft, rgt)
         VALUES ($1, $2, $3, $4, 1, NULL, $5, 1, 2)`,
        [areaId, tenantId, 'L326 District', `AREA-${areaId.slice(0, 8)}`, `/${areaId}`],
      );
    });
    return service.create(tenantId, {
      name: `L326 School ${tenantId.slice(0, 8)}`,
      code: `L326-${randomUUID().slice(0, 8)}`,
      areaId,
      // PRC-M290: catalogue ids (db/sql/379).
      typeId: '00000000-0000-4000-8000-000000000010',
      sectorId: '00000000-0000-4000-8000-000000000021',
      ownershipId: '00000000-0000-4000-8000-000000000031',
    });
  }

  async function auditRows(tenantId: string, entityId: string) {
    return withPgTenant(pool!, tenantId, async (client) => {
      const res = await client.query(
        `SELECT user_id, user_name, operation, before_values, after_values, metadata
           FROM audit_log_entries WHERE tenant_id = $1 AND entity_id = $2`,
        [tenantId, entityId],
      );
      return res.rows as Array<{
        user_id: string;
        user_name: string;
        operation: string;
        before_values: Record<string, unknown>;
        after_values: Record<string, unknown>;
        metadata: Record<string, unknown>;
      }>;
    });
  }

  it('rolls a deactivate back when the in-transaction audit append fails', async () => {
    const tenantId = randomUUID();
    const seed = new InstitutionService(new PrismaInstitutionRepository(prisma!));
    const institution = await seedInstitution(seed, tenantId);
    const service = new InstitutionService(new PrismaInstitutionRepository(prisma!, throwingAudit));
    expect(service.supportsTransactionalStatusAudit).toBe(true);

    await expect(
      service.deactivate(tenantId, institution.id, 'Wing closed', {
        ...ACTOR,
        reason: 'Wing closed',
      }),
    ).rejects.toThrow(/forced institution audit failure/);

    const after = await seed.getById(tenantId, institution.id);
    expect(after.status).toBe('ACTIVE');
    expect(after.deactivationReason).toBeNull();
    expect(after.version).toBe(institution.version);
    expect(await auditRows(tenantId, institution.id)).toHaveLength(0);
  });

  it('commits deactivate and reactivate with exactly one keyed audit row each', async () => {
    const tenantId = randomUUID();
    const port = institutionStatusTxnAuditPort();
    expect(port).toBeDefined();
    const seed = new InstitutionService(new PrismaInstitutionRepository(prisma!));
    const institution = await seedInstitution(seed, tenantId);
    const service = new InstitutionService(new PrismaInstitutionRepository(prisma!, port));

    const inactive = await service.deactivate(tenantId, institution.id, 'Wing closed', {
      ...ACTOR,
      reason: 'Wing closed',
    });
    expect(inactive.status).toBe('INACTIVE');
    const active = await service.reactivate(tenantId, institution.id, {
      ...ACTOR,
      reason: 'Wing reopened',
    });
    expect(active.status).toBe('ACTIVE');

    const rows = await auditRows(tenantId, institution.id);
    expect(rows.map((row) => row.metadata.action).sort()).toEqual([
      'institution.deactivate',
      'institution.reactivate',
    ]);
    const deactivateRow = rows.find((row) => row.metadata.action === 'institution.deactivate')!;
    expect(deactivateRow).toMatchObject({
      user_id: ACTOR.actorId,
      user_name: ACTOR.actorName,
      operation: 'UPDATE',
      before_values: { status: 'ACTIVE', deactivationReason: null },
      after_values: {
        status: 'INACTIVE',
        deactivationReason: 'Wing closed',
        reason: 'Wing closed',
      },
    });
    const reactivateRow = rows.find((row) => row.metadata.action === 'institution.reactivate')!;
    expect(reactivateRow.before_values).toEqual({
      status: 'INACTIVE',
      deactivationReason: 'Wing closed',
    });
    expect(reactivateRow.after_values).toMatchObject({ status: 'ACTIVE', reason: 'Wing reopened' });
  });
});
