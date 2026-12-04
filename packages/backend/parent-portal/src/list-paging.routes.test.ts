/**
 * PRC-M536: parent-portal lists are paged additively (topic 11). `page`/`pageSize`
 * return one page with totals; without them the frozen `{ data }` shape still carries
 * every row, so the unpaged web and mobile consumers are not truncated.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { EmptyAcademicVisibilityStore } from './academic-visibility.js';
import { InMemoryParentPortalRepository } from './in-memory-repository.js';
import { parentPortalPlugin } from './parent-portal-plugin.js';

const TENANT_A = '00000000-0000-4000-8000-000000000001';
const STUDENT_ID = '00000000-0000-4000-8000-000000000099';
const PARENT_USER = '00000000-0000-4000-8000-000000000021';
const HOUSEHOLD_H1 = '00000000-0000-4000-8000-000000000101';

interface Principal {
  sub: string;
  email?: string;
  roles: Array<{ roleId: string; roleName: string; areaId: string | null }>;
}

function createApp(repository: InMemoryParentPortalRepository): FastifyInstance {
  const app = Fastify({ logger: false });
  app.decorateRequest('tenantId', '');
  app.decorateRequest('user', null as unknown as Principal);
  app.addHook('onRequest', async (request) => {
    const tenant = request.headers['x-tenant-id'];
    (request as unknown as { tenantId: string }).tenantId =
      typeof tenant === 'string' ? tenant : TENANT_A;
    const principal = request.headers['x-test-principal'];
    (request as unknown as { user: Principal | null }).user =
      typeof principal === 'string' ? (JSON.parse(principal) as Principal) : null;
  });
  return app;
}

function as(principal: Principal, tenantId = TENANT_A) {
  return {
    'x-tenant-id': tenantId,
    'x-test-principal': JSON.stringify(principal),
  };
}

const parent: Principal = {
  sub: PARENT_USER,
  email: 'parent@tenant.test',
  roles: [{ roleId: 'parent', roleName: 'Parent', areaId: null }],
};

const teacher: Principal = {
  sub: '00000000-0000-4000-8000-0000000000e1',
  email: 'teacher@tenant.test',
  roles: [{ roleId: 'teacher', roleName: 'Teacher', areaId: null }],
};

async function provisionLinkedParent(repository: InMemoryParentPortalRepository): Promise<void> {
  const now = new Date();
  await repository.createHousehold({
    id: HOUSEHOLD_H1,
    tenantId: TENANT_A,
    label: 'Demo household',
    status: 'active',
  });
  await repository.addHouseholdMember({
    id: '00000000-0000-4000-8000-000000000111',
    tenantId: TENANT_A,
    householdId: HOUSEHOLD_H1,
    parentUserId: PARENT_USER,
    role: 'primary',
    status: 'active',
  });
  await repository.assignStudentCustody({
    id: '00000000-0000-4000-8000-000000000121',
    tenantId: TENANT_A,
    studentId: STUDENT_ID,
    householdId: HOUSEHOLD_H1,
    custodyType: 'sole',
    status: 'active',
    effectiveFrom: now,
  });
  await repository.createChildLink({
    id: '00000000-0000-4000-8000-000000000131',
    tenantId: TENANT_A,
    parentUserId: PARENT_USER,
    studentId: STUDENT_ID,
    relationship: 'guardian',
    status: 'active',
    isPrimary: true,
    canConsentMedical: true,
    canViewFees: true,
    householdId: HOUSEHOLD_H1,
  });
}

const bursar: Principal = {
  sub: '00000000-0000-4000-8000-0000000000f1',
  roles: [{ roleId: 'bursar', roleName: 'Bursar', areaId: null }],
};

describe('parent-portal opt-in list paging (PRC-M536)', () => {
  let app: FastifyInstance;
  let repository: InMemoryParentPortalRepository;

  beforeEach(async () => {
    repository = new InMemoryParentPortalRepository();
    app = createApp(repository);
    await app.register(parentPortalPlugin, {
      repository,
      academicStore: new EmptyAcademicVisibilityStore(),
    });
    await app.ready();
    await provisionLinkedParent(repository);
    for (const subject of ['One', 'Two', 'Three']) {
      const res = await app.inject({
        method: 'POST',
        url: '/parent-portal/messages/threads',
        headers: as(parent),
        payload: { studentId: STUDENT_ID, subject, body: 'Hello' },
      });
      expect(res.statusCode).toBe(201);
    }
    for (const code of ['P1', 'P2', 'P3']) {
      await repository.createFeePlan({
        id: crypto.randomUUID(),
        tenantId: TENANT_A,
        code,
        name: `Plan ${code}`,
        description: '',
        amountCents: 1000,
        currency: 'INR',
        frequency: 'year',
        status: 'active',
        createdBy: null,
      });
    }
  });

  afterEach(async () => {
    await app.close();
  });

  it('threads: unpaged keeps every row in the frozen { data } shape', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/parent-portal/messages/threads',
      headers: as(parent),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: unknown[]; meta?: unknown };
    expect(Object.keys(body)).toEqual(['data']);
    expect(body.data).toHaveLength(3);
  });

  it('threads: page/pageSize return one page with totals', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/parent-portal/messages/threads?page=2&pageSize=2',
      headers: as(parent),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: unknown[]; meta: unknown };
    expect(body.data).toHaveLength(1);
    expect(body.meta).toEqual({ page: 2, pageSize: 2, totalItems: 3, totalPages: 2 });
  });

  it('fee plans: staff list pages on request', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/parent-portal/fees/plans?pageSize=2',
      headers: as(bursar),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: unknown[]; meta: { totalItems: number } };
    expect(body.data).toHaveLength(2);
    expect(body.meta.totalItems).toBe(3);
  });

  it('rejects pageSize above 100 instead of silently ignoring it', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/parent-portal/messages/threads?pageSize=101',
      headers: as(parent),
    });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { code: string }).code).toBe('VALIDATION_ERROR');
  });
});
