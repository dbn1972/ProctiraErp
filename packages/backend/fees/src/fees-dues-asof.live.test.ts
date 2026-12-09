/**
 * AIT-T06-006 live Postgres proof (runtime role proctira_app): a dues report "as of" a
 * past instant reads the receivable from the ledger legs posted before it, so a later
 * payment or a later invoice does not change it. Before the fix duesReport subtracted
 * every succeeded payment and counted every current invoice. Skips without DATABASE_URL.
 */
import { randomUUID } from 'node:crypto';
import { ensurePgTestStudent } from '@proctira/database/test-fixtures';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import { describe, expect, it } from 'vitest';
import { FeesService } from './fees-service.js';
import { SandboxPaymentAdapter } from './payment-adapter.js';
import { getSharedFeesPool, PgFeesRepository } from './pg-fees-repository.js';

const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'fees-dues-asof.live.test' });
const pool = getSharedFeesPool();
const live = Boolean(DATABASE_URL) && pool !== null;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!live)('AIT-T06-006 dues report as of a past instant (live)', () => {
  it('ignores payments and invoices posted after asOf', async () => {
    const tenantId = randomUUID();
    const studentId = randomUUID();
    await ensurePgTestStudent(pool!, tenantId, studentId);
    const service = new FeesService(new PgFeesRepository(pool!), new SandboxPaymentAdapter());
    const first = await service.createInvoice(tenantId, 'bursar', {
      studentId,
      title: 'Term 1',
      amountCents: 300_000,
    } as never);
    await pause(20);
    const asOf = new Date();
    await pause(20);
    const before = await service.duesReport(tenantId, asOf);
    await service.recordPayment(tenantId, 'bursar', {
      invoiceId: first.id,
      method: 'cash',
      amountCents: 300_000,
      idempotencyKey: `pay-${first.id}`,
    });
    await service.createInvoice(tenantId, 'bursar', {
      studentId,
      title: 'Term 2',
      amountCents: 200_000,
    } as never);
    const after = await service.duesReport(tenantId, asOf);
    expect(after.byClass).toEqual(before.byClass);
    expect(after.byClass).toEqual([expect.objectContaining({ openCount: 1, openCents: 300_000 })]);
    // The live report (no asOf) sees the payment and the new invoice.
    const now = await service.duesReport(tenantId);
    expect(now.byClass).toEqual([expect.objectContaining({ openCount: 1, openCents: 200_000 })]);
  });
});
