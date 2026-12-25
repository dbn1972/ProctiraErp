/**
 * PRC-M319 live proof on Postgres (runtime role, FORCE RLS): staff provisioning cannot
 * attach rows to another tenant's household, and duplicate or dangling provisioning rows
 * surface as 409 / 404 instead of a raw 23505 / 23503 (a 500 over HTTP).
 * Skipped without DATABASE_URL.
 */
import { randomUUID } from 'node:crypto';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import { ConflictError, NotFoundError } from '@proctira/common';
import { ensurePgTestStudent, ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { describe, expect, it } from 'vitest';
import {
  getSharedParentPortalPool,
  PgParentPortalRepository,
} from './pg-parent-portal-repository.js';
import { ParentPortalService } from './parent-portal-service.js';
const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'parent-portal-provisioning.live.test' });
const pool = getSharedParentPortalPool();
const live = Boolean(DATABASE_URL) && pool !== null;
describe('PRC-M319 custody provisioning (live)', () => {
  it.skipIf(!live)("refuses another tenant's household and maps key violations", async () => {
    const repo = new PgParentPortalRepository(pool!);
    const service = new ParentPortalService(repo);
    const tenantA = randomUUID();
    const tenantB = randomUUID();
    await ensurePgTestTenant(pool!, tenantA);
    await ensurePgTestTenant(pool!, tenantB);
    const studentA = randomUUID();
    const studentB = randomUUID();
    await ensurePgTestStudent(pool!, tenantA, studentA);
    await ensurePgTestStudent(pool!, tenantB, studentB);
    const parentUserId = randomUUID();
    const household = await service.createHousehold(tenantA, { label: 'Live A' });

    expect((await repo.findHouseholdById(household.id, tenantA))?.id).toBe(household.id);
    expect(await repo.findHouseholdById(household.id, tenantB)).toBeNull();

    // Tenant B staff naming tenant A's household id: 404 for every provisioning write.
    await expect(
      service.addHouseholdMember(tenantB, { householdId: household.id, parentUserId }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      service.assignStudentCustody(tenantB, { studentId: studentB, householdId: household.id }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      service.createCustodyRestriction(tenantB, {
        studentId: studentB,
        parentUserId,
        householdId: household.id,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      service.linkChildByStaff(tenantB, parentUserId, {
        studentId: studentB,
        householdId: household.id,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);

    // Same tenant: first write succeeds, the duplicate is a 409.
    await service.addHouseholdMember(tenantA, { householdId: household.id, parentUserId });
    await expect(
      service.addHouseholdMember(tenantA, { householdId: household.id, parentUserId }),
    ).rejects.toBeInstanceOf(ConflictError);
    await service.assignStudentCustody(tenantA, { studentId: studentA, householdId: household.id });
    await expect(
      service.assignStudentCustody(tenantA, { studentId: studentA, householdId: household.id }),
    ).rejects.toBeInstanceOf(ConflictError);

    // A student id that does not exist: 404, not a raw FK error.
    await expect(
      service.assignStudentCustody(tenantA, {
        studentId: randomUUID(),
        householdId: household.id,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});
