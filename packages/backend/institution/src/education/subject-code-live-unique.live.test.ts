/**
 * PRC-M206 (residual) — subject codes are unique among a tenant's live subjects
 * only (db/sql/366 subjects_tenant_code_live_uidx).
 *
 * Before (RED, origin/main): 029's UNIQUE (tenant_id, code) also covered
 * soft-deleted subjects, and SubjectService.create pre-checked with
 * findUnique(tenantId_code), which matched the archived row: re-creating MATH
 * after archiving the old MATH was a 409 (and the database refused it too).
 * After (GREEN): the archived subject does not block; a live duplicate is still
 * a ConflictError from the pre-check and a 23505 at the database.
 */
import { randomUUID } from 'node:crypto';
import { ConflictError } from '@proctira/common';
import { createPrismaClient, getSharedPgPool, withPgTenant } from '@proctira/database';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createTenantBoundPrisma } from '../tenant-bound-prisma.js';
import { tenantContext } from '../tenant-context.js';
import { SubjectService } from './subject-service.js';

const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'subject-code-live-unique.live.test' });

describe.skipIf(!DATABASE_URL)('PRC-M206 subject code uniqueness (live Postgres)', () => {
  const prisma = DATABASE_URL ? createPrismaClient({ datasourceUrl: DATABASE_URL }) : null;
  const tenantId = randomUUID();
  let service: SubjectService;

  function asTenant<T>(fn: () => Promise<T>): Promise<T> {
    return tenantContext.run({ tenantId }, fn);
  }

  beforeAll(async () => {
    const pool = getSharedPgPool(DATABASE_URL);
    await withPgTenant(pool!, tenantId, (client) =>
      client.query(
        `INSERT INTO tenants (id, name, slug) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING`,
        [tenantId, `subj-${tenantId.slice(0, 8)}`, `subj-${tenantId}`],
      ),
    );
    service = new SubjectService({ prisma: createTenantBoundPrisma(prisma!) });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it('an archived subject does not reserve its code', async () => {
    const code = `M${randomUUID().slice(0, 6)}`;
    const first = await asTenant(() => service.create(tenantId, { name: 'Maths', code }));
    await asTenant(() => service.delete(tenantId, first.id));
    const second = await asTenant(() => service.create(tenantId, { name: 'Maths', code }));
    expect(second.id).not.toBe(first.id);
    expect(second.code).toBe(code);
  });

  it('a live duplicate is a ConflictError from the pre-check', async () => {
    const code = `S${randomUUID().slice(0, 6)}`;
    await asTenant(() => service.create(tenantId, { name: 'Science', code }));
    await expect(
      asTenant(() => service.create(tenantId, { name: 'Science', code })),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('the partial unique index rejects a direct live duplicate', async () => {
    const code = `D${randomUUID().slice(0, 6)}`;
    const pool = getSharedPgPool(DATABASE_URL)!;
    const insert = () =>
      withPgTenant(pool, tenantId, (client) =>
        client.query(`INSERT INTO subjects (tenant_id, name, code) VALUES ($1, 'Direct', $2)`, [
          tenantId,
          code,
        ]),
      );
    await insert();
    await expect(insert()).rejects.toMatchObject({
      code: '23505',
      constraint: 'subjects_tenant_code_live_uidx',
    });
  });
});
