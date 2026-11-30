/**
 * Attendance Routes Integration Tests
 *
 * Tests the Fastify routes for attendance recording.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { v5 as uuidv5 } from 'uuid';

import { AttendanceService } from './attendance-service.js';
import { InMemoryAttendanceRepository } from './in-memory-repository.js';
import { registerAttendanceRoutes } from './routes.js';
import type {
  AcademicPeriodInfo,
  AttendanceClassMembershipCheck,
} from './attendance-repository.js';

const TENANT_ID = 'tenant-001';
const INSTITUTION_ID = '11111111-1111-4111-8111-111111111111';
const CLASS_ID = '22222222-2222-4222-8222-222222222222';
const STUDENT_ID = '33333333-3333-4333-8333-333333333333';
const STAFF_ID = '44444444-4444-4444-8444-444444444444';
const PERIOD_ID = '55555555-5555-4555-8555-555555555555';

function createActivePeriod(): AcademicPeriodInfo {
  return {
    id: PERIOD_ID,
    tenantId: TENANT_ID,
    name: 'Academic Year 2024',
    startDate: new Date('2024-01-01'),
    endDate: new Date('2024-12-31'),
    status: 'active',
  };
}

describe('Attendance Routes', () => {
  let app: FastifyInstance;
  let repository: InMemoryAttendanceRepository;

  beforeEach(async () => {
    repository = new InMemoryAttendanceRepository();
    repository.addAcademicPeriod(createActivePeriod());

    const service = new AttendanceService(repository);

    app = Fastify();

    // Add tenant context decorator
    app.decorateRequest('tenantId', '');
    app.addHook('onRequest', async (request) => {
      (request as typeof request & { tenantId: string }).tenantId = TENANT_ID;
    });

    // Add user context
    app.decorateRequest('user', undefined);
    app.addHook('onRequest', async (request) => {
      (request as typeof request & { user: { sub: string; roles: string[] } }).user = {
        sub: 'test-user',
        roles: ['teacher'],
      };
    });

    await registerAttendanceRoutes(app, { attendanceService: service });
    await app.ready();
  });

  describe('POST /attendance/student', () => {
    it('should record student attendance and return 201', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/attendance/student',
        payload: {
          studentId: STUDENT_ID,
          institutionId: INSTITUTION_ID,
          classId: CLASS_ID,
          academicPeriodId: PERIOD_ID,
          date: '2024-06-15',
          status: 'PRESENT',
        },
      });

      expect(response.statusCode).toBe(201);
      const body = JSON.parse(response.body);
      expect(body.studentId).toBe(STUDENT_ID);
      expect(body.status).toBe('PRESENT');
      expect(body.date).toBe('2024-06-15');
    });

    it('should return 400 for invalid payload', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/attendance/student',
        payload: {
          studentId: 'not-a-uuid',
          date: '2024-06-15',
          status: 'PRESENT',
        },
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.code).toBe('VALIDATION_ERROR');
    });

    it('should return 422 for future date', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/attendance/student',
        payload: {
          studentId: STUDENT_ID,
          institutionId: INSTITUTION_ID,
          classId: CLASS_ID,
          academicPeriodId: PERIOD_ID,
          date: '2099-12-31',
          status: 'PRESENT',
        },
      });

      expect(response.statusCode).toBe(422);
      const body = JSON.parse(response.body);
      expect(body.message).toContain('Future attendance cannot be recorded');
    });
  });

  describe('POST /attendance/student/bulk', () => {
    it('should record bulk attendance and return 201', async () => {
      // PRC-M574: bulk records must belong to the class roster.
      for (const id of [STUDENT_ID, '88888888-8888-4888-8888-888888888888']) {
        repository.addRosterEntry({
          studentId: id,
          studentName: id,
          enrollmentId: `enr-${id}`,
          classId: CLASS_ID,
          gradeId: 'grade-001',
        });
      }
      const response = await app.inject({
        method: 'POST',
        url: '/attendance/student/bulk',
        payload: {
          institutionId: INSTITUTION_ID,
          classId: CLASS_ID,
          academicPeriodId: PERIOD_ID,
          date: '2024-06-15',
          records: [
            { studentId: STUDENT_ID, status: 'PRESENT' },
            { studentId: '88888888-8888-4888-8888-888888888888', status: 'ABSENT' },
          ],
        },
      });

      expect(response.statusCode).toBe(201);
      const body = JSON.parse(response.body);
      expect(body.summary.totalRecorded).toBe(2);
      expect(body.summary.totalErrors).toBe(0);
    });

    it('should return 400 for empty records array', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/attendance/student/bulk',
        payload: {
          institutionId: INSTITUTION_ID,
          classId: CLASS_ID,
          academicPeriodId: PERIOD_ID,
          date: '2024-06-15',
          records: [],
        },
      });

      expect(response.statusCode).toBe(400);
    });
  });

  describe('POST /attendance/staff', () => {
    it('should record staff attendance and return 201', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/attendance/staff',
        payload: {
          staffId: STAFF_ID,
          institutionId: INSTITUTION_ID,
          date: '2024-06-15',
          status: 'PRESENT',
        },
      });

      expect(response.statusCode).toBe(201);
      const body = JSON.parse(response.body);
      expect(body.staffId).toBe(STAFF_ID);
      expect(body.status).toBe('PRESENT');
    });

    it('should return 400 for invalid status', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/attendance/staff',
        payload: {
          staffId: STAFF_ID,
          institutionId: INSTITUTION_ID,
          date: '2024-06-15',
          status: 'INVALID_STATUS',
        },
      });

      expect(response.statusCode).toBe(400);
    });

    it('should return 422 for future date', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/attendance/staff',
        payload: {
          staffId: STAFF_ID,
          institutionId: INSTITUTION_ID,
          date: '2099-12-31',
          status: 'PRESENT',
        },
      });

      expect(response.statusCode).toBe(422);
    });
  });

  describe('GET /attendance/roster', () => {
    it('should return class roster', async () => {
      repository.addRosterEntry({
        studentId: STUDENT_ID,
        studentName: 'John Doe',
        enrollmentId: 'enr-001',
        classId: CLASS_ID,
        gradeId: 'grade-001',
      });

      const url = `/attendance/roster?classId=${CLASS_ID}&academicPeriodId=${PERIOD_ID}&date=2024-06-15`;
      const response = await app.inject({
        method: 'GET',
        url,
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.data).toHaveLength(1);
      expect(body.data[0].studentId).toBe(STUDENT_ID);
    });

    it('should return 400 for missing query params', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/attendance/roster',
      });

      expect(response.statusCode).toBe(400);
    });
  });

  describe('UATENV-D35 seeded version-5 ids', () => {
    // The Sunrise seed derives class/student ids with uuid_generate_v5, and the
    // roster returns those ids to the client. A v4-only pattern refused them.
    const SEED_NS = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
    const V5_CLASS = uuidv5('sunrise-section-g9a-math', SEED_NS);
    const V5_STUDENTS = [
      uuidv5('sunrise-gb-student-SPS-2019-0388', SEED_NS),
      uuidv5('sunrise-gb-student-SPS-2019-0550', SEED_NS),
    ];

    beforeEach(() => {
      for (const id of V5_STUDENTS) {
        repository.addRosterEntry({
          studentId: id,
          studentName: id,
          enrollmentId: `enr-${id}`,
          classId: V5_CLASS,
          gradeId: 'grade-001',
        });
      }
    });

    it('loads the roster for a class with a version-5 id', async () => {
      expect(V5_CLASS[14]).toBe('5');
      const response = await app.inject({
        method: 'GET',
        url: `/attendance/roster?classId=${V5_CLASS}&academicPeriodId=${PERIOD_ID}&date=2024-06-15`,
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.data.map((r: { studentId: string }) => r.studentId).sort()).toEqual(
        [...V5_STUDENTS].sort(),
      );
    });

    it('records bulk attendance for version-5 class and student ids', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/attendance/student/bulk',
        payload: {
          institutionId: INSTITUTION_ID,
          classId: V5_CLASS,
          academicPeriodId: PERIOD_ID,
          date: '2024-06-15',
          records: [
            { studentId: V5_STUDENTS[0], status: 'PRESENT' },
            { studentId: V5_STUDENTS[1], status: 'LATE', comment: 'bus' },
          ],
        },
      });

      expect(response.statusCode).toBe(201);
      const body = JSON.parse(response.body);
      expect(body.summary.totalRecorded).toBe(2);
      expect(body.summary.totalErrors).toBe(0);
    });

    it.each([
      ['version nibble 0', '33333333-3333-0333-8333-333333333333'],
      ['non-RFC variant', '33333333-3333-4333-c333-333333333333'],
      ['not a uuid', 'not-a-uuid'],
    ])('still refuses a malformed student id (%s)', async (_label, studentId) => {
      const response = await app.inject({
        method: 'POST',
        url: '/attendance/student/bulk',
        payload: {
          institutionId: INSTITUTION_ID,
          classId: V5_CLASS,
          academicPeriodId: PERIOD_ID,
          date: '2024-06-15',
          records: [{ studentId, status: 'PRESENT' }],
        },
      });

      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).code).toBe('VALIDATION_ERROR');
    });
  });

  describe('GET /attendance/config/:institutionId', () => {
    it('should return default config when none exists', async () => {
      const response = await app.inject({
        method: 'GET',
        url: `/attendance/config/${INSTITUTION_ID}`,
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.recordingMode).toBe('class');
      expect(body.leaveTypes).toHaveLength(0);
    });

    it('should return configured config', async () => {
      repository.addInstitutionConfig({
        institutionId: INSTITUTION_ID,
        tenantId: TENANT_ID,
        recordingMode: 'subject',
        leaveTypes: [{ id: 'lt-001', name: 'Sick Leave', code: 'SICK', isActive: true }],
      });

      const response = await app.inject({
        method: 'GET',
        url: `/attendance/config/${INSTITUTION_ID}`,
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.recordingMode).toBe('subject');
      expect(body.leaveTypes).toHaveLength(1);
    });
  });

  describe('W1-SEC-02 package RBAC', () => {
    it('returns 403 when roles are empty (fail closed)', async () => {
      await app.close();
      app = Fastify();
      app.decorateRequest('tenantId', '');
      app.addHook('onRequest', async (request) => {
        (request as typeof request & { tenantId: string }).tenantId = TENANT_ID;
      });
      app.decorateRequest('user', undefined);
      app.addHook('onRequest', async (request) => {
        (request as typeof request & { user: { sub: string; roles: string[] } }).user = {
          sub: 'test-user',
          roles: [],
        };
      });
      const service = new AttendanceService(repository);
      await registerAttendanceRoutes(app, { attendanceService: service });
      await app.ready();

      const response = await app.inject({
        method: 'POST',
        url: '/attendance/student',
        payload: {
          studentId: STUDENT_ID,
          institutionId: INSTITUTION_ID,
          classId: CLASS_ID,
          academicPeriodId: PERIOD_ID,
          date: '2024-06-01',
          status: 'present',
        },
      });
      expect(response.statusCode).toBe(403);
    });
  });

  describe('PRC-M172 teacher-to-class ownership (HTTP)', () => {
    it('returns 403 FORBIDDEN when a teacher writes attendance for a class they are not assigned to', async () => {
      const assignedClassId = '99999999-9999-4999-8999-999999999999';
      // PRC-M172 (Charter §32 relocation): a local stand-in for the injected
      // AttendanceClassMembershipCheck, closed over a hand-seeded assignment. Production wires
      // this to @proctira/backend-staff's listActiveStaffIdsForClass.
      const classMembership: AttendanceClassMembershipCheck = async (
        tenantId,
        classId,
        principalIds,
      ) =>
        tenantId === TENANT_ID && classId === assignedClassId && principalIds.includes('teacher-x')
          ? ['staff-x']
          : [];

      await app.close();
      app = Fastify();
      app.decorateRequest('tenantId', '');
      app.addHook('onRequest', async (request) => {
        (request as typeof request & { tenantId: string }).tenantId = TENANT_ID;
      });
      app.decorateRequest('user', undefined);
      app.addHook('onRequest', async (request) => {
        (request as typeof request & { user: { sub: string; roles: string[] } }).user = {
          sub: 'teacher-x',
          roles: ['teacher'],
        };
      });
      const scopedService = new AttendanceService(repository, undefined, {
        classMembership,
      });
      await registerAttendanceRoutes(app, { attendanceService: scopedService });
      await app.ready();

      const response = await app.inject({
        method: 'POST',
        url: '/attendance/student',
        payload: {
          studentId: STUDENT_ID,
          institutionId: INSTITUTION_ID,
          classId: CLASS_ID, // teacher-x has no assignment here
          academicPeriodId: PERIOD_ID,
          date: '2024-06-01',
          status: 'PRESENT',
        },
      });

      expect(response.statusCode).toBe(403);
      const body = JSON.parse(response.body);
      expect(body.code).toBe('FORBIDDEN');
    });
  });

  describe('POST /attendance/reports/export (PRC-M082)', () => {
    it('returns the computed report with an export timestamp', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/attendance/reports/export',
        payload: {
          scope: 'class',
          classId: CLASS_ID,
          startDate: '2024-01-01',
          endDate: '2024-01-31',
        },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json() as { scope: string; exportedAt: string };
      expect(body.scope).toBe('class');
      expect(typeof body.exportedAt).toBe('string');
    });

    it('validates the body', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/attendance/reports/export',
        payload: { scope: 'nope' },
      });
      expect(response.statusCode).toBe(400);
    });
  });

  describe('GET /attendance/audit/:attendanceId (AIT-T02-003)', () => {
    // A non-UUID id reached Prisma ("Error creating UUID") and answered 500.
    it.each(['1', 'not-a-uuid', "1' OR '1'='1"])(
      'rejects attendanceId %j with 400 before the service runs',
      async (bad) => {
        repository.getAuditEntriesForAttendance = () => {
          throw new Error('Error creating UUID');
        };
        const response = await app.inject({
          method: 'GET',
          url: `/attendance/audit/${encodeURIComponent(bad)}`,
        });
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('VALIDATION_ERROR');
      },
    );

    it('returns the audit trail for a UUID id (version 5 included)', async () => {
      const id = uuidv5('attendance-audit-record', '6ba7b810-9dad-11d1-80b4-00c04fd430c8');
      const response = await app.inject({ method: 'GET', url: `/attendance/audit/${id}` });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ data: [] });
    });
  });
});
