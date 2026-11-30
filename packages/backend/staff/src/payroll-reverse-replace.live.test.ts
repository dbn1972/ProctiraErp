/**
 * AIT-T03-002 live proof: payroll reverse-and-replace on Postgres.
 *
 * Before db/sql/332 every replace of a posted month raised 23505
 * staff_payroll_runs_posted_once_uidx (246 made every status='posted' row
 * unique per month, while 083 keeps the original posted and inserts the
 * replacement as posted), so a posted payroll could never be corrected.
 * After 332: post, replace, replace again leaves exactly one current posted
 * run per month, and concurrent replaces of the same run serialise: one wins,
 * the losers get the typed 409.
 * Skipped without DATABASE_URL.
 */
import { randomUUID } from 'node:crypto';
import { closeSharedPgPools, getSharedPgPool, withPgTenant } from '@proctira/database';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import { afterAll, describe, expect, it } from 'vitest';
import type { StaffPayrollExportRecord } from './hr-store.js';
import { PgStaffHrStore } from './pg-hr-ops-store.js';

const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'payroll-reverse-replace.live.test' });
const pool = DATABASE_URL ? getSharedPgPool() : null;
const live = Boolean(DATABASE_URL) && pool !== null;

function record(tenantId: string, month: string, csv: string): StaffPayrollExportRecord {
  return {
    tenantId,
    month,
    runId: randomUUID(),
    filename: `payroll-${month}.csv`,
    csv,
    rowsJson: '[]',
    trialBalanceJson: '{"debitCents":0,"creditCents":0,"accounts":{}}',
    grossCents: 0,
    deductionsCents: 0,
    netCents: 0,
    createdAt: new Date(),
  };
}

async function currentPostedRuns(tenantId: string, month: string): Promise<string[]> {
  return withPgTenant(pool!, tenantId, async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `SELECT p.id FROM staff_payroll_runs p
        WHERE p.tenant_id = $1 AND p.month = $2 AND p.status = 'posted'
          AND NOT EXISTS (
            SELECT 1 FROM staff_payroll_runs r
             WHERE r.reverses_run_id = p.id AND r.status = 'reversal')`,
      [tenantId, month],
    );
    return rows.map((r) => r.id);
  });
}

describe.skipIf(!live)('AIT-T03-002 payroll reverse-and-replace (live)', () => {
  afterAll(async () => {
    await closeSharedPgPools();
  });

  it('post, replace, replace again: one current posted run per month', async () => {
    const tenantId = randomUUID();
    await ensurePgTestTenant(pool!, tenantId);
    const store = new PgStaffHrStore(pool!);
    const first = await store.savePayrollExport(record(tenantId, '2026-08', 'v1'));
    const second = await store.reverseAndReplacePayrollExport(record(tenantId, '2026-08', 'v2'));
    expect(second.replacesRunId).toBe(first.runId);
    const third = await store.reverseAndReplacePayrollExport(record(tenantId, '2026-08', 'v3'));
    expect(third.replacesRunId).toBe(second.runId);
    expect(await currentPostedRuns(tenantId, '2026-08')).toEqual([third.runId]);
    const current = await store.findPayrollExport(tenantId, '2026-08');
    expect(current?.runId).toBe(third.runId);
    expect(current?.csv).toBe('v3');
  });

  it('a second original post for the month is still refused (PRC-M207 guard)', async () => {
    const tenantId = randomUUID();
    await ensurePgTestTenant(pool!, tenantId);
    const store = new PgStaffHrStore(pool!);
    await store.savePayrollExport(record(tenantId, '2026-09', 'v1'));
    await store.reverseAndReplacePayrollExport(record(tenantId, '2026-09', 'v2'));
    await expect(
      store.savePayrollExport(record(tenantId, '2026-09', 'again')),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it('concurrent replaces of one run: one wins, the losers get 409', async () => {
    const tenantId = randomUUID();
    await ensurePgTestTenant(pool!, tenantId);
    const store = new PgStaffHrStore(pool!);
    await store.savePayrollExport(record(tenantId, '2026-10', 'v1'));
    const results = await Promise.allSettled(
      Array.from({ length: 3 }, (_, i) =>
        store.reverseAndReplacePayrollExport(record(tenantId, '2026-10', `r${i}`)),
      ),
    );
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled.length).toBeGreaterThanOrEqual(1);
    for (const r of rejected) {
      expect((r.reason as { statusCode?: number }).statusCode).toBe(409);
    }
    const current = await currentPostedRuns(tenantId, '2026-10');
    expect(current).toHaveLength(1);
  });
});
