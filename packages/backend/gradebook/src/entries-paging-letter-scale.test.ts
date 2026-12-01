/**
 * PRC-M515: input rules on grade entries.
 *
 *   • GET /entries pages only on request: `page`/`pageSize` return that page with
 *     `meta`; without them every entry comes back in the frozen `{ data }` shape (more
 *     entries than the default page size, so a silent default LIMIT would show).
 *   • A letter grade that is not a band on the tenant's grading scales is a 400 when
 *     the tenant has a scale; with no scale configured the free-text behaviour stays.
 *   • A non-UUID studentId is a 400, never a Postgres 22P02 -> 500.
 */
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { InMemoryGradebookExtrasStore } from './extras-store.js';
import { gradebookPlugin } from './gradebook-plugin.js';
import { InMemoryGradebookRepository } from './in-memory-repository.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const BOARD = '22222222-2222-4222-8222-222222222222';
const STUDENT = '33333333-3333-4333-8333-333333333333';
const SECTION = '44444444-4444-4444-8444-444444444444';
const ENTRY_COUNT = 25;

function seedScale(repo: InMemoryGradebookRepository) {
  repo.seedScale({
    id: '55555555-5555-4555-8555-555555555555',
    tenantId: TENANT,
    boardId: BOARD,
    code: 'CBSE-9PT',
    name: 'CBSE 9-point',
    scaleType: 'PERCENT_BAND',
    isDefault: true,
    bands: [
      { label: 'A1', minPercent: 91, maxPercent: 100, gradePoints: 10 },
      { label: 'A2', minPercent: 81, maxPercent: 90.99, gradePoints: 9 },
      { label: 'E', minPercent: 0, maxPercent: 80.99, gradePoints: 0 },
    ],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
}

async function buildApp(repo: InMemoryGradebookRepository): Promise<FastifyInstance> {
  repo.seedSection({
    id: SECTION,
    tenantId: TENANT,
    institutionId: '66666666-6666-4666-8666-666666666666',
    academicPeriodId: '77777777-7777-4777-8777-777777777777',
    code: '10-A',
    name: 'Class 10-A',
    status: 'PUBLISHED',
  });
  repo.seedSectionEnrollment({ tenantId: TENANT, sectionId: SECTION, studentId: STUDENT });
  const app = Fastify({ logger: false });
  app.addHook('onRequest', async (request) => {
    (request as FastifyRequest & { user: { tenantId: string; id: string; roles: string[] } }).user =
      { tenantId: TENANT, id: 'actor-1', roles: ['admin'] };
  });
  await app.register(gradebookPlugin, {
    repository: repo,
    extras: new InMemoryGradebookExtrasStore(),
    prefix: '/gradebook',
  });
  await app.ready();
  return app;
}

function putEntry(app: FastifyInstance, payload: Record<string, unknown>) {
  return app.inject({
    method: 'PUT',
    url: '/gradebook/entries',
    payload: { sectionId: SECTION, studentId: STUDENT, ...payload },
  });
}

describe('PRC-M515 grade entry input rules', () => {
  let app: FastifyInstance;
  let repo: InMemoryGradebookRepository;

  beforeEach(async () => {
    repo = new InMemoryGradebookRepository();
    app = await buildApp(repo);
  });

  afterEach(async () => {
    await app.close();
  });

  describe('GET /entries paging is opt-in', () => {
    beforeEach(async () => {
      for (let i = 0; i < ENTRY_COUNT; i += 1) {
        const res = await putEntry(app, { assessmentCode: `T${i}`, numericScore: 50 });
        expect(res.statusCode).toBe(200);
      }
    });

    it('returns every entry in the frozen { data } shape without paging parameters', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/gradebook/entries?studentId=${STUDENT}`,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { data: unknown[] };
      expect(Object.keys(body)).toEqual(['data']);
      expect(body.data).toHaveLength(ENTRY_COUNT);
    });

    it('returns one page with totals when page/pageSize are sent', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/gradebook/entries?studentId=${STUDENT}&page=3&pageSize=10`,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { data: unknown[]; meta: unknown };
      expect(body.data).toHaveLength(5);
      expect(body.meta).toEqual({ page: 3, pageSize: 10, totalItems: 25, totalPages: 3 });
    });

    it('rejects pageSize above 100', async () => {
      const res = await app.inject({ method: 'GET', url: '/gradebook/entries?pageSize=101' });
      expect(res.statusCode).toBe(400);
    });
  });

  describe('letterGrade against the tenant grading scale', () => {
    it('rejects a letter that is not a band when the tenant has a scale', async () => {
      seedScale(repo);
      const res = await putEntry(app, { assessmentCode: 'MATH', letterGrade: 'ZZ' });
      expect(res.statusCode).toBe(400);
      expect((res.json() as { code: string }).code).toBe('VALIDATION_ERROR');
    });

    it('accepts a band label from the tenant scale', async () => {
      seedScale(repo);
      const res = await putEntry(app, { assessmentCode: 'MATH', letterGrade: 'A1' });
      expect(res.statusCode).toBe(200);
    });

    it('keeps free-text letters when the tenant has no scale', async () => {
      const res = await putEntry(app, { assessmentCode: 'MATH', letterGrade: 'ZZ' });
      expect(res.statusCode).toBe(200);
    });
  });

  it('a non-UUID studentId is a 400, not a 500', async () => {
    const res = await putEntry(app, { studentId: 'not-a-uuid', numericScore: 50 });
    expect(res.statusCode).toBe(400);
    const list = await app.inject({ method: 'GET', url: '/gradebook/entries?studentId=nope' });
    expect(list.statusCode).toBe(400);
  });
});
