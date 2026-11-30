/**
 * PRC-M129: GET /gradebook/transcripts and /gradebook/report-cards page on request;
 * without page/pageSize both keep the frozen { data } shape.
 */
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { InMemoryGradebookExtrasStore } from './extras-store.js';
import { gradebookPlugin } from './gradebook-plugin.js';
import { GradebookService } from './gradebook-service.js';
import { InMemoryGradebookRepository } from './in-memory-repository.js';

const TENANT = '11111111-1111-4111-8111-111111111111';

describe('gradebook records lists opt-in paging (PRC-M129)', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    const rows = Array.from({ length: 3 }, (_, i) => ({ id: `row-${i}` }));
    vi.spyOn(GradebookService.prototype, 'listTranscripts').mockResolvedValue(rows as never);
    vi.spyOn(GradebookService.prototype, 'listReportCardJobs').mockResolvedValue(rows as never);
    app = Fastify({ logger: false });
    app.addHook('onRequest', async (request) => {
      (
        request as FastifyRequest & { user: { tenantId: string; id: string; roles: string[] } }
      ).user = { tenantId: TENANT, id: 'actor-1', roles: ['admin'] };
    });
    await app.register(gradebookPlugin, {
      repository: new InMemoryGradebookRepository(),
      extras: new InMemoryGradebookExtrasStore(),
      prefix: '/gradebook',
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    vi.restoreAllMocks();
  });

  for (const url of ['/gradebook/transcripts', '/gradebook/report-cards']) {
    it(`${url}: unpaged keeps { data } with every row`, async () => {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { data: unknown[] };
      expect(Object.keys(body)).toEqual(['data']);
      expect(body.data).toHaveLength(3);
    });

    it(`${url}: page/pageSize return one page with totals`, async () => {
      const res = await app.inject({ method: 'GET', url: `${url}?page=2&pageSize=2` });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { data: unknown[]; meta: unknown };
      expect(body.data).toEqual([{ id: 'row-2' }]);
      expect(body.meta).toEqual({ page: 2, pageSize: 2, totalItems: 3, totalPages: 2 });
    });

    it(`${url}: rejects pageSize above 100`, async () => {
      const res = await app.inject({ method: 'GET', url: `${url}?pageSize=101` });
      expect(res.statusCode).toBe(400);
    });
  }
});
