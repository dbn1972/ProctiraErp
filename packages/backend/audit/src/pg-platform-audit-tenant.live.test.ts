/**
 * D36 live proof: platform-operator audit rows land in the reserved platform
 * audit tenant's keyed chain (db/sql/360) through the normal runtime write path.
 *
 * Before 360 the create fails with SQLSTATE 23503: no `tenants` row backs the
 * audit_log_entries / audit_chain_heads FK (db/sql/100). After 360 the rows
 * chain, verify and read back like any other tenant's.
 *
 * Runs as the runtime role (DATABASE_URL). The reserved tenant's chain is shared
 * across runs on one database, so the assertions are relative to the first row.
 */
import { randomUUID } from 'node:crypto';
import { PLATFORM_AUDIT_TENANT_ID } from '@proctira/common';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import type { CreateAuditLogInput } from './audit-repository.js';
import { PgAuditRepository } from './pg-audit-repository.js';

const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'pg-platform-audit-tenant.live.test' });
const pool = DATABASE_URL ? new pg.Pool({ connectionString: DATABASE_URL, max: 2 }) : null;

afterAll(async () => {
  await pool?.end();
});

function platformRow(entityId: string, n: number): CreateAuditLogInput {
  return {
    id: randomUUID(),
    tenantId: PLATFORM_AUDIT_TENANT_ID,
    entityType: 'auth',
    entityId,
    operation: 'CREATE',
    userId: 'op-1',
    userName: 'op-1',
    ipAddress: '127.0.0.1',
    timestamp: new Date(Date.now() + n),
    beforeValues: null,
    afterValues: null,
    metadata: { outcome: 'success', probe: n },
  };
}

describe('D36 reserved platform audit tenant keyed chain (live Postgres)', () => {
  it.skipIf(!pool)('appends, chains, verifies and reads back platform audit rows', async () => {
    const repo = new PgAuditRepository(pool!);
    const entityId = `auth.login.password.${randomUUID()}`;

    const first = await repo.create(platformRow(entityId, 1));
    const second = await repo.create(platformRow(entityId, 2));

    expect(first.tenantId).toBe(PLATFORM_AUDIT_TENANT_ID);
    expect(first.chainSeq).not.toBeNull();
    expect(second.chainSeq).toBe((first.chainSeq ?? 0) + 1);
    expect(second.prevHash).toBe(first.entryHash);

    const verification = await repo.verifyChain(PLATFORM_AUDIT_TENANT_ID);
    expect(verification.valid).toBe(true);

    const page = await repo.query({
      tenantId: PLATFORM_AUDIT_TENANT_ID,
      entityId,
      page: 1,
      pageSize: 10,
    });
    expect(page.data.map((row) => row.id).sort()).toEqual([first.id, second.id].sort());
  });
});
