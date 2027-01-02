/**
 * PRT-T01-2 — the staff invoice list with page/pageSize (the web list screen)
 * must read one page in SQL, not load every invoice of the tenant and page in
 * memory. At the T1 load lane's 4,000 invoices per tenant the list ran p50
 * 136 ms vs 20 ms for the indexed reads, and the cost grows every term.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type { FeeInvoiceEntity, FeesPageRequest } from './fees-repository.js';
import { feesPlugin } from './fees-plugin.js';
import { FeesService } from './fees-service.js';
import { InMemoryFeesRepository } from './in-memory-repository.js';
const TENANT_ID = '00000000-0000-4000-8000-000000000001';
function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}
/** Records which list methods the route uses. */
class RecordingFeesRepository extends InMemoryFeesRepository {
  fullListCalls = 0;
  pageCalls: Array<FeesPageRequest & { status?: string }> = [];
  override async listInvoicesForTenant(tenantId: string): Promise<FeeInvoiceEntity[]> {
    this.fullListCalls += 1;
    return super.listInvoicesForTenant(tenantId);
  }
  override async listInvoicesOffsetPage(
    tenantId: string,
    page: FeesPageRequest & { status?: string },
  ) {
    this.pageCalls.push(page);
    return super.listInvoicesOffsetPage(tenantId, page);
  }
}
async function build(repository: InMemoryFeesRepository): Promise<FastifyInstance> {
  const app = Fastify();
  app.decorateRequest('tenantId', '');
  app.addHook('onRequest', async (request) => {
    (request as { tenantId?: string }).tenantId = TENANT_ID;
    (request as { user?: unknown }).user = { sub: 'bursar-1', roles: ['bursar'] };
  });
  await app.register(feesPlugin, { repository, prefix: '/fees' });
  await app.ready();
  return app;
}
describe('PRT-T01-2 GET /fees/invoices?page&pageSize pages in the repository', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });
  it('asks the repository for one window and never loads the full tenant list', async () => {
    const repository = new RecordingFeesRepository();
    const service = new FeesService(repository);
    const created: string[] = [];
    for (let i = 0; i < 130; i += 1) {
      const inv = await service.createInvoice(TENANT_ID, 'staff', {
        studentId: uuid(i % 9),
        title: `Invoice ${i}`,
        amountCents: 100 + i,
      });
      created.push(inv.id);
      if (i % 3 === 0) await service.voidInvoice(TENANT_ID, inv.id, { actorId: 'staff' });
    }
    repository.fullListCalls = 0;
    app = await build(repository);
    const page2 = await app.inject({ method: 'GET', url: '/fees/invoices?page=2&pageSize=20' });
    expect(page2.statusCode).toBe(200);
    expect(page2.json().meta).toEqual({ page: 2, pageSize: 20, totalItems: 130, totalPages: 7 });
    expect(page2.json().data).toHaveLength(20);
    expect(page2.json().nextCursor).toBeNull();
    const page1 = await app.inject({ method: 'GET', url: '/fees/invoices?page=1&pageSize=20' });
    const ids1 = (page1.json().data as Array<{ id: string }>).map((r) => r.id);
    const ids2 = (page2.json().data as Array<{ id: string }>).map((r) => r.id);
    expect(ids1.filter((id) => ids2.includes(id))).toEqual([]);
    const open = await app.inject({
      method: 'GET',
      url: '/fees/invoices?page=1&pageSize=100&status=open',
    });
    const openRows = open.json().data as Array<{ status: string }>;
    expect(openRows.every((r) => r.status === 'open')).toBe(true);
    expect(open.json().meta).toMatchObject({ totalItems: 86, totalPages: 1 });
    const beyond = await app.inject({ method: 'GET', url: '/fees/invoices?page=9&pageSize=20' });
    expect(beyond.json().data).toEqual([]);
    expect(beyond.json().meta).toMatchObject({ page: 9, totalItems: 130 });
    expect(repository.fullListCalls).toBe(0);
    expect(repository.pageCalls).toEqual([
      { limit: 20, offset: 20 },
      { limit: 20, offset: 0 },
      { limit: 100, offset: 0, status: 'open' },
      { limit: 20, offset: 160 },
    ]);
  });
});
