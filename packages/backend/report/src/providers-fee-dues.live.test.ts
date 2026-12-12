/**
 * AIT-T13-004 — the catalogue fee_dues report against the real migrated schema.
 *
 * Before: each open/overdue invoice was listed at its face amount, so a
 * part-paid invoice was overstated and a fully paid one still showed its face.
 * After: the amount is the outstanding balance (PRC-M249: face − succeeded
 * payments), fully paid invoices are left out, and the total equals
 * Σ openCents of GET /fees/reports/dues. Skipped without DATABASE_URL.
 */
import { randomUUID } from 'node:crypto';

import { getSharedPgPool, withPgTenant } from '@proctira/database';
import { ensurePgTestStudent, ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import { describe, expect, it } from 'vitest';

import { fetchCatalogueTable } from './providers.js';

const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'providers-fee-dues.live.test' });
const pool = DATABASE_URL ? getSharedPgPool(DATABASE_URL) : null;
const live = Boolean(DATABASE_URL) && pool !== null;

describe.skipIf(!live)('AIT-T13-004 fee_dues reports the outstanding amount (live)', () => {
  it('part-paid invoices show face − succeeded payments; fully paid and settled ones are absent', async () => {
    const tenantId = randomUUID();
    const studentId = randomUUID();
    await ensurePgTestTenant(pool!, tenantId);
    await ensurePgTestStudent(pool!, tenantId, studentId);
    const invoices = [
      { title: 'unpaid', status: 'open', face: 50_000, payments: [] as [number, string][] },
      {
        title: 'part-paid',
        status: 'open',
        face: 100_000,
        payments: [
          [40_000, 'succeeded'],
          [30_000, 'failed'],
        ] as [number, string][],
      },
      {
        title: 'part-paid-overdue',
        status: 'overdue',
        face: 25_000,
        payments: [[10_000, 'succeeded']] as [number, string][],
      },
      {
        title: 'fully-paid-still-open',
        status: 'open',
        face: 20_000,
        payments: [[20_000, 'succeeded']] as [number, string][],
      },
      { title: 'settled', status: 'paid', face: 30_000, payments: [] as [number, string][] },
    ];
    await withPgTenant(pool!, tenantId, async (client) => {
      for (const inv of invoices) {
        const invoiceId = randomUUID();
        await client.query(
          `INSERT INTO parent_fee_invoices (
             id, tenant_id, student_id, title, description, amount_cents, currency, status
           ) VALUES ($1, $2, $3, $4, '', $5, 'INR', $6)`,
          [invoiceId, tenantId, studentId, inv.title, inv.face, inv.status],
        );
        for (const [amount, status] of inv.payments) {
          await client.query(
            `INSERT INTO parent_fee_payments (id, invoice_id, tenant_id, payer_user_id, amount_cents, method, status)
             VALUES ($1, $2, $3, 'payer', $4, 'cash', $5)`,
            [randomUUID(), invoiceId, tenantId, amount, status],
          );
        }
      }
    });

    const table = await fetchCatalogueTable(tenantId, 'fee_dues');
    const byTitle = Object.fromEntries(table.rows.map((r) => [r.title, r.amountCents]));
    expect(byTitle).toEqual({ unpaid: 50_000, 'part-paid': 60_000, 'part-paid-overdue': 15_000 });
    expect(table.rows.every((r) => r.tenantId === tenantId && r.studentId === studentId)).toBe(
      true,
    );
  });
});
