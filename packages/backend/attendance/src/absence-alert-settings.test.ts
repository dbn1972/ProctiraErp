/**
 * X2 (D-UFG-05): absence-alert SMS is a tenant opt-in. `absenceAlertSmsTemplateId` lives in the
 * existing attendance settings document; null (the default) means alerts are off.
 */
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { beforeEach, describe, expect, it } from 'vitest';

import { AttendanceService, type AbsenceAlertTemplateCheck } from './attendance-service.js';
import { InMemoryAttendanceSettingsStore } from './attendance-settings.js';
import { InMemoryAttendanceRepository } from './in-memory-repository.js';
import { registerAttendanceRoutes } from './routes.js';

const TENANT_ID = 'tenant-x2-settings';
const TEMPLATE_ID = '77777777-7777-4777-8777-777777777777';

async function buildApp(
  role: string,
  store = new InMemoryAttendanceSettingsStore(),
  validateAbsenceAlertTemplate?: AbsenceAlertTemplateCheck,
) {
  const service = new AttendanceService(new InMemoryAttendanceRepository(), undefined, {
    settingsStore: store,
    ...(validateAbsenceAlertTemplate ? { validateAbsenceAlertTemplate } : {}),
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
  return app;
}

function put(app: FastifyInstance, payload: Record<string, unknown>) {
  return app.inject({ method: 'PUT', url: '/attendance/settings', payload });
}

describe('X2 absence-alert tenant setting', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildApp('principal');
  });

  it('defaults to off (null)', async () => {
    const res = await app.inject({ method: 'GET', url: '/attendance/settings' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ absenceAlertSmsTemplateId: null });
  });

  it('PUT sets it, GET returns it, and other fields are kept', async () => {
    await put(app, { backdatingWindowDays: 4, onTrackAttendancePercent: 80 });
    const res = await put(app, { absenceAlertSmsTemplateId: TEMPLATE_ID });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      absenceAlertSmsTemplateId: TEMPLATE_ID,
      backdatingWindowDays: 4,
      onTrackAttendancePercent: 80,
    });
    const get = await app.inject({ method: 'GET', url: '/attendance/settings' });
    expect(get.json()).toMatchObject({ absenceAlertSmsTemplateId: TEMPLATE_ID });
  });

  it('an unrelated PUT keeps the stored template; null clears it', async () => {
    await put(app, { absenceAlertSmsTemplateId: TEMPLATE_ID });
    const keep = await put(app, { backdatingWindowDays: 2 });
    expect(keep.json()).toMatchObject({ absenceAlertSmsTemplateId: TEMPLATE_ID });
    const clear = await put(app, { absenceAlertSmsTemplateId: null });
    expect(clear.statusCode).toBe(200);
    expect(clear.json()).toMatchObject({
      absenceAlertSmsTemplateId: null,
      backdatingWindowDays: 2,
    });
  });

  it('a non-UUID template id is 400', async () => {
    for (const value of ['not-a-uuid', 12, '']) {
      const res = await put(app, { absenceAlertSmsTemplateId: value });
      expect(res.statusCode).toBe(400);
    }
  });

  it('a teacher cannot turn alerts on (403)', async () => {
    const teacher = await buildApp('teacher');
    const res = await put(teacher, { absenceAlertSmsTemplateId: TEMPLATE_ID });
    expect(res.statusCode).toBe(403);
  });

  it('F2: with the template check wired, only an SMS template of this tenant is accepted', async () => {
    const OTHER = '88888888-8888-4888-8888-888888888888';
    const calls: Array<[string, string]> = [];
    const store = new InMemoryAttendanceSettingsStore();
    const checked = await buildApp('principal', store, async (tenantId, templateId) => {
      calls.push([tenantId, templateId]);
      return templateId === TEMPLATE_ID;
    });
    const refused = await put(checked, { absenceAlertSmsTemplateId: OTHER });
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toMatchObject({ code: 'VALIDATION_ERROR' });
    // Nothing was saved: alerts stay off.
    const after = await checked.inject({ method: 'GET', url: '/attendance/settings' });
    expect(after.json()).toMatchObject({ absenceAlertSmsTemplateId: null });
    const ok = await put(checked, { absenceAlertSmsTemplateId: TEMPLATE_ID });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ absenceAlertSmsTemplateId: TEMPLATE_ID });
    // Clearing (null) and unrelated fields never consult the check.
    expect((await put(checked, { absenceAlertSmsTemplateId: null })).statusCode).toBe(200);
    expect((await put(checked, { backdatingWindowDays: 3 })).statusCode).toBe(200);
    expect(calls).toEqual([
      [TENANT_ID, OTHER],
      [TENANT_ID, TEMPLATE_ID],
    ]);
  });
});
