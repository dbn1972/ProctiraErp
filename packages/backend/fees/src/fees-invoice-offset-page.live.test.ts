/**
 * PRT-T01-2 live Postgres proof (runtime role proctira_app, FORCE RLS): the
 * page/pageSize invoice list is one LIMIT/OFFSET page plus a filtered count,
 * newest first, scoped to the tenant. Skips without DATABASE_URL.
 */
import { randomUUID } from 'node:crypto';
import { ensurePgTestStudent } from '@proctira/database/test-fixtures';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import { describe, expect, it } from 'vitest';
import { FeesService } from './fees-service.js';
import { SandboxPaymentAdapter } from './payment-adapter.js';
import { getSharedFeesPool, PgFeesRepository } from './pg-fees-repository.js';
const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'fees-invoice-offset-page.live.test' });
const pool = getSharedFeesPool();
const live = Boolean(DATABASE_URL) && pool !== null;
describe.skipIf(!live)('PRT-T01-2 invoice offset page (live)', () => {
  it('pages and counts in SQL, filters status, and stays in the tenant', async () => {
    const tenantId = randomUUID();
    const otherTenant = randomUUID();
    const studentId = randomUUID();
    const otherStudent = randomUUID();
    await ensurePgTestStudent(pool!, tenantId, studentId);
    await ensurePgTestStudent(pool!, otherTenant, otherStudent);
    const repo = new PgFeesRepository(pool!);
    const service = new FeesService(repo, new SandboxPaymentAdapter());
    const ids: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const inv = await service.createInvoice(tenantId, 'bursar', {
        studentId,
        title: `Invoice ${i}`,
        amountCents: 1_000 + i,
      } as never);
      ids.push(inv.id);
      if (i % 4 === 0) await service.voidInvoice(tenantId, inv.id, { actorId: 'bursar' });
    }
    await service.createInvoice(otherTenant, 'bursar', {
      studentId: otherStudent,
      title: 'Other tenant',
      amountCents: 5,
    } as never);
    const full = await repo.listInvoicesForTenant(tenantId);
    const order = [...full]
      .sort(
        (a, b) =>
          b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
      )
      .map((i) => i.id);
    const p1 = await repo.listInvoicesOffsetPage(tenantId, { limit: 5, offset: 0 });
    const p3 = await repo.listInvoicesOffsetPage(tenantId, { limit: 5, offset: 10 });
    expect(p1.totalItems).toBe(12);
    expect(p1.data.map((i) => i.id)).toEqual(order.slice(0, 5));
    expect(p3.data.map((i) => i.id)).toEqual(order.slice(10, 12));
    const open = await repo.listInvoicesOffsetPage(tenantId, {
      limit: 100,
      offset: 0,
      status: 'open',
    });
    expect(open.totalItems).toBe(9);
    expect(open.data.every((i) => i.status === 'open' && i.tenantId === tenantId)).toBe(true);
    const beyond = await repo.listInvoicesOffsetPage(tenantId, {
      limit: 5,
      offset: Number.MAX_SAFE_INTEGER,
    });
    expect(beyond).toEqual({ data: [], totalItems: 12 });
  });
});
