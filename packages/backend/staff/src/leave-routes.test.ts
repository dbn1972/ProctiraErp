/**
 * Staff leave routes — JWT-only actor (G-102 / G-206).
 */
import { describe, expect, it, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';

import { InMemoryStaffLeaveRepository } from './in-memory-leave-repository.js';
import { InMemoryStaffRepository } from './in-memory-repository.js';
import { registerStaffLeaveRoutes } from './leave-routes.js';
import { StaffLeaveService } from './leave-service.js';
import { StaffService } from './staff-service.js';

const TENANT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const STAFF_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

describe('Staff leave routes JWT actor', () => {
  let app: FastifyInstance;
  let repo: InMemoryStaffLeaveRepository;

  beforeEach(async () => {
    app = Fastify();
    repo = new InMemoryStaffLeaveRepository();
    await repo.setBalance(TENANT_ID, STAFF_ID, 'annual', 10);
    const leaveService = new StaffLeaveService(repo);

    app.decorateRequest('tenantId', '');
    app.decorateRequest('user', undefined);
    app.addHook('onRequest', async (request) => {
      (request as FastifyRequest & { tenantId: string }).tenantId = TENANT_ID;
      (request as FastifyRequest & { user?: { sub?: string; roles?: string[] } }).user = {
        sub: 'jwt-actor-sub',
        roles: ['hr_officer'],
      };
    });

    await registerStaffLeaveRoutes(app, {
      leaveService,
      staffService: new StaffService(new InMemoryStaffRepository()),
    });
    await app.ready();
  });

  it('uses request.user.sub and ignores forged x-user-id header', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/staff/leaves',
      payload: {
        staffId: STAFF_ID,
        leaveType: 'annual',
        startDate: '2026-09-10',
        endDate: '2026-09-10',
      },
    });
    expect(created.statusCode).toBe(201);
    const leaveId = created.json().id as string;

    const decided = await app.inject({
      method: 'POST',
      url: `/staff/leaves/${leaveId}/decide`,
      headers: { 'x-user-id': 'forged-header-actor' },
      payload: { status: 'approved' },
    });
    expect(decided.statusCode).toBe(200);
    expect(decided.json().decidedBy).toBe('jwt-actor-sub');
    expect(decided.json().decidedBy).not.toBe('forged-header-actor');
  });

  it('PRC-L056: stores and returns the decision reason; rejects a blank one', async () => {
    const create = async (day: string) => {
      const res = await app.inject({
        method: 'POST',
        url: '/staff/leaves',
        payload: { staffId: STAFF_ID, leaveType: 'annual', startDate: day, endDate: day },
      });
      expect(res.statusCode).toBe(201);
      return res.json().id as string;
    };
    const rejectedId = await create('2026-09-14');
    const blank = await app.inject({
      method: 'POST',
      url: `/staff/leaves/${rejectedId}/decide`,
      payload: { status: 'rejected', decisionReason: '   ' },
    });
    expect(blank.statusCode).toBe(400);

    const rejected = await app.inject({
      method: 'POST',
      url: `/staff/leaves/${rejectedId}/decide`,
      payload: { status: 'rejected', decisionReason: '  Exam week: no cover available  ' },
    });
    expect(rejected.statusCode).toBe(200);
    expect(rejected.json().status).toBe('rejected');
    expect(rejected.json().decisionReason).toBe('Exam week: no cover available');
    expect((await repo.findLeaveById(rejectedId, TENANT_ID))?.decisionReason).toBe(
      'Exam week: no cover available',
    );

    const approvedId = await create('2026-09-15');
    const approved = await app.inject({
      method: 'POST',
      url: `/staff/leaves/${approvedId}/decide`,
      payload: { status: 'approved' },
    });
    expect(approved.statusCode).toBe(200);
    expect(approved.json().decisionReason).toBeNull();
  });

  // AIT-T04-006: the gateway injects ?institutionId=<primary school> for school-bound callers.
  it('lists the leave queue of one school when institutionId is given', async () => {
    const SCHOOL_A = '11111111-1111-4111-8111-111111111111';
    const SCHOOL_B = '22222222-2222-4222-8222-222222222222';
    const OTHER_STAFF = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    await repo.setBalance(TENANT_ID, OTHER_STAFF, 'annual', 10);
    repo.assignStaffToInstitution(STAFF_ID, SCHOOL_A);
    repo.assignStaffToInstitution(OTHER_STAFF, SCHOOL_B);
    for (const staffId of [STAFF_ID, OTHER_STAFF]) {
      const res = await app.inject({
        method: 'POST',
        url: '/staff/leaves',
        payload: { staffId, leaveType: 'annual', startDate: '2026-09-21', endDate: '2026-09-21' },
      });
      expect(res.statusCode).toBe(201);
    }

    const school = await app.inject({
      method: 'GET',
      url: `/staff/leaves?institutionId=${SCHOOL_A}`,
    });
    expect(school.statusCode).toBe(200);
    expect(school.json().data.map((l: { staffId: string }) => l.staffId)).toEqual([STAFF_ID]);
    expect(school.json().meta.totalItems).toBe(1);

    const all = await app.inject({ method: 'GET', url: '/staff/leaves' });
    expect(all.statusCode).toBe(200);
    expect(all.json().data).toHaveLength(2);

    const bad = await app.inject({ method: 'GET', url: '/staff/leaves?institutionId=not-a-uuid' });
    expect(bad.statusCode).toBe(400);
  });
});
