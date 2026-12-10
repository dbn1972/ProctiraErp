/**
 * AIT-T02-001, 002, 004, 005, 006 (PRC-M283 follow-up) — the academic-period
 * and academic-calendar routes validate their path ids before the service runs.
 * PRC-M283 only covered the grade / class / subject routes; these handlers
 * passed the raw `:id` to Prisma, so a non-UUID id raised "Error creating
 * UUID" and the client got a 500 instead of a 400.
 *
 * Without the route-level validation each case calls the (spied) service.
 */
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAcademicCalendarRoutes } from '../academic-calendar/routes.js';
import { registerAcademicPeriodRoutes } from './academic-period-routes.js';

const TENANT_ID = randomUUID();
const BAD_IDS = ['1', 'not-a-uuid', "1' OR '1'='1"];

async function makeApp(register: (app: FastifyInstance) => Promise<void>) {
  const app = Fastify();
  app.decorateRequest('tenantId', '');
  app.addHook('onRequest', async (request) => {
    (request as unknown as { tenantId: string }).tenantId = TENANT_ID;
    (request as unknown as { user: { sub: string } }).user = { sub: 'user-1' };
  });
  await register(app);
  await app.ready();
  return app;
}

describe('academic-period routes reject a non-UUID :id with 400 (AIT-T02-001, 004)', () => {
  let app: FastifyInstance;
  const service = {
    getById: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    validateActivePeriod: vi.fn(),
  };
  beforeEach(async () => {
    vi.clearAllMocks();
    app = await makeApp((a) => registerAcademicPeriodRoutes(a, { service: service as never }));
  });
  afterEach(async () => {
    await app.close();
  });

  const cases = [
    { method: 'GET', path: '', spy: 'getById' },
    { method: 'PUT', path: '', spy: 'update', payload: { name: 'X' } },
    { method: 'DELETE', path: '', spy: 'delete' },
    { method: 'POST', path: '/validate-active', spy: 'validateActivePeriod', payload: {} },
  ] as const;

  for (const c of cases) {
    for (const bad of BAD_IDS) {
      it(`${c.method} /academic-periods/:id${c.path} with id ${JSON.stringify(bad)}`, async () => {
        const res = await app.inject({
          method: c.method,
          url: `/academic-periods/${encodeURIComponent(bad)}${c.path}`,
          ...('payload' in c ? { payload: c.payload } : {}),
        });
        expect(res.statusCode).toBe(400);
        expect(res.json().code).toBe('VALIDATION_ERROR');
        expect(service[c.spy]).not.toHaveBeenCalled();
      });
    }
  }

  it('still reaches the service for a valid UUID', async () => {
    const id = randomUUID();
    const now = new Date();
    service.getById.mockResolvedValueOnce({
      id,
      tenantId: TENANT_ID,
      name: 'AY',
      code: 'AY',
      startDate: now,
      endDate: now,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    });
    const res = await app.inject({ method: 'GET', url: `/academic-periods/${id}` });
    expect(res.statusCode).toBe(200);
    expect(service.getById).toHaveBeenCalledWith(TENANT_ID, id);
  });
});

