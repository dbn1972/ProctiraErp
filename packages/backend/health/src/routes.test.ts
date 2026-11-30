/**
 * Health Routes Integration Tests
 *
 * Tests the Fastify plugin registration and HTTP route handling.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';

import { healthPlugin } from './health-plugin.js';
import { InMemoryHealthRepository } from './in-memory-repository.js';
import type { HealthAccessContext } from './health-service.js';

describe('Health Routes', () => {
  let app: FastifyInstance;
  let repository: InMemoryHealthRepository;

  const healthOfficerContext: HealthAccessContext = {
    userId: 'user-health-officer',
    roles: ['health_admin'],
    guardianOfStudentIds: [],
    institutionIds: ['inst-route-1'],
  };

  beforeEach(async () => {
    repository = new InMemoryHealthRepository();
    healthOfficerContext.userId = 'user-health-officer';
    healthOfficerContext.roles = ['health_admin'];
    healthOfficerContext.guardianOfStudentIds = [];
    healthOfficerContext.institutionIds = ['inst-route-1'];
    healthOfficerContext.purpose = undefined;
    app = Fastify();

    // Simulate tenant and access context middleware
    app.decorateRequest('tenantId', '');
    app.decorateRequest('healthAccessContext', undefined);
    app.addHook('onRequest', async (request) => {
      (request as any).tenantId = 'tenant-001';
      (request as any).healthAccessContext = healthOfficerContext;
    });

    await app.register(healthPlugin, { repository });
    await app.ready();
  });

  describe('POST /health/measurements', () => {
    it('creates a measurement and returns 201', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/health/measurements',
        payload: {
          studentId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
          date: '2024-03-15',
          height: 165,
          weight: 55,
        },
      });

      expect(response.statusCode).toBe(201);
      const body = JSON.parse(response.body);
      expect(body.height).toBe(165);
      expect(body.weight).toBe(55);
      expect(body.id).toBeDefined();
    });

    it('returns 400 for invalid payload', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/health/measurements',
        payload: {
          studentId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
          date: 'invalid-date',
        },
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.code).toBe('VALIDATION_ERROR');
    });

    // PRC-L316 (10a): non-UUID studentId must be rejected at the schema
    // layer. Failing-first: before the UUID pattern was added to
    // CreateMeasurementSchema's studentId, this payload would have passed
    // validation and returned 201.
    it('PRC-L316: returns 400 VALIDATION_ERROR for a non-UUID studentId', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/health/measurements',
        payload: {
          studentId: 'not-a-uuid',
          date: '2024-03-15',
          height: 165,
        },
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.code).toBe('VALIDATION_ERROR');
    });

    // PRC-L316 (10c): vitals upper bound. Failing-first: before maximum:300
    // was added to heartRate, this would have returned 201.
    it('PRC-L316: returns 400 for heartRate:99999 (out-of-bound vital)', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/health/measurements',
        payload: {
          studentId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
          date: '2024-03-15',
          heartRate: 99999,
        },
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.code).toBe('VALIDATION_ERROR');
    });
  });

  describe('GET /health/measurements/student/:studentId', () => {
    it('lists measurements for a student', async () => {
      // Create a measurement first
      await app.inject({
        method: 'POST',
        url: '/health/measurements',
        payload: {
          studentId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
          date: '2024-03-15',
          height: 165,
        },
      });

      const response = await app.inject({
        method: 'GET',
        url: '/health/measurements/student/a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.data).toHaveLength(1);
      expect(body.meta.totalItems).toBe(1);
    });

    // PRC-L114: pageSize/page bounds. Failing-first — before
    // resolvePaginationQuery replaced the inline `Number(query.pageSize) ||
    // 20` parsing, both of these were silently accepted (NaN/out-of-range
    // values fell back to the `|| 20`/`|| 1` default or passed straight
    // through unbounded).
    it('PRC-L114: returns 400 VALIDATION_ERROR for pageSize=99999', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/health/measurements/student/a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d?pageSize=99999',
      });
      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).code).toBe('VALIDATION_ERROR');
    });

    it('PRC-L114: returns 400 VALIDATION_ERROR for page=-1', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/health/measurements/student/a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d?page=-1',
      });
      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).code).toBe('VALIDATION_ERROR');
    });
  });

  describe('POST /health/allergies', () => {
    it('creates an allergy and returns 201', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/health/allergies',
        payload: {
          studentId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
          allergyType: 'food',
          description: 'Peanut allergy',
          severity: 'severe',
        },
      });

      expect(response.statusCode).toBe(201);
      const body = JSON.parse(response.body);
      expect(body.allergyType).toBe('food');
      expect(body.severity).toBe('severe');
    });
  });

  describe('POST /health/counselling/sessions', () => {
    it('creates a counselling session', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/health/counselling/sessions',
        payload: {
          studentId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
          counsellorId: 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e',
          sessionDate: '2024-03-20',
          sessionType: 'individual',
          reason: 'Exam anxiety',
          caseNotes: 'Discussed coping strategies',
          followUpRequired: false,
          status: 'completed',
        },
      });

      expect(response.statusCode).toBe(201);
      const body = JSON.parse(response.body);
      expect(body.sessionType).toBe('individual');
      expect(body.status).toBe('completed');
    });

    // HL-O9: the role check runs before body validation, so a role without health
    // access gets 403 and never the schema's field rules.
    it('HL-O9: returns 403 (not 400 field rules) to a role without health access', async () => {
      healthOfficerContext.roles = ['admin'];
      const response = await app.inject({
        method: 'POST',
        url: '/health/counselling/sessions',
        payload: { studentId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d' },
      });
      expect(response.statusCode).toBe(403);
      const body = JSON.parse(response.body);
      expect(body.errors).toBeUndefined();
      expect(JSON.stringify(body)).not.toContain('caseNotes');
    });

    it('HL-O9: a guardian (no health role) also gets 403 before validation', async () => {
      healthOfficerContext.roles = ['guardian'];
      healthOfficerContext.guardianOfStudentIds = ['a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'];
      const response = await app.inject({
        method: 'POST',
        url: '/health/counselling/sessions',
        payload: {},
      });
      expect(response.statusCode).toBe(403);
    });

    it('HL-O9: a health role with an invalid body still gets 400 VALIDATION_ERROR', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/health/counselling/sessions',
        payload: { studentId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d' },
      });
      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).code).toBe('VALIDATION_ERROR');
    });

    // PRC-L316 (10a): counsellorId is an FK-id field too — failing-first
    // before the UUID pattern was added to CreateCounsellingSessionSchema.
    it('PRC-L316: returns 400 VALIDATION_ERROR for a non-UUID counsellorId', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/health/counselling/sessions',
        payload: {
          studentId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
          counsellorId: 'not-a-uuid',
          sessionDate: '2024-03-20',
          sessionType: 'individual',
          reason: 'Exam anxiety',
          caseNotes: 'Discussed coping strategies',
          followUpRequired: false,
          status: 'completed',
        },
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.code).toBe('VALIDATION_ERROR');
    });
  });

  describe('GET /health/counselling/sessions/student/:studentId pagination (PRC-L114)', () => {
    it('returns 400 VALIDATION_ERROR for pageSize=99999', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/health/counselling/sessions/student/a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d?pageSize=99999',
      });
      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).code).toBe('VALIDATION_ERROR');
    });
  });

  describe('POST /health/special-needs/referrals', () => {
    // PRC-L316 (10a): diagnosisId is an FK-id field — failing-first before
    // the UUID pattern was added to CreateReferralSchema.
    it('PRC-L316: returns 400 VALIDATION_ERROR for a non-UUID diagnosisId', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/health/special-needs/referrals',
        payload: {
          studentId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
          diagnosisId: 'not-a-uuid',
          referralDate: '2024-03-15',
          referredBy: 'Dr A',
          referredTo: 'Clinic',
          reason: 'Follow-up',
          status: 'pending',
        },
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.code).toBe('VALIDATION_ERROR');
    });
  });

  describe('POST /health/screening-programs', () => {
    it('creates a screening program', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/health/screening-programs',
        payload: {
          name: 'Grade 1 Vision Screening',
          gradeLevel: 'Grade 1',
          academicPeriodId: 'c3d4e5f6-a7b8-4c9d-0e1f-2a3b4c5d6e7f',
          assessmentTypes: ['vision', 'hearing'],
          status: 'planned',
        },
      });

      expect(response.statusCode).toBe(201);
      const body = JSON.parse(response.body);
      expect(body.name).toBe('Grade 1 Vision Screening');
      expect(body.assessmentTypes).toEqual(['vision', 'hearing']);
    });
  });

  describe('GET /health/screening-programs', () => {
    it('lists screening programs with grade filter', async () => {
      await app.inject({
        method: 'POST',
        url: '/health/screening-programs',
        payload: {
          name: 'Grade 1 Vision',
          gradeLevel: 'Grade 1',
          academicPeriodId: 'c3d4e5f6-a7b8-4c9d-0e1f-2a3b4c5d6e7f',
          assessmentTypes: ['vision'],
          status: 'planned',
        },
      });

      const response = await app.inject({
        method: 'GET',
        url: '/health/screening-programs?gradeLevel=Grade 1',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.data).toHaveLength(1);
    });
  });

  describe('GET /health/dsar/:studentId (G-734)', () => {
    const studentId = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';

    it('exports a PHI package for an authorized health officer', async () => {
      await app.inject({
        method: 'POST',
        url: '/health/measurements',
        payload: {
          studentId,
          date: '2024-03-15',
          height: 165,
          weight: 55,
        },
      });
      await app.inject({
        method: 'POST',
        url: '/health/allergies',
        payload: {
          studentId,
          allergyType: 'food',
          description: 'Peanut allergy',
          severity: 'severe',
          reaction: 'Anaphylaxis',
        },
      });

      const response = await app.inject({
        method: 'GET',
        url: `/health/dsar/${studentId}`,
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.subjectId).toBe(studentId);
      expect(body.tenantId).toBe('tenant-001');
      expect(body.sections.measurements).toHaveLength(1);
      expect(body.sections.allergies).toHaveLength(1);
      expect(body.exportedAt).toBeDefined();
    });

    it('denies DSAR export when the caller lacks health access', async () => {
      // Override access context for this request path via a fresh app hook is
      // heavy — instead swap the decorated context for this inject by
      // temporarily mutating the shared context object.
      healthOfficerContext.roles = [];
      const response = await app.inject({
        method: 'GET',
        url: `/health/dsar/${studentId}`,
      });
      healthOfficerContext.roles = ['health_officer'];
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
    });
  });

  // HL-O2: the server always records the signed-in user as the reporter (PRC-M520), so
  // the web form no longer sends reportedBy; the body field is optional and ignored.
  describe('POST /health/incidents reporter (HL-O2)', () => {
    const visit = {
      studentId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
      incidentAt: '2024-09-01T10:00:00.000Z',
      category: 'clinic_visit',
      severity: 'low',
    };

    it('accepts a visit without reportedBy and records the signed-in user', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/health/incidents',
        payload: visit,
      });
      expect(response.statusCode).toBe(201);
      expect(JSON.parse(response.body).reportedBy).toBe('user-health-officer');
    });

    it('still ignores a client-supplied reportedBy', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/health/incidents',
        payload: { ...visit, reportedBy: 'SPOOFED-other-staff' },
      });
      expect(response.statusCode).toBe(201);
      expect(JSON.parse(response.body).reportedBy).toBe('user-health-officer');
    });
  });

  describe('GET /health/vaccinations opt-in paging (PRC-L408)', () => {
    beforeEach(async () => {
      for (const dose of [1, 2, 3]) {
        await app.inject({
          method: 'POST',
          url: '/health/vaccinations',
          payload: {
            studentId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
            vaccineName: 'MMR',
            doseNumber: dose,
            dateAdministered: '2024-06-01',
          },
        });
      }
    });

    it('returns every row in the frozen { data } shape without paging parameters', async () => {
      const response = await app.inject({ method: 'GET', url: '/health/vaccinations' });
      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(Object.keys(body)).toEqual(['data']);
      expect(body.data).toHaveLength(3);
    });

    it('returns one page with totals when page/pageSize are sent', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/health/vaccinations?page=2&pageSize=2',
      });
      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.data).toHaveLength(1);
      expect(body.meta).toEqual({ page: 2, pageSize: 2, totalItems: 3, totalPages: 2 });
    });

    it('rejects pageSize above 100', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/health/vaccinations?pageSize=101',
      });
      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).code).toBe('VALIDATION_ERROR');
    });
  });

  // HL-O3 follow-up: the registers now audit, so in fail-closed production an auditor
  // failure reaches sendError. The body must not carry the driver/constraint text.
  describe('register reads when the PHI auditor fails (HL-O3)', () => {
    const driverText =
      'insert violates foreign key constraint "health_phi_access_log_tenant_id_fkey"';
    beforeEach(async () => {
      await app.inject({
        method: 'POST',
        url: '/health/vaccinations',
        payload: {
          studentId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
          vaccineName: 'MMR',
          doseNumber: 1,
          dateAdministered: '2024-06-01',
        },
      });
      await app.inject({
        method: 'POST',
        url: '/health/incidents',
        payload: {
          studentId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
          incidentAt: '2024-09-01T10:00:00.000Z',
          category: 'clinic_visit',
          severity: 'low',
        },
      });
      repository.logPhiAccess = async () => {
        throw new Error(driverText);
      };
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('ALLOW_PHI_AUDIT_DEGRADE', '');
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });
    for (const url of ['/health/vaccinations', '/health/incidents']) {
      it(`GET ${url} returns a fixed 503 body without the auditor error text`, async () => {
        const response = await app.inject({ method: 'GET', url });
        expect(response.statusCode).toBe(503);
        expect(JSON.parse(response.body)).toEqual({
          code: 'PHI_AUDIT_UNAVAILABLE',
          message: 'Health records are temporarily unavailable. Please try again later.',
          statusCode: 503,
        });
        expect(response.body).not.toMatch(/constraint|fkey|auditor/i);
      });
    }
  });
  describe('GET /health/phi-access (PRD-005 deny)', () => {
    it('returns 403 when caller lacks health admin role', async () => {
      healthOfficerContext.roles = ['teacher'];
      const response = await app.inject({
        method: 'GET',
        url: '/health/phi-access',
      });
      healthOfficerContext.roles = ['health_officer'];
      expect(response.statusCode).toBe(403);
    });
  });

  describe('Health PHI break-glass field ACL (P0-09)', () => {
    const studentId = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
    const sensitiveNotes = 'Discussed coping strategies — confidential';

    it('redacts counselling caseNotes without grant; unredacts after dual-control approve', async () => {
      repository.setStudentInstitution('tenant-001', studentId, 'inst-route-1');

      await app.inject({
        method: 'POST',
        url: '/health/counselling/sessions',
        payload: {
          studentId,
          counsellorId: 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e',
          sessionDate: '2024-03-20',
          sessionType: 'individual',
          reason: 'Exam anxiety',
          caseNotes: sensitiveNotes,
          followUpRequired: false,
          status: 'completed',
        },
      });

      const denied = await app.inject({
        method: 'GET',
        url: `/health/counselling/sessions/student/${studentId}`,
      });
      expect(denied.statusCode).toBe(200);
      const deniedBody = JSON.parse(denied.body);
      expect(deniedBody.data[0].caseNotes).toBe('[REDACTED]');

      healthOfficerContext.userId = 'user-requester';
      healthOfficerContext.roles = ['counsellor'];
      healthOfficerContext.institutionIds = ['inst-route-1'];
      healthOfficerContext.purpose = 'treatment';
      const createBg = await app.inject({
        method: 'POST',
        url: '/health/break-glass',
        payload: {
          studentId,
          fieldPath: 'counselling.case_notes',
          justification: 'Need plaintext case notes for safeguarding case conference',
          durationMinutes: 60,
        },
      });
      expect(createBg.statusCode).toBe(201);
      const grant = JSON.parse(createBg.body);
      expect(grant.status).toBe('pending');

      healthOfficerContext.userId = 'user-approver';
      healthOfficerContext.roles = ['health_admin'];
      const approve = await app.inject({
        method: 'POST',
        url: `/health/break-glass/${grant.id}/approve`,
      });
      expect(approve.statusCode).toBe(200);
      expect(JSON.parse(approve.body).status).toBe('approved');

      healthOfficerContext.userId = 'user-requester';
      healthOfficerContext.roles = ['counsellor'];
      healthOfficerContext.institutionIds = ['inst-route-1'];
      healthOfficerContext.purpose = 'treatment';
      const allowed = await app.inject({
        method: 'GET',
        url: `/health/counselling/sessions/student/${studentId}`,
      });
      expect(allowed.statusCode).toBe(200);
      const allowedBody = JSON.parse(allowed.body);
      expect(allowedBody.data[0].caseNotes).toBe(sensitiveNotes);

      healthOfficerContext.roles = ['health_admin'];
      const audit = await app.inject({
        method: 'GET',
        url: `/health/phi-access?studentId=${studentId}`,
      });
      expect(audit.statusCode).toBe(200);
      const auditBody = JSON.parse(audit.body);
      const unredact = (
        auditBody.data as Array<{ resourceType: string; breakGlassId: string | null }>
      ).find((row) => row.resourceType === 'counselling_session.case_notes');
      expect(unredact?.breakGlassId).toBe(grant.id);
    });

    it('rejects self-approval on break-glass route', async () => {
      repository.setStudentInstitution('tenant-001', studentId, 'inst-route-1');
      healthOfficerContext.userId = 'user-same';
      healthOfficerContext.roles = ['counsellor'];
      healthOfficerContext.institutionIds = ['inst-route-1'];
      const createBg = await app.inject({
        method: 'POST',
        url: '/health/break-glass',
        payload: {
          studentId,
          fieldPath: 'counselling.case_notes',
          justification: 'Need plaintext case notes for safeguarding case conference',
        },
      });
      expect(createBg.statusCode).toBe(201);
      const grant = JSON.parse(createBg.body);
      healthOfficerContext.roles = ['health_admin', 'counsellor'];
      const approve = await app.inject({
        method: 'POST',
        url: `/health/break-glass/${grant.id}/approve`,
      });
      expect(approve.statusCode).toBeGreaterThanOrEqual(400);
    });
  });
});
