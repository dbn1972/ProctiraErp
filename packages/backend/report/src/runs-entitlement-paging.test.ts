/**
 * PRC-L143: GET /reports/runs pages with the PRC-C009 entitlement filter applied before
 * LIMIT and COUNT. A caller entitled to 2 of 5 runs gets totalItems=2 and no page ever
 * carries a hidden run, for every page size. Without paging parameters the frozen
 * `{ data }` list is unchanged.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { InMemoryReportBlobStore } from './blob-store.js';
import { reportCataloguePlugin } from './catalogue-plugin.js';
import { InMemoryReportStore } from './report-store.js';

const TENANT = '00000000-0000-4000-8000-0000000001b4';
const apps: FastifyInstance[] = [];

afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

/** Five runs: two fee_dues (finance-entitled), three exam_results (not). */
async function seed(store: InMemoryReportStore) {
  const keys = ['exam_results', 'fee_dues', 'exam_results', 'fee_dues', 'exam_results'] as const;
  const base = new Date('2026-03-01T08:00:00.000Z').getTime();
  for (const [i, reportKey] of keys.entries()) {
    await store.insertRun({
      id: uuid(300 + i),
      tenantId: TENANT,
      scheduleId: null,
      artifactId: null,
      reportKey,
      format: 'csv',
      source: 'manual',
      status: 'failed',
      sha256: null,
      objectKey: null,
      sizeBytes: null,
      error: 'x',
      createdAt: new Date(base + i * 1000),
      completedAt: null,
    });
  }
}

async function buildApp(store: InMemoryReportStore, roleId: string) {
  const app = Fastify();
  apps.push(app);
  app.decorateRequest('user', undefined);
  app.addHook('onRequest', async (request) => {
    (request as typeof request & { user: unknown }).user = {
      sub: `${roleId}-1`,
      tenantId: TENANT,
      roles: [{ roleId, roleName: roleId }],
    };
  });
  await app.register(reportCataloguePlugin, {
    store,
    blobStore: new InMemoryReportBlobStore(),
    disableScheduler: true,
  });
  await app.ready();
  return app;
}

type RunsBody = {
  data: Array<{ id: string; reportKey?: string; templateId?: string }>;
  meta?: { page: number; pageSize: number; totalItems: number; totalPages: number };
};

describe('PRC-L143 GET /reports/runs entitlement-safe paging', () => {
  it('counts and pages only entitled runs, for every page size', async () => {
    const store = new InMemoryReportStore();
    await seed(store);
    const app = await buildApp(store, 'bursar');
    const entitled = new Set([uuid(301), uuid(303)]);
    for (let pageSize = 1; pageSize <= 5; pageSize += 1) {
      const seen: string[] = [];
      for (let page = 1; page <= 5; page += 1) {
        const res = await app.inject({
          method: 'GET',
          url: `/reports/runs?page=${page}&pageSize=${pageSize}`,
        });
        expect(res.statusCode).toBe(200);
        const body = res.json() as RunsBody;
        expect(body.meta?.totalItems, `pageSize ${pageSize}`).toBe(2);
        expect(body.meta?.totalPages).toBe(Math.ceil(2 / pageSize));
        // A page is full unless it is the last one: hidden runs never take a slot.
        const expected = Math.max(0, Math.min(pageSize, 2 - (page - 1) * pageSize));
        expect(body.data, `page ${page} pageSize ${pageSize}`).toHaveLength(expected);
        seen.push(...body.data.map((run) => run.id));
      }
      expect(new Set(seen)).toEqual(entitled);
    }
  });

  it('keeps the unpaged list shape and the same entitled rows', async () => {
    const store = new InMemoryReportStore();
    await seed(store);
    const app = await buildApp(store, 'bursar');
    const res = await app.inject({ method: 'GET', url: '/reports/runs' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as RunsBody;
    expect(Object.keys(body)).toEqual(['data']);
    expect(body.data.map((run) => run.id).sort()).toEqual([uuid(301), uuid(303)]);
  });

  it('a manager pages over every run', async () => {
    const store = new InMemoryReportStore();
    await seed(store);
    const app = await buildApp(store, 'principal');
    const res = await app.inject({ method: 'GET', url: '/reports/runs?pageSize=2' });
    const body = res.json() as RunsBody;
    expect(body.meta?.totalItems).toBe(5);
    expect(body.data).toHaveLength(2);
  });

  it('rejects pageSize above 100', async () => {
    const store = new InMemoryReportStore();
    const app = await buildApp(store, 'principal');
    const res = await app.inject({ method: 'GET', url: '/reports/runs?pageSize=101' });
    expect(res.statusCode).toBe(400);
  });
});
