/**
 * PRC-M319 — staff provisioning of the guardian custody graph and staff messaging over HTTP
 * (Fastify inject), so the fail-closed custody model is usable without SQL seeds.
 *
 * Owner decision 2026-11-21: school_admin and registrar only, not finance staff.
 *  - registrar / admin / school_admin provision household → member → custody → active link,
 *    and the guardian then sees the child; a restriction blocks that access again;
 *  - finance staff, principal, teacher, guardian and student get 403 on every staff route;
 *  - another tenant's household id is 404 (no cross-tenant attach);
 *  - staff open, list, read and reply to threads; the guardian sees the staff thread.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InMemoryParentPortalRepository } from './in-memory-repository.js';
import { parentPortalPlugin } from './parent-portal-plugin.js';
const TENANT_A = '00000000-0000-4000-8000-000000000001';
const TENANT_B = '00000000-0000-4000-8000-000000000002';
const PARENT_USER = '00000000-0000-4000-8000-000000000021';
const CHILD = '00000000-0000-4000-8000-000000000031';
interface Principal {
  sub: string;
  roles: Array<{ roleId: string; roleName: string; areaId: string | null }>;
}
function principal(roleId: string, sub = '00000000-0000-4000-8000-0000000000dd'): Principal {
  return { sub, roles: [{ roleId, roleName: roleId, areaId: null }] };
}
const registrar = principal('registrar');
const admin = principal('admin', '00000000-0000-4000-8000-0000000000de');
const schoolAdmin = principal('school_admin', '00000000-0000-4000-8000-0000000000df');
const parent = principal('parent', PARENT_USER);
function createApp(): FastifyInstance {
  const app = Fastify({ logger: false });
  app.decorateRequest('tenantId', '');
  app.decorateRequest('user', null as unknown as Principal);
  app.addHook('onRequest', async (request) => {
    const tenant = request.headers['x-test-tenant'];
    (request as unknown as { tenantId: string }).tenantId =
      typeof tenant === 'string' ? tenant : TENANT_A;
    const p = request.headers['x-test-principal'];
    (request as unknown as { user: Principal | null }).user =
      typeof p === 'string' ? (JSON.parse(p) as Principal) : null;
  });
  return app;
}
function as(p: Principal, tenantId: string = TENANT_A) {
  return { 'x-test-principal': JSON.stringify(p), 'x-test-tenant': tenantId };
}
describe('PRC-M319 parent-portal staff provisioning and messaging routes', () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    app = createApp();
    await app.register(parentPortalPlugin, { repository: new InMemoryParentPortalRepository() });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
  });
  async function post(url: string, who: Principal, payload: unknown, tenantId = TENANT_A) {
    return app.inject({
      method: 'POST',
      url,
      headers: as(who, tenantId),
      payload: payload as object,
    });
  }
  /** Staff provisions household, member, custody and an active link for PARENT_USER/CHILD. */
  async function provision(staff: Principal): Promise<string> {
    const household = await post('/parent-portal/staff/households', staff, { label: 'Rao' });
    expect(household.statusCode, household.body).toBe(201);
    const householdId = (household.json() as { id: string }).id;
    const member = await post(`/parent-portal/staff/households/${householdId}/members`, staff, {
      parentUserId: PARENT_USER,
      role: 'primary',
    });
    expect(member.statusCode, member.body).toBe(201);
    const custody = await post('/parent-portal/staff/custody', staff, {
      studentId: CHILD,
      householdId,
      custodyType: 'sole',
    });
    expect(custody.statusCode, custody.body).toBe(201);
    const link = await post('/parent-portal/staff/links', staff, {
      parentUserId: PARENT_USER,
      studentId: CHILD,
      householdId,
      relationship: 'guardian',
      isPrimary: true,
    });
    expect(link.statusCode, link.body).toBe(201);
    expect(link.json()).toMatchObject({ parentUserId: PARENT_USER, status: 'active' });
    return householdId;
  }
  async function guardianChildren(): Promise<string[]> {
    const res = await app.inject({
      method: 'GET',
      url: '/parent-portal/children',
      headers: as(parent),
    });
    expect(res.statusCode, res.body).toBe(200);
    return (res.json() as { data: Array<{ studentId: string }> }).data.map((l) => l.studentId);
  }

  it.each([
    ['registrar', registrar],
    ['admin', admin],
    ['school_admin', schoolAdmin],
  ])('%s provisions the custody graph and the guardian then sees the child', async (_n, staff) => {
    expect(await guardianChildren()).toEqual([]);
    await provision(staff);
    expect(await guardianChildren()).toEqual([CHILD]);
  });

  it('a custody restriction created by staff blocks the guardian again', async () => {
    const householdId = await provision(registrar);
    const res = await post('/parent-portal/staff/custody-restrictions', registrar, {
      studentId: CHILD,
      parentUserId: PARENT_USER,
      householdId,
      restrictionKind: 'court_order',
      blocksAllAccess: true,
      courtOrderRef: 'CO-1',
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toMatchObject({ blocksAllAccess: true, status: 'active' });
    expect(await guardianChildren()).toEqual([]);
  });

  it.each([
    'bursar',
    'finance_officer',
    'accountant',
    'fees_clerk',
    'principal',
    'teacher',
    'nurse',
    'parent',
    'student',
  ])('%s is refused on every staff route (403)', async (roleId) => {
    const who = principal(roleId);
    const householdId = '00000000-0000-4000-8000-0000000000aa';
    const threadId = '00000000-0000-4000-8000-0000000000bb';
    const calls: Array<{ method: 'GET' | 'POST'; url: string; payload?: object }> = [
      { method: 'POST', url: '/parent-portal/staff/households', payload: {} },
      {
        method: 'POST',
        url: `/parent-portal/staff/households/${householdId}/members`,
        payload: { parentUserId: PARENT_USER },
      },
      {
        method: 'POST',
        url: '/parent-portal/staff/custody',
        payload: { studentId: CHILD, householdId },
      },
      {
        method: 'POST',
        url: '/parent-portal/staff/custody-restrictions',
        payload: { studentId: CHILD, parentUserId: PARENT_USER },
      },
      {
        method: 'POST',
        url: '/parent-portal/staff/links',
        payload: { studentId: CHILD, parentUserId: PARENT_USER },
      },
      { method: 'GET', url: `/parent-portal/staff/messages/threads?studentId=${CHILD}` },
      {
        method: 'POST',
        url: '/parent-portal/staff/messages/threads',
        payload: { studentId: CHILD, subject: 's', body: 'b' },
      },
      { method: 'GET', url: `/parent-portal/staff/messages/threads/${threadId}/messages` },
      {
        method: 'POST',
        url: `/parent-portal/staff/messages/threads/${threadId}/messages`,
        payload: { body: 'b' },
      },
    ];
    for (const call of calls) {
      const res = await app.inject({ ...call, headers: as(who) });
      expect(res.statusCode, `${roleId} ${call.method} ${call.url}`).toBe(403);
    }
  });

  it("refuses another tenant's household id (404) for member, custody, restriction and link", async () => {
    const household = await post('/parent-portal/staff/households', registrar, {}, TENANT_A);
    const householdId = (household.json() as { id: string }).id;
    const attempts = [
      post(
        `/parent-portal/staff/households/${householdId}/members`,
        registrar,
        { parentUserId: PARENT_USER },
        TENANT_B,
      ),
      post('/parent-portal/staff/custody', registrar, { studentId: CHILD, householdId }, TENANT_B),
      post(
        '/parent-portal/staff/custody-restrictions',
        registrar,
        { studentId: CHILD, parentUserId: PARENT_USER, householdId },
        TENANT_B,
      ),
      post(
        '/parent-portal/staff/links',
        registrar,
        { studentId: CHILD, parentUserId: PARENT_USER, householdId },
        TENANT_B,
      ),
    ];
    for (const res of await Promise.all(attempts)) {
      expect(res.statusCode, res.body).toBe(404);
    }
  });

  it('rejects a restriction whose effectiveTo is not after effectiveFrom (422)', async () => {
    const res = await post('/parent-portal/staff/custody-restrictions', registrar, {
      studentId: CHILD,
      parentUserId: PARENT_USER,
      effectiveFrom: '2026-12-01T00:00:00Z',
      effectiveTo: '2026-11-01T00:00:00Z',
    });
    expect(res.statusCode, res.body).toBe(422);
  });

  it('staff open, list, read and reply to threads; the guardian sees and answers them', async () => {
    await provision(registrar);
    const opened = await post('/parent-portal/staff/messages/threads', registrar, {
      studentId: CHILD,
      subject: 'Bus pickup',
      body: 'Pickup moves to 3pm.',
    });
    expect(opened.statusCode, opened.body).toBe(201);
    const { thread, message } = opened.json() as {
      thread: { id: string; createdBy: string };
      message: { senderRole: string };
    };
    expect(message.senderRole).toBe('staff');
    expect(thread.createdBy).toBe(registrar.sub);

    const guardianThreads = await app.inject({
      method: 'GET',
      url: '/parent-portal/messages/threads',
      headers: as(parent),
    });
    expect(
      (guardianThreads.json() as { data: Array<{ id: string }> }).data.map((t) => t.id),
    ).toEqual([thread.id]);
    const answer = await post(`/parent-portal/messages/threads/${thread.id}/messages`, parent, {
      body: 'Noted.',
    });
    expect(answer.statusCode, answer.body).toBe(201);

    const listed = await app.inject({
      method: 'GET',
      url: `/parent-portal/staff/messages/threads?studentId=${CHILD}`,
      headers: as(registrar),
    });
    expect(listed.statusCode, listed.body).toBe(200);
    expect((listed.json() as { data: Array<{ id: string }> }).data.map((t) => t.id)).toEqual([
      thread.id,
    ]);
    const reply = await post(`/parent-portal/staff/messages/threads/${thread.id}/messages`, admin, {
      body: 'Thanks.',
    });
    expect(reply.statusCode, reply.body).toBe(201);
    expect(reply.json()).toMatchObject({ senderRole: 'staff', senderUserId: admin.sub });
    const read = await app.inject({
      method: 'GET',
      url: `/parent-portal/staff/messages/threads/${thread.id}/messages`,
      headers: as(registrar),
    });
    expect(read.statusCode, read.body).toBe(200);
    expect(
      (read.json() as { data: Array<{ senderRole: string; body: string }> }).data.map(
        (m) => `${m.senderRole}:${m.body}`,
      ),
    ).toEqual(['staff:Pickup moves to 3pm.', 'parent:Noted.', 'staff:Thanks.']);
  });

  it('staff thread list needs a studentId (400) and another tenant cannot read a thread (404)', async () => {
    const missing = await app.inject({
      method: 'GET',
      url: '/parent-portal/staff/messages/threads',
      headers: as(registrar),
    });
    expect(missing.statusCode).toBe(400);
    const opened = await post('/parent-portal/staff/messages/threads', registrar, {
      studentId: CHILD,
      subject: 'Hello',
      body: 'Hi',
    });
    const threadId = (opened.json() as { thread: { id: string } }).thread.id;
    const foreign = await app.inject({
      method: 'GET',
      url: `/parent-portal/staff/messages/threads/${threadId}/messages`,
      headers: as(registrar, TENANT_B),
    });
    expect(foreign.statusCode).toBe(404);
    const foreignReply = await post(
      `/parent-portal/staff/messages/threads/${threadId}/messages`,
      registrar,
      { body: 'x' },
      TENANT_B,
    );
    expect(foreignReply.statusCode).toBe(404);
  });
});
