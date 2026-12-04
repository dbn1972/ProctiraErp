/**
 * PRC-M169 (topic 12, Option A): an institution with no stored attendance config gets explicit
 * defaults (recording mode 'class', no leave types) flagged `configured: false`, never a 501.
 * An institution with no absence threshold reports `configured: false`: there is no default
 * threshold, so nothing is evaluated.
 */
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { beforeEach, describe, expect, it } from 'vitest';

import { DEFAULT_ATTENDANCE_RECORDING_MODE } from './attendance-repository.js';
import { AttendanceService } from './attendance-service.js';
import { InMemoryAttendanceRepository } from './in-memory-repository.js';
import { registerAttendanceRoutes } from './routes.js';

const TENANT_ID = 'tenant-m169';
const CONFIGURED = '11111111-1111-4111-8111-111111111111';
const UNCONFIGURED = '11111111-1111-4111-8111-111111111112';
const STUDENT_ID = '33333333-3333-4333-8333-333333333333';

describe('PRC-M169 explicit attendance defaults', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    const repository = new InMemoryAttendanceRepository();
    repository.addInstitutionConfig({
      tenantId: TENANT_ID,
      institutionId: CONFIGURED,
      recordingMode: 'period',
      leaveTypes: [],
    });
    repository.addAbsenceThresholdConfig({
      tenantId: TENANT_ID,
      institutionId: CONFIGURED,
      threshold: 3,
      evaluationPeriodDays: 30,
      recipientRoleIds: [],
    });
    app = Fastify();
    app.decorateRequest('tenantId', '');
    app.addHook('onRequest', async (request) => {
      (request as typeof request & { tenantId: string }).tenantId = TENANT_ID;
    });
    app.decorateRequest('user', undefined);
    app.addHook('onRequest', async (request) => {
      (request as typeof request & { user: { sub: string; roles: string[] } }).user = {
        sub: 'admin-user',
        roles: ['admin'],
      };
    });
    await registerAttendanceRoutes(app, { attendanceService: new AttendanceService(repository) });
    await app.ready();
  });

  it('the default recording mode equals the db/sql/231 column default', () => {
    expect(DEFAULT_ATTENDANCE_RECORDING_MODE).toBe('class');
  });

  it('GET /attendance/config returns explicit defaults with configured=false', async () => {
    const res = await app.inject({ method: 'GET', url: `/attendance/config/${UNCONFIGURED}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      tenantId: TENANT_ID,
      institutionId: UNCONFIGURED,
      recordingMode: 'class',
      leaveTypes: [],
      configured: false,
    });
  });

  it('GET /attendance/config marks a stored config configured=true', async () => {
    const res = await app.inject({ method: 'GET', url: `/attendance/config/${CONFIGURED}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ recordingMode: 'period', configured: true });
  });

  it('GET /attendance/threshold-check says when no threshold is configured', async () => {
    const unconfigured = await app.inject({
      method: 'GET',
      url: `/attendance/threshold-check?studentId=${STUDENT_ID}&institutionId=${UNCONFIGURED}`,
    });
    expect(unconfigured.statusCode).toBe(200);
    expect(unconfigured.json()).toMatchObject({ exceeded: false, configured: false });

    const configured = await app.inject({
      method: 'GET',
      url: `/attendance/threshold-check?studentId=${STUDENT_ID}&institutionId=${CONFIGURED}`,
    });
    expect(configured.statusCode).toBe(200);
    expect(configured.json()).toMatchObject({ threshold: 3, configured: true });
  });
});