describe('POST /academic-periods validates its body (AIT-T09-006, PRC-M283 follow-up)', () => {
  let app: FastifyInstance;
  const service = { create: vi.fn() };
  beforeEach(async () => {
    vi.clearAllMocks();
    app = await makeApp((a) => registerAcademicPeriodRoutes(a, { service: service as never }));
  });
  afterEach(async () => {
    await app.close();
  });
  const valid = {
    name: 'AY 2026-27',
    code: 'AY2627',
    startDate: '2026-04-01',
    endDate: '2027-03-31',
  };
  const bad: Array<[string, Record<string, unknown>]> = [
    ['no dates', { name: 'AY', code: 'AY' }],
    ['no endDate', { ...valid, endDate: undefined }],
    ['an injection string as startDate', { ...valid, startDate: "' OR '1'='1" }],
    ['a NoSQL operator as a date', { ...valid, startDate: { $gt: '' } }],
    ['a datetime instead of a date', { ...valid, endDate: '2027-03-31T00:00:00Z' }],
    ['an empty name', { ...valid, name: '' }],
    ['a non-UUID parentId', { ...valid, kind: 'term', parentId: 'x' }],
  ];
  for (const [label, payload] of bad) {
    it(`answers 400 for ${label} without calling the service`, async () => {
      const res = await app.inject({ method: 'POST', url: '/academic-periods', payload });
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe('VALIDATION_ERROR');
      expect(service.create).not.toHaveBeenCalled();
    });
  }
  it('passes a valid body to the service', async () => {
    const now = new Date();
    service.create.mockResolvedValueOnce({
      id: randomUUID(),
      tenantId: TENANT_ID,
      ...valid,
      startDate: new Date('2026-04-01'),
      endDate: new Date('2027-03-31'),
      status: 'active',
      createdAt: now,
      updatedAt: now,
    });
    const res = await app.inject({ method: 'POST', url: '/academic-periods', payload: valid });
    expect(res.statusCode).toBe(201);
    expect(service.create).toHaveBeenCalledWith(TENANT_ID, expect.objectContaining(valid));
  });
});
describe('academic-calendar routes reject a non-UUID path id with 400 (AIT-T02-002, 005, 006)', () => {
  let app: FastifyInstance;
  const service = {
    listEvents: vi.fn(),
    addEvent: vi.fn(),
    removeEvent: vi.fn(),
    rollover: vi.fn(),
  };
  beforeEach(async () => {
    vi.clearAllMocks();
    app = await makeApp((a) => registerAcademicCalendarRoutes(a, { service: service as never }));
  });
  afterEach(async () => {
    await app.close();
  });

  const event = {
    kind: 'holiday',
    name: 'Holiday',
    startDate: '2026-08-15',
    endDate: '2026-08-15',
  };
  const OTHER_ID = randomUUID();
  const cases = [
    { method: 'GET', path: (id: string) => `/academic-periods/${id}/calendar`, spy: 'listEvents' },
    {
      method: 'POST',
      path: (id: string) => `/academic-periods/${id}/calendar`,
      spy: 'addEvent',
      payload: event,
    },
    {
      method: 'DELETE',
      path: (id: string) => `/academic-periods/${id}/calendar/${OTHER_ID}`,
      spy: 'removeEvent',
    },
    {
      method: 'DELETE',
      path: (id: string) => `/academic-periods/${OTHER_ID}/calendar/${id}`,
      spy: 'removeEvent',
      label: ':eventId',
    },
    {
      method: 'POST',
      path: (id: string) => `/academic-periods/${id}/rollover`,
      spy: 'rollover',
      payload: { targetPeriodId: OTHER_ID, dryRun: true },
    },
  ] as const;

  for (const c of cases) {
    for (const bad of BAD_IDS) {
      const label = 'label' in c ? c.label : ':id';
      it(`${c.method} ${c.path(label).replace(OTHER_ID, ':uuid')} with ${label} ${JSON.stringify(bad)}`, async () => {
        const res = await app.inject({
          method: c.method,
          url: c.path(encodeURIComponent(bad)),
          ...('payload' in c ? { payload: c.payload } : {}),
        });
        expect(res.statusCode).toBe(400);
        expect(res.json().code).toBe('VALIDATION_ERROR');
        expect(service[c.spy]).not.toHaveBeenCalled();
      });
    }
  }

  it('still reaches the service for a valid UUID', async () => {
    const id = randomUUID();
    service.listEvents.mockResolvedValueOnce([]);
    const res = await app.inject({ method: 'GET', url: `/academic-periods/${id}/calendar` });
    expect(res.statusCode).toBe(200);
    expect(service.listEvents).toHaveBeenCalledWith(TENANT_ID, id);
  });
});
