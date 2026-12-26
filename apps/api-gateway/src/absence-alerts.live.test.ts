/**
 * X2 (B3) — live Postgres proof of the absence-alert recipient queries (`pgAbsenceAlertSources`)
 * on the runtime role under RLS: who receives a child's absence SMS.
 *
 *  - tenant A's active link is returned and the student's name resolves;
 *  - links and students of tenant B (the same parent id, and a tenant-B link row pointing at
 *    tenant A's student) are never returned in tenant A's context, and tenant B's context
 *    resolves neither tenant A's student nor its name;
 *  - revoked and pending links and soft-deleted students are excluded.
 *
 * Skips when DATABASE_URL is unset; the CI live gate provides it.
 */
import { randomUUID } from 'node:crypto';
import { getSharedPgPool, withPgTenant } from '@proctira/database';
import { ensurePgTestStudent, ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pgAbsenceAlertSources } from './absence-alerts.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const describeLive = DATABASE_URL ? describe : describe.skip;

const TENANT_A = randomUUID();
const TENANT_B = randomUUID();
const STUDENT_A = randomUUID();
const STUDENT_A_DELETED = randomUUID();
const STUDENT_B = randomUUID();
const PARENT_A = randomUUID();
const PARENT_A_REVOKED = randomUUID();
const PARENT_A_PENDING = randomUUID();
const PARENT_B = randomUUID();
const LINKS: Array<{ id: string; tenant: string }> = [];

async function link(
  tenantId: string,
  parentUserId: string,
  studentId: string,
  status: 'active' | 'revoked' | 'pending' = 'active',
): Promise<void> {
  const pool = getSharedPgPool()!;
  const id = randomUUID();
  await withPgTenant(pool, tenantId, (client) =>
    client.query(
      `INSERT INTO parent_child_links
         (id, tenant_id, parent_user_id, student_id, relationship, status,
          is_primary, can_consent_medical, can_view_fees)
       VALUES ($1::uuid, $2::uuid, $3, $4::uuid, 'guardian', $5, true, false, false)`,
      [id, tenantId, parentUserId, studentId, status],
    ),
  );
  LINKS.push({ id, tenant: tenantId });
}

async function rename(tenantId: string, studentId: string, first: string, last: string) {
  const pool = getSharedPgPool()!;
  await withPgTenant(pool, tenantId, (client) =>
    client.query(
      `UPDATE students SET first_name = $3, last_name = $4
        WHERE tenant_id = $1::uuid AND id = $2::uuid`,
      [tenantId, studentId, first, last],
    ),
  );
}

describeLive('X2 absence-alert recipients (live Postgres, runtime role + RLS)', () => {
  beforeAll(async () => {
    const pool = getSharedPgPool();
    if (!pool) throw new Error('shared pg pool unavailable');
    await ensurePgTestTenant(pool, TENANT_A);
    await ensurePgTestTenant(pool, TENANT_B);
    await ensurePgTestStudent(pool, TENANT_A, STUDENT_A);
    await ensurePgTestStudent(pool, TENANT_A, STUDENT_A_DELETED);
    await ensurePgTestStudent(pool, TENANT_B, STUDENT_B);
    await rename(TENANT_A, STUDENT_A, 'Asha', 'Live');
    await rename(TENANT_B, STUDENT_B, 'Bina', 'Other');
    // Tenant A: one active link, one revoked, one pending.
    await link(TENANT_A, PARENT_A, STUDENT_A);
    await link(TENANT_A, PARENT_A_REVOKED, STUDENT_A, 'revoked');
    await link(TENANT_A, PARENT_A_PENDING, STUDENT_A, 'pending');
    // Soft-deleted tenant-A student with an active link.
    await link(TENANT_A, PARENT_A, STUDENT_A_DELETED);
    await withPgTenant(pool, TENANT_A, (client) =>
      client.query(
        `UPDATE students SET deleted_at = now() WHERE tenant_id = $1::uuid AND id = $2::uuid`,
        [TENANT_A, STUDENT_A_DELETED],
      ),
    );
    // Tenant B: the same parent id linked to tenant B's own student.
    await link(TENANT_B, PARENT_A, STUDENT_B);
    // Tenant B: a link row that references tenant A's student id (a bad cross-tenant row).
    // The database may refuse it; either way it must never select a recipient.
    await link(TENANT_B, PARENT_B, STUDENT_A).catch(() => undefined);
  });

  afterAll(async () => {
    const pool = getSharedPgPool();
    if (!pool) return;
    for (const { id, tenant } of LINKS) {
      await withPgTenant(pool, tenant, (client) =>
        client.query(`DELETE FROM parent_child_links WHERE tenant_id = $1::uuid AND id = $2`, [
          tenant,
          id,
        ]),
      );
    }
  });

  const sources = () => {
    const src = pgAbsenceAlertSources(getSharedPgPool());
    if (!src) throw new Error('sources unavailable');
    return src;
  };

  it("tenant A's active link is the only recipient and the student's name resolves", async () => {
    await expect(sources().guardianUserIds(TENANT_A, STUDENT_A)).resolves.toEqual([PARENT_A]);
    await expect(sources().studentName(TENANT_A, STUDENT_A)).resolves.toBe('Asha Live');
  });

  it("tenant B's students and links are not visible in tenant A's context", async () => {
    await expect(sources().guardianUserIds(TENANT_A, STUDENT_B)).resolves.toEqual([]);
    await expect(sources().studentName(TENANT_A, STUDENT_B)).resolves.toBeNull();
  });

  it("tenant B's context resolves neither tenant A's student nor a recipient for it", async () => {
    // The bad tenant-B row (stored or refused) never reaches tenant A's recipients either.
    expect(await sources().guardianUserIds(TENANT_A, STUDENT_A)).not.toContain(PARENT_B);
    await expect(sources().guardianUserIds(TENANT_B, STUDENT_A)).resolves.toEqual([]);
    await expect(sources().studentName(TENANT_B, STUDENT_A)).resolves.toBeNull();
    // Tenant B's own link still works in tenant B's context.
    await expect(sources().guardianUserIds(TENANT_B, STUDENT_B)).resolves.toEqual([PARENT_A]);
  });

  it('revoked and pending links are excluded', async () => {
    const ids = await sources().guardianUserIds(TENANT_A, STUDENT_A);
    expect(ids).not.toContain(PARENT_A_REVOKED);
    expect(ids).not.toContain(PARENT_A_PENDING);
  });

  it('a soft-deleted student has no recipients and no name', async () => {
    await expect(sources().guardianUserIds(TENANT_A, STUDENT_A_DELETED)).resolves.toEqual([]);
    await expect(sources().studentName(TENANT_A, STUDENT_A_DELETED)).resolves.toBeNull();
  });
});
