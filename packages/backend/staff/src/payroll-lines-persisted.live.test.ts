/**
 * AIT-T13-011 live proof: a posted payroll run writes staff_payroll_lines.
 *
 * Before: the register lived only in staff_payroll_runs.lines_json, so the
 * per-staff readers (PRC-L157 dependent count, privacy tenant-data registry)
 * saw no payroll history. After: each posted run (original or replacement)
 * writes one line per register row in the same transaction; a reversal run
 * writes none (its lines stay on the run it reverses).
 * Skipped without DATABASE_URL.
 */
import { randomUUID } from 'node:crypto';

import { closeSharedPgPools, getSharedPgPool, withPgTenant } from '@proctira/database';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import { afterAll, describe, expect, it } from 'vitest';

import type { StaffPayrollExportRecord } from './hr-store.js';
import { PgStaffHrStore } from './pg-hr-ops-store.js';

const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'payroll-lines-persisted.live.test' });
const pool = DATABASE_URL ? getSharedPgPool() : null;
const live = Boolean(DATABASE_URL) && pool !== null;

function record(
  tenantId: string,
  month: string,
  rows: Array<{ staffId: string; grossCents: number; deductionsCents: number }>,
): StaffPayrollExportRecord {
  const full = rows.map((r) => ({
    staffId: r.staffId,
    name: 'Line Fixture',
    salaryBand: 'L1',
    daysPresent: 20,
    leaveDays: 2,
    absentDays: 1,
    deductionsPlaceholder: r.deductionsCents,
    deductionsCents: r.deductionsCents,
    grossCents: r.grossCents,
    netCents: r.grossCents - r.deductionsCents,
    payableDays: 29.5,
  }));
  const gross = full.reduce((s, r) => s + r.grossCents, 0);
  const ded = full.reduce((s, r) => s + r.deductionsCents, 0);
  return {
    tenantId,
    month,
    runId: randomUUID(),
    filename: `payroll-${month}.csv`,
    csv: 'staffId',
    rowsJson: JSON.stringify(full),
    trialBalanceJson: '{"debitCents":0,"creditCents":0,"accounts":{}}',
    grossCents: gross,
    deductionsCents: ded,
    netCents: gross - ded,
    createdAt: new Date(),
  };
}

async function linesOf(tenantId: string, runId: string) {
  return withPgTenant(pool!, tenantId, async (client) => {
    const { rows } = await client.query<{
      staff_id: string;
      payable_days: string;
      gross_cents: string;
      deductions_cents: string;
      net_cents: string;
      days_present: number;
    }>(
      `SELECT staff_id::text, payable_days::text, gross_cents::text, deductions_cents::text,
              net_cents::text, days_present
         FROM staff_payroll_lines WHERE tenant_id = $1 AND run_id = $2 ORDER BY staff_id`,
      [tenantId, runId],
    );
    return rows;
  });
}

async function seedStaff(tenantId: string, n: number): Promise<string[]> {
  const ids = Array.from({ length: n }, () => randomUUID()).sort();
  await withPgTenant(pool!, tenantId, async (client) => {
    for (const id of ids) {
      await client.query(
        `INSERT INTO staff (id, tenant_id, first_name, last_name, date_of_birth, identity_number)
         VALUES ($1, $2, 'Line', 'Fixture', '1990-01-01', $3)`,
        [id, tenantId, `LN-${id.slice(0, 8)}`],
      );
    }
  });
  return ids;
}

describe.skipIf(!live)('AIT-T13-011 payroll lines persisted (live)', () => {
  afterAll(async () => {
    await closeSharedPgPools();
  });

  it('posting a run writes one line per register row', async () => {
    const tenantId = randomUUID();
    await ensurePgTestTenant(pool!, tenantId);
    const [a, b] = await seedStaff(tenantId, 2);
    const store = new PgStaffHrStore(pool!);
    const run = record(tenantId, '2026-08', [
      { staffId: a!, grossCents: 3_000_000, deductionsCents: 100_000 },
      { staffId: b!, grossCents: 2_000_000, deductionsCents: 0 },
    ]);
    await store.savePayrollExport(run);
    expect(await linesOf(tenantId, run.runId)).toEqual([
      {
        staff_id: a,
        payable_days: '29.5',
        gross_cents: '3000000',
        deductions_cents: '100000',
        net_cents: '2900000',
        days_present: 20,
      },
      {
        staff_id: b,
        payable_days: '29.5',
        gross_cents: '2000000',
        deductions_cents: '0',
        net_cents: '2000000',
        days_present: 20,
      },
    ]);
  });

  it('a replacement run gets its own lines; the reversal writes none', async () => {
    const tenantId = randomUUID();
    await ensurePgTestTenant(pool!, tenantId);
    const [a] = await seedStaff(tenantId, 1);
    const store = new PgStaffHrStore(pool!);
    const first = record(tenantId, '2026-09', [
      { staffId: a!, grossCents: 1_000_000, deductionsCents: 0 },
    ]);
    await store.savePayrollExport(first);
    const second = record(tenantId, '2026-09', [
      { staffId: a!, grossCents: 1_000_000, deductionsCents: 50_000 },
    ]);
    await store.reverseAndReplacePayrollExport(second);
    expect((await linesOf(tenantId, first.runId)).map((l) => l.net_cents)).toEqual(['1000000']);
    expect((await linesOf(tenantId, second.runId)).map((l) => l.net_cents)).toEqual(['950000']);
    const reversalLines = await withPgTenant(pool!, tenantId, async (client) => {
      const { rows } = await client.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM staff_payroll_lines l
           JOIN staff_payroll_runs r ON r.id = l.run_id AND r.tenant_id = l.tenant_id
          WHERE r.tenant_id = $1 AND r.status = 'reversal'`,
        [tenantId],
      );
      return rows[0]!.n;
    });
    expect(reversalLines).toBe('0');
  });
});
