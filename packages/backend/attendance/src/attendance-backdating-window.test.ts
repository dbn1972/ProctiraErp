/**
 * PRC-M496 (topic 12, Option A): a tenant-configurable back-dating window. With a window of N
 * days, a mark dated before (tenant today − N) is refused; the default is no window. Only
 * attendance managers (admin, principal, attendance officer) may change it; teachers get 403.
 */
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { beforeEach, describe, expect, it } from 'vitest';

import { AttendanceService } from './attendance-service.js';
import { InMemoryAttendanceSettingsStore } from './attendance-settings.js';
import { InMemoryAttendanceRepository } from './in-memory-repository.js';
import { registerAttendanceRoutes } from './routes.js';

const TENANT_ID = 'tenant-m496';
const INSTITUTION_ID = '11111111-1111-4111-8111-111111111111';
const CLASS_ID = '22222222-2222-4222-8222-222222222222';
const STUDENT_ID = '33333333-3333-4333-8333-333333333333';
const PERIOD_ID = '55555555-5555-4555-8555-555555555555';
// 20:00 UTC on 10 Nov = 01:30 on 11 Nov in India: the tenant's today is 2026-11-11.
const NOW = new Date('2026-11-10T20:00:00Z');

async function buildApp(role: string) {
  const repository = new InMemoryAttendanceRepository();
  repository.addAcademicPeriod({
    id: PERIOD_ID,
    tenantId: TENANT_ID,
    name: 'AY 2026-27',
    startDate: new Date('2026-04-01'),
    endDate: new Date('2027-03-31'),
    status: 'active',
  });
  const service = new AttendanceService(repository, undefined, {
    timeZone: 'Asia/Kolkata',
    now: () => NOW,
    settingsStore: new InMemoryAttendanceSettingsStore(),
  });
  const app = Fastify();
  app.decorateRequest('tenantId', '');
  app.decorateRequest('user', undefined);
  app.addHook('onRequest', async (request) => {
    const scoped = request as typeof request & {
      tenantId: string;
      user: { sub: string; roles: string[] };
    };
    scoped.tenantId = TENANT_ID;
    scoped.user = { sub: `${role}-user`, roles: [role] };
  });
  await registerAttendanceRoutes(app, { attendanceService: service });
  await app.ready();
  return { app, service };
}

function mark(app: FastifyInstance, date: string) {
  return app.inject({
    method: 'POST',
    url: '/attendance/student',
    payload: {
      studentId: STUDENT_ID,
      institutionId: INSTITUTION_ID,
      classId: CLASS_ID,
      academicPeriodId: PERIOD_ID,
      date,
      status: 'PRESENT',
    },
  });
}

describe('PRC-M496 back-dating window', () => {
  let admin: FastifyInstance;

  beforeEach(async () => {
    ({ app: admin } = await buildApp('principal'));
  });

  it('defaults to no window: an old in-period date is still accepted', async () => {
    const settings = await admin.inject({ method: 'GET', url: '/attendance/settings' });
    expect(settings.statusCode).toBe(200);
    expect(settings.json()).toMatchObject({ backdatingWindowDays: null, configured: false });
    expect((await mark(admin, '2026-06-01')).statusCode).toBe(201);
  });

  it('rejects a mark older than the configured window, counted from the tenant today', async () => {
    const put = await admin.inject({
      method: 'PUT',
      url: '/attendance/settings',
      payload: { backdatingWindowDays: 3 },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({
      backdatingWindowDays: 3,
      configured: true,
      updatedBy: 'principal-user',
    });
    // Tenant today 2026-11-11, window 3 days: 2026-11-08 is the earliest allowed date.
    expect((await mark(admin, '2026-11-08')).statusCode).toBe(201);
    const tooOld = await mark(admin, '2026-11-07');
    expect(tooOld.statusCode).toBe(422);
    expect(tooOld.json().message).toMatch(/older than 3 day/);
  });

  it('clearing the window (null) accepts old dates again', async () => {
    await admin.inject({
      method: 'PUT',
      url: '/attendance/settings',
      payload: { backdatingWindowDays: 0 },
    });
    expect((await mark(admin, '2026-11-10')).statusCode).toBe(422);
    await admin.inject({
      method: 'PUT',
      url: '/attendance/settings',
      payload: { backdatingWindowDays: null },
    });
    expect((await mark(admin, '2026-11-10')).statusCode).toBe(201);
  });

  it('validates the window value', async () => {
    for (const payload of [{ backdatingWindowDays: -1 }, { backdatingWindowDays: 1.5 }, {}]) {
      const res = await admin.inject({ method: 'PUT', url: '/attendance/settings', payload });
      expect(res.statusCode).toBe(400);
    }
  });

  it('PRC-L054: stores the on-track threshold (default 90) without touching the window', async () => {
    const initial = await admin.inject({ method: 'GET', url: '/attendance/settings' });
    expect(initial.json()).toMatchObject({ onTrackAttendancePercent: 90 });
    await admin.inject({
      method: 'PUT',
      url: '/attendance/settings',
      payload: { backdatingWindowDays: 5 },
    });
    const put = await admin.inject({
      method: 'PUT',
      url: '/attendance/settings',
      payload: { onTrackAttendancePercent: 75 },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({ onTrackAttendancePercent: 75, backdatingWindowDays: 5 });
    const bad = await admin.inject({
      method: 'PUT',
      url: '/attendance/settings',
      payload: { onTrackAttendancePercent: 120 },
    });
    expect(bad.statusCode).toBe(400);
  });

  it('a teacher can read but not change the settings (403)', async () => {
    const { app: teacher } = await buildApp('teacher');
    expect((await teacher.inject({ method: 'GET', url: '/attendance/settings' })).statusCode).toBe(
      200,
    );
    const put = await teacher.inject({
      method: 'PUT',
      url: '/attendance/settings',
      payload: { backdatingWindowDays: 7 },
    });
    expect(put.statusCode).toBe(403);
  });
});
