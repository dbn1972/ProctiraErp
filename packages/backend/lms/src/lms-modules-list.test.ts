/**
 * PRC-L330: GET /lms/modules reads every listed module's items in one batched query
 * (no findModule + listModuleItems round trip per module), and pages only on request;
 * an unpaged request keeps the frozen { data } shape.
 */
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { InMemoryLmsRepository } from './in-memory-repository.js';
import { lmsPlugin } from './lms-plugin.js';

const TENANT_A = randomUUID();
const TENANT_B = randomUUID();
const BOARD = randomUUID();
const SCHOOL_1 = randomUUID();
const SCHOOL_2 = randomUUID();
const STUDENT = randomUUID();
const OTHER_STUDENT = randomUUID();

interface Principal {
  sub: string;
  roles: Array<{ roleId: string; roleName: string; areaId: string }>;
  institutions: string[];
}

const boardAdmin: Principal = {
  sub: randomUUID(),
  roles: [{ roleId: 'admin', roleName: 'Admin', areaId: 'root' }],
  institutions: [],
};
const teacherSchool1: Principal = {
  sub: randomUUID(),
  roles: [{ roleId: 'teacher', roleName: 'Teacher', areaId: 'root' }],
  institutions: [SCHOOL_1],
};
const teacherSchool2: Principal = {
  sub: randomUUID(),
  roles: [{ roleId: 'teacher', roleName: 'Teacher', areaId: 'root' }],
  institutions: [SCHOOL_2],
};
const student: Principal = {
  sub: STUDENT,
  roles: [{ roleId: 'student', roleName: 'Student', areaId: 'root' }],
  institutions: [SCHOOL_1],
};

function createApp(): FastifyInstance {
  const app = Fastify({ logger: false });
  app.decorateRequest('tenantId', '');
  app.decorateRequest('user', null as unknown as Principal);
  app.addHook('onRequest', async (request) => {
    const tenant = request.headers['x-tenant-id'];
    (request as unknown as { tenantId: string }).tenantId =
      typeof tenant === 'string' ? tenant : TENANT_A;
    const principal = request.headers['x-test-principal'];
    (request as unknown as { user: Principal | null }).user =
      typeof principal === 'string'
        ? (JSON.parse(principal) as Principal)
        : {
            sub: 'teacher-default',
            roles: [{ roleId: 'teacher', roleName: 'Teacher', areaId: 'root' }],
            institutions: [SCHOOL_1],
          };
  });
  return app;
}

function as(principal: Principal, tenantId = TENANT_A) {
  return {
    'x-tenant-id': tenantId,
    'x-test-principal': JSON.stringify(principal),
  };
}

describe('LMS modules list (PRC-L330)', () => {
  let app: FastifyInstance;
  let repository: InMemoryLmsRepository;

  beforeEach(async () => {
    repository = new InMemoryLmsRepository();
    app = createApp();
    await app.register(lmsPlugin, { repository });
    await app.ready();
    for (const [i, published] of [
      [0, true],
      [1, true],
      [2, false],
    ] as const) {
      const mod = await app.inject({
        method: 'POST',
        url: '/lms/modules',
        headers: as(teacherSchool1),
        payload: { title: `Module ${i}`, institutionId: SCHOOL_1, position: i, published },
      });
      expect(mod.statusCode).toBe(201);
      const { id } = mod.json() as { id: string };
      for (const position of [0, 1]) {
        const item = await app.inject({
          method: 'POST',
          url: `/lms/modules/${id}/items`,
          headers: as(teacherSchool1),
          payload: { itemType: 'url', title: `Item ${i}.${position}`, position },
        });
        expect(item.statusCode).toBe(201);
      }
    }
  });

  afterEach(async () => {
    await app.close();
  });

  it('attaches items with one batched read and no per-module lookups', async () => {
    const perModule = vi.spyOn(repository, 'listModuleItems');
    const findModule = vi.spyOn(repository, 'findModule');
    const batched = vi.spyOn(repository, 'listModuleItemsForModules');
    const res = await app.inject({
      method: 'GET',
      url: '/lms/modules',
      headers: as(teacherSchool1),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: Array<{ title: string; items: Array<{ title: string }> }> };
    expect(Object.keys(body)).toEqual(['data']);
    expect(body.data.map((m) => m.title)).toEqual(['Module 0', 'Module 1', 'Module 2']);
    expect(body.data[1]!.items.map((i) => i.title)).toEqual(['Item 1.0', 'Item 1.1']);
    expect(batched).toHaveBeenCalledTimes(1);
    expect(perModule).not.toHaveBeenCalled();
    expect(findModule).not.toHaveBeenCalled();
  });

  it('a learner still sees only published modules and their items', async () => {
    const res = await app.inject({ method: 'GET', url: '/lms/modules', headers: as(student) });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: Array<{ title: string; items: unknown[] }> };
    expect(body.data.map((m) => m.title)).toEqual(['Module 0', 'Module 1']);
    expect(body.data.every((m) => m.items.length === 2)).toBe(true);
  });

  it('another school cannot see school-1 modules', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/lms/modules',
      headers: as(teacherSchool2),
    });
    expect((res.json() as { data: unknown[] }).data).toEqual([]);
  });

  it('pages on request and reports totals', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/lms/modules?page=2&pageSize=2',
      headers: as(teacherSchool1),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: Array<{ title: string }>; meta: unknown };
    expect(body.data.map((m) => m.title)).toEqual(['Module 2']);
    expect(body.meta).toEqual({ page: 2, pageSize: 2, totalItems: 3, totalPages: 2 });
  });

  it('rejects pageSize above 100', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/lms/modules?pageSize=101',
      headers: as(teacherSchool1),
    });
    expect(res.statusCode).toBe(400);
  });
});
