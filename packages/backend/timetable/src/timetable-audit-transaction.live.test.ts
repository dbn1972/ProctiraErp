/**
 * PRC-L373 (owner decision 2026-11-21) — live Postgres proof that a timetable mutation and its
 * keyed audit row commit in one transaction, as the runtime role (RLS on). A forced audit
 * append failure rolls the bell schedule (repository) and the teacher absence (ops store)
 * back; a succeeding append commits the bell schedule with exactly one audit row.
 *
 * Failing-first: on origin/main 5d891bf2 the audit append runs in its own transaction after
 * the domain write commits, so the forced failure leaves the rows behind.
 *
 * Skipped without DATABASE_URL; the W3-TEST-03 live gate provides it.
 */
import { randomUUID } from 'node:crypto';
import { closeSharedPgPools, getSharedPgPool, withPgTenant } from '@proctira/database';
import { ensurePgTestStaff, ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { PgTimetableOpsStore } from './generation-store.js';
import { PgTimetableRepository } from './pg-timetable-repository.js';
import { TimetableService } from './timetable-service.js';

let failAudit = false;
vi.mock('@proctira/backend-audit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@proctira/backend-audit')>();
  return {
    ...actual,
    appendAuditEntryOnClient: async (
      ...args: Parameters<typeof actual.appendAuditEntryOnClient>
    ) => {
      if (failAudit) throw new Error('forced timetable audit failure');
      return actual.appendAuditEntryOnClient(...args);
    },
  };
});

const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'timetable-audit-transaction.live.test' });
const pool = DATABASE_URL ? getSharedPgPool() : null;
const live = Boolean(DATABASE_URL) && pool !== null;

afterEach(() => {
  failAudit = false;
});

afterAll(async () => {
  if (live) await closeSharedPgPools();
});

function newService() {
  return new TimetableService(new PgTimetableRepository(pool!), new PgTimetableOpsStore(pool!), {
    auditPool: pool!,
  });
}

async function seedTenant(tenantId: string) {
  await ensurePgTestTenant(pool!, tenantId);
  const suffix = tenantId.slice(0, 8);
  const areaId = randomUUID();
  const institutionId = randomUUID();
  const academicPeriodId = randomUUID();
  await withPgTenant(pool!, tenantId, async (client) => {
    await client.query(
      `INSERT INTO geographic_areas (id, tenant_id, name, code, level, parent_id, path, lft, rgt)
       VALUES ($1, $2, 'L373 District', $3, 1, NULL, $4, 1, 2)`,
      [areaId, tenantId, `AREA-${suffix}`, `/${areaId}`],
    );
    await client.query(
      `INSERT INTO institutions (id, tenant_id, name, code, area_id, type, sector, ownership)
       VALUES ($1, $2, 'L373 School', $3, $4, 'SCHOOL', 'PUBLIC', 'GOVERNMENT')`,
      [institutionId, tenantId, `L373-${suffix}`, areaId],
    );
    await client.query(
      `INSERT INTO academic_periods (id, tenant_id, name, code, start_date, end_date)
       VALUES ($1, $2, 'AY 2026-27', $3, '2026-04-01', '2027-03-31')`,
      [academicPeriodId, tenantId, `AY-${suffix}`],
    );
  });
  const staffId = randomUUID();
  await ensurePgTestStaff(pool!, tenantId, staffId);
  return { institutionId, academicPeriodId, staffId };
}

async function count(tenantId: string, sql: string, values: unknown[]): Promise<number> {
  return withPgTenant(pool!, tenantId, async (client) => {
    const res = await client.query(sql, values);
    return Number((res.rows[0] as { c: number }).c);
  });
}

describe.skipIf(!live)('timetable mutation + audit in one transaction (PRC-L373, live)', () => {
  it('rolls a bell schedule back with its audit and commits both on success', async () => {
    const tenantId = randomUUID();
    const { institutionId, academicPeriodId } = await seedTenant(tenantId);
    const service = newService();
    const input = { name: 'L373 bell', institutionId, academicPeriodId } as never;

    failAudit = true;
    await expect(service.createBellSchedule(tenantId, input, 'live-admin')).rejects.toThrow(
      /forced timetable audit failure/,
    );
    expect(
      await count(tenantId, `SELECT COUNT(*)::int AS c FROM bell_schedules WHERE tenant_id = $1`, [
        tenantId,
      ]),
    ).toBe(0);

    failAudit = false;
    const row = await service.createBellSchedule(tenantId, input, 'live-admin');
    expect(
      await count(
        tenantId,
        `SELECT COUNT(*)::int AS c FROM audit_log_entries
          WHERE tenant_id = $1 AND entity_id = $2 AND user_id = 'live-admin'`,
        [tenantId, row.id],
      ),
    ).toBe(1);
  });

  it('rolls a teacher absence (ops store) back with its audit', async () => {
    const tenantId = randomUUID();
    const { institutionId, staffId } = await seedTenant(tenantId);
    const service = newService();
    failAudit = true;
    await expect(
      service.markTeacherAbsent(
        tenantId,
        { institutionId, staffId, absenceDate: '2026-12-01', reason: 'sick' },
        'live-admin',
      ),
    ).rejects.toThrow(/forced timetable audit failure/);
    expect(
      await count(
        tenantId,
        `SELECT COUNT(*)::int AS c FROM timetable_teacher_absences WHERE tenant_id = $1`,
        [tenantId],
      ),
    ).toBe(0);
  });
});
