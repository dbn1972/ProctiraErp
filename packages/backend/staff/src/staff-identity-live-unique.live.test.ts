/**
 * PRC-L152 — staff identity numbers are unique among a tenant's live staff only,
 * and the service pre-checks instead of relying on the database error.
 *
 * Before (RED, origin/main): 001's UNIQUE (tenant_id, identity_number) also
 * covered soft-deleted rows, so re-creating a staff member after archiving the
 * old record failed at the database; PrismaStaffRepository.findByIdentityNumber
 * always returned null (no pre-check), and the in-memory repository matched
 * identity numbers across tenants.
 * After (GREEN): db/sql/365 staff_tenant_identity_number_live_uidx (WHERE
 * deleted_at IS NULL) replaces the full constraint; the service returns a
 * ConflictError from its pre-check for a live duplicate in the same tenant,
 * and the index still rejects a direct duplicate insert of a live row.
 *
 * Runs through the runtime-role Prisma client (DATABASE_URL = proctira_app).
 */
import { randomUUID } from 'node:crypto';
import { ConflictError } from '@proctira/common';
import { createPrismaClient, withPgTenant } from '@proctira/database';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { InMemoryStaffRepository } from './in-memory-repository.js';
import { PrismaStaffRepository } from './prisma-staff-repository.js';
import { StaffService } from './staff-service.js';

const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'staff-identity-live-unique.live.test' });

const TENANT = randomUUID();
const OTHER_TENANT = randomUUID();

function input(identityNumber: string) {
  return {
    firstName: 'Asha',
    lastName: 'Rao',
    dateOfBirth: '1990-01-01',
    identityNumber,
    contactPhone: '+919800000000',
    position: 'Teacher',
  };
}

describe('PRC-L152 identity pre-check is tenant-scoped (in-memory)', () => {
  it('another tenant holding the same identity number does not block a create', async () => {
    const service = new StaffService(new InMemoryStaffRepository());
    const id = `ID-${randomUUID().slice(0, 8)}`;
    await service.create(TENANT, input(id));
    await expect(service.create(OTHER_TENANT, input(id))).resolves.toMatchObject({
      tenantId: OTHER_TENANT,
    });
    await expect(service.create(TENANT, input(id))).rejects.toBeInstanceOf(ConflictError);
  });
});

describe.skipIf(!DATABASE_URL)('PRC-L152 staff identity uniqueness (live Postgres)', () => {
  let pool: pg.Pool;
  let prisma: ReturnType<typeof createPrismaClient>;
  let service: StaffService;
  let repo: PrismaStaffRepository;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL });
    await ensurePgTestTenant(pool, TENANT);
    prisma = createPrismaClient({ datasourceUrl: DATABASE_URL });
    repo = new PrismaStaffRepository(prisma);
    service = new StaffService(repo);
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
  });

  it('an archived record does not reserve its identity number', async () => {
    const id = `ID-${randomUUID().slice(0, 8)}`;
    const first = await service.create(TENANT, input(id));
    expect(await repo.delete(first.id, TENANT)).toBe(true);
    const second = await service.create(TENANT, input(id));
    expect(second.id).not.toBe(first.id);
    expect(second.identityNumber).toBe(id);
  });

  it('the pre-check finds the live duplicate and returns a ConflictError', async () => {
    const id = `ID-${randomUUID().slice(0, 8)}`;
    const live = await service.create(TENANT, input(id));
    await expect(repo.findByIdentityNumber(id, TENANT)).resolves.toMatchObject({ id: live.id });
    await expect(service.create(TENANT, input(id))).rejects.toBeInstanceOf(ConflictError);
  });

  it('the partial unique index still rejects a direct live duplicate', async () => {
    const id = `ID-${randomUUID().slice(0, 8)}`;
    const insert = () =>
      withPgTenant(pool, TENANT, (client) =>
        client.query(
          `INSERT INTO staff (id, tenant_id, first_name, last_name, date_of_birth, identity_number)
           VALUES ($1, $2, 'Direct', 'Row', '1990-01-01', $3)`,
          [randomUUID(), TENANT, id],
        ),
      );
    await insert();
    await expect(insert()).rejects.toMatchObject({
      code: '23505',
      constraint: 'staff_tenant_identity_number_live_uidx',
    });
  });
});
