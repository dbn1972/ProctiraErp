/**
 * Health Routes
 *
 * Registers all health-related Fastify routes:
 * - POST/GET/PUT/DELETE /health/measurements
 * - POST/GET/PUT/DELETE /health/allergies
 * - POST/GET/PUT/DELETE /health/conditions
 * - POST/GET/PUT/DELETE /health/vaccinations
 * - POST/GET/PUT/DELETE /health/insurance
 * - POST/GET /health/special-needs/assessments
 * - POST/GET /health/special-needs/diagnoses
 * - POST/GET/PUT /health/special-needs/referrals
 * - POST/GET/PUT /health/special-needs/accommodation-plans
 * - POST/GET/PUT /health/counselling/sessions
 * - POST/GET/PUT /health/screening-programs
 *
 * Requirements:
 * - 12.1: Health data CRUD
 * - 12.2: Special needs management
 * - 12.3: Counselling session management
 * - 12.4: Access control
 * - 12.5: Screening programs
 */
import { appendAuditEntryOnClient, toCreateAuditLogInput } from '@proctira/backend-audit';
import { AppError, ForbiddenError, UnauthenticatedError } from '@proctira/common';
import type { PgQueryable } from '@proctira/database';
import {
  resolveOptInPagination,
  resolvePaginationQuery,
  sliceToPage,
  validate,
} from '@proctira/validation';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';

import {
  isSchoolBoundHealthActor,
  isTenantWideHealthActor,
  type HealthService,
  type HealthAccessContext,
} from './health-service.js';
import { isPgPhiEnabled } from './pg-phi-store.js';
import { PhiAuditUnavailableError } from './phi-read-audit.js';
import {
  CreateMeasurementSchema,
  UpdateMeasurementSchema,
  CreateAllergySchema,
  UpdateAllergySchema,
  CreateConditionSchema,
  UpdateConditionSchema,
  CreateVaccinationSchema,
  UpdateVaccinationSchema,
  CreateNurseIncidentSchema,
  CreateInsuranceSchema,
  UpdateInsuranceSchema,
  CreateSpecialNeedsAssessmentSchema,
  CreateDiagnosisSchema,
  CreateReferralSchema,
  UpdateReferralSchema,
  CreateAccommodationPlanSchema,
  UpdateAccommodationPlanSchema,
  CreateCounsellingSessionSchema,
  UpdateCounsellingSessionSchema,
  CreateHealthBreakGlassRequestSchema,
  CreateScreeningProgramSchema,
  UpdateScreeningProgramSchema,
  UuidParamsSchema,
  StudentParamsSchema,
} from './schemas.js';

export interface HealthRoutesOptions {
  healthService: HealthService;
  prefix?: string;
}

/**
 * Extracts tenant ID from request.
 */
function getTenantId(request: FastifyRequest): string | null {
  return (request as FastifyRequest & { tenantId?: string }).tenantId ?? null;
}

/**
 * Extracts health access context from request.
 * In production, this would come from the authenticated user's JWT claims.
 */
function getAccessContext(request: FastifyRequest): HealthAccessContext {
  const user = (request as FastifyRequest & { healthAccessContext?: HealthAccessContext })
    .healthAccessContext;
  if (user) return user;
  // Default: no access (will be overridden by auth middleware in production)
  return { userId: '', roles: [], guardianOfStudentIds: [] };
}

/**
 * PRC-L114: replaces the inline `{ page: Number(query.page) || 1, pageSize:
 * Number(query.pageSize) || 20 }` that silently accepted any value (including
 * pageSize:99999 or page:-1) with the shared, already-tested
 * resolvePaginationQuery helper. Returns a 400-shaped error object on failure
 * (caller sends it directly); returns the resolved { page, pageSize } on
 * success.
 */
function resolveListPagination(
  request: FastifyRequest,
):
  | { page: number; pageSize: number }
  | { statusCode: 400; code: string; message: string; errors: unknown } {
  const result = resolvePaginationQuery(request.query as Record<string, unknown>);
  if (!result.success) {
    return {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Invalid pagination parameters',
      errors: result.errors,
    };
  }
  const data = result.data as { page: number; pageSize: number };
  return { page: data.page, pageSize: data.pageSize };
}

/** Same Symbol.for key as api-gateway mutation-audit (W1-SEC-10 COMPLETE). */
const MUTATION_AUDIT_COMMITTED = Symbol.for('proctira.mutationAuditCommitted');

function markRegulatedMutationAuditCommitted(request: FastifyRequest): void {
  (request as FastifyRequest & { [MUTATION_AUDIT_COMMITTED]?: boolean })[MUTATION_AUDIT_COMMITTED] =
    true;
}

function buildPhiWriteAuditBinder(
  request: FastifyRequest,
  tenantId: string,
  opts: {
    path: string;
    regulated: string;
    idField: string;
    /**
     * W1-SEC: defaults to 'CREATE' so every pre-existing call site (which
     * never passed this) keeps recording exactly what it always recorded.
     * Update/delete call sites pass 'UPDATE'/'DELETE' explicitly below.
     */
    operation?: 'CREATE' | 'UPDATE' | 'DELETE';
  },
) {
  if (!isPgPhiEnabled()) return undefined;
  const access = getAccessContext(request);
  const user = (
    request as FastifyRequest & { user?: { sub?: string; displayName?: string; email?: string } }
  ).user;
  // PRC-L115: a PHI write is never attributed to 'anonymous'. Without an
  // authenticated actor the write is refused before it starts (401).
  const actorId = user?.sub?.trim() || access.userId?.trim() || '';
  if (!actorId) {
    throw new UnauthenticatedError('An authenticated actor is required to write health records');
  }
  const actorName = user?.displayName?.trim() || user?.email?.trim() || actorId;
  const operation = opts.operation ?? 'CREATE';
  // Topic 7 Option A: record ids plus the names of the submitted fields, never their values.
  const body = request.body;
  const fields =
    body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body).sort() : [];
  return {
    appendAuditInTxn: async (client: PgQueryable, entity: { id: string }) => {
      await appendAuditEntryOnClient(
        client,
        toCreateAuditLogInput({
          tenantId,
          entityType: 'health_record',
          entityId: entity.id,
          operation,
          userId: actorId,
          userName: actorName,
          ipAddress: request.ip,
          beforeValues: operation === 'CREATE' ? null : { [opts.idField]: entity.id },
          afterValues: {
            path: opts.path,
            [opts.idField]: entity.id,
            fields,
          },
          metadata: {
            method: request.method,
            path: request.url.split('?')[0] ?? request.url,
            regulated: opts.regulated,
            atomic: true,
          },
        }),
      );
      markRegulatedMutationAuditCommitted(request);
    },
  };
}

function buildMeasurementAuditBinder(
  request: FastifyRequest,
  tenantId: string,
  operation?: 'CREATE' | 'UPDATE' | 'DELETE',
) {
  return buildPhiWriteAuditBinder(request, tenantId, {
    path: '/api/v1/health/measurements',
    regulated: 'health.measurement',
    idField: 'measurementId',
    operation,
  });
}

function buildAllergyAuditBinder(
  request: FastifyRequest,
  tenantId: string,
  operation?: 'CREATE' | 'UPDATE' | 'DELETE',
) {
  return buildPhiWriteAuditBinder(request, tenantId, {
    path: '/api/v1/health/allergies',
    regulated: 'health.allergy',
    idField: 'allergyId',
    operation,
  });
}

function buildConditionAuditBinder(
  request: FastifyRequest,
  tenantId: string,
  operation?: 'CREATE' | 'UPDATE' | 'DELETE',
) {
  return buildPhiWriteAuditBinder(request, tenantId, {
    path: '/api/v1/health/conditions',
    regulated: 'health.condition',
    idField: 'conditionId',
    operation,
  });
}

function buildVaccinationAuditBinder(
  request: FastifyRequest,
  tenantId: string,
  operation?: 'CREATE' | 'UPDATE' | 'DELETE',
) {
  return buildPhiWriteAuditBinder(request, tenantId, {
    path: '/api/v1/health/vaccinations',
    regulated: 'health.vaccination',
    idField: 'vaccinationId',
    operation,
  });
}

function buildInsuranceAuditBinder(
  request: FastifyRequest,
  tenantId: string,
  operation?: 'CREATE' | 'UPDATE' | 'DELETE',
) {
  return buildPhiWriteAuditBinder(request, tenantId, {
    path: '/api/v1/health/insurance',
    regulated: 'health.insurance',
    idField: 'insuranceId',
    operation,
  });
}

function buildScreeningProgramAuditBinder(
  request: FastifyRequest,
  tenantId: string,
  operation?: 'CREATE' | 'UPDATE' | 'DELETE',
) {
  return buildPhiWriteAuditBinder(request, tenantId, {
    path: '/api/v1/health/screening-programs',
    regulated: 'health.screening_program',
    idField: 'screeningProgramId',
    operation,
  });
}

function buildNurseIncidentAuditBinder(request: FastifyRequest, tenantId: string) {
  return buildPhiWriteAuditBinder(request, tenantId, {
    path: '/api/v1/health/incidents',
    regulated: 'health.nurse_incident',
    idField: 'incidentId',
  });
}

function buildCounsellingSessionAuditBinder(
  request: FastifyRequest,
  tenantId: string,
  operation?: 'CREATE' | 'UPDATE' | 'DELETE',
) {
  return buildPhiWriteAuditBinder(request, tenantId, {
    path: '/api/v1/health/counselling/sessions',
    regulated: 'health.counselling_session',
    idField: 'counsellingSessionId',
    operation,
  });
}

function buildAssessmentAuditBinder(request: FastifyRequest, tenantId: string) {
  return buildPhiWriteAuditBinder(request, tenantId, {
    path: '/api/v1/health/special-needs/assessments',
    regulated: 'health.special_needs_assessment',
    idField: 'assessmentId',
  });
}

function buildDiagnosisAuditBinder(request: FastifyRequest, tenantId: string) {
  return buildPhiWriteAuditBinder(request, tenantId, {
    path: '/api/v1/health/special-needs/diagnoses',
    regulated: 'health.diagnosis',
    idField: 'diagnosisId',
  });
}

function buildReferralAuditBinder(
  request: FastifyRequest,
  tenantId: string,
  operation?: 'CREATE' | 'UPDATE' | 'DELETE',
) {
  return buildPhiWriteAuditBinder(request, tenantId, {
    path: '/api/v1/health/special-needs/referrals',
    regulated: 'health.referral',
    idField: 'referralId',
    operation,
  });
}

function buildAccommodationPlanAuditBinder(
  request: FastifyRequest,
  tenantId: string,
  operation?: 'CREATE' | 'UPDATE' | 'DELETE',
) {
  return buildPhiWriteAuditBinder(request, tenantId, {
    path: '/api/v1/health/special-needs/accommodation-plans',
    regulated: 'health.accommodation_plan',
    idField: 'accommodationPlanId',
    operation,
  });
}

/** PRC-M519/L115: break-glass approve/deny had no audit binder at all. */
function buildBreakGlassAuditBinder(
  request: FastifyRequest,
  tenantId: string,
  operation?: 'CREATE' | 'UPDATE' | 'DELETE',
) {
  return buildPhiWriteAuditBinder(request, tenantId, {
    path: '/api/v1/health/break-glass',
    regulated: 'health.break_glass',
    idField: 'breakGlassId',
    operation,
  });
}

function sendError(reply: FastifyReply, error: unknown) {
  if (error instanceof PhiAuditUnavailableError) {
    // Same fixed body as the gateway health plugin: auditor/driver detail stays in server logs.
    reply.log.error({ err: error }, 'PHI read audit unavailable; refusing PHI response');
    return reply.status(503).send({
      code: 'PHI_AUDIT_UNAVAILABLE',
      message: 'Health records are temporarily unavailable. Please try again later.',
      statusCode: 503,
    });
  }
  if (error instanceof AppError) {
    return reply.status(error.statusCode).send(error.toJSON());
  }
  throw error;
}

/**
 * Register all health routes on a Fastify instance.
 */
export async function registerHealthRoutes(
  fastify: FastifyInstance,
  options: HealthRoutesOptions,
): Promise<void> {
  const { healthService, prefix = '/health' } = options;

  // ─── Measurements ─────────────────────────────────────────────────────

  fastify.post(`${prefix}/measurements`, async (request: FastifyRequest, reply: FastifyReply) => {
    const result = validate(CreateMeasurementSchema, request.body);
    if (!result.success) {
      return reply.status(400).send({
        code: 'VALIDATION_ERROR',
        message: 'Validation failed',
        statusCode: 400,
        errors: result.errors,
      });
    }
    const tenantId = getTenantId(request);
    if (!tenantId)
      return reply
        .status(400)
        .send({ code: 'TENANT_REQUIRED', message: 'Tenant context is required', statusCode: 400 });
    try {
      const entity = await healthService.createMeasurement(
        tenantId,
        result.data,
        getAccessContext(request),
        buildMeasurementAuditBinder(request, tenantId),
      );
      return reply.status(201).send(entity);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  fastify.get(
    `${prefix}/measurements/student/:studentId`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = validate(StudentParamsSchema, request.params);
      if (!params.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid student ID',
          statusCode: 400,
          errors: params.errors,
        });
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      const pagination = resolveListPagination(request);
      if ('statusCode' in pagination) return reply.status(400).send(pagination);
      try {
        const result = await healthService.listMeasurements(
          tenantId,
          params.data.studentId,
          pagination,
          getAccessContext(request),
        );
        return reply.status(200).send(result);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.put(
    `${prefix}/measurements/:id`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = validate(UuidParamsSchema, request.params);
      if (!params.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid ID',
          statusCode: 400,
          errors: params.errors,
        });
      const body = validate(UpdateMeasurementSchema, request.body);
      if (!body.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          statusCode: 400,
          errors: body.errors,
        });
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      try {
        const entity = await healthService.updateMeasurement(
          tenantId,
          params.data.id,
          body.data,
          getAccessContext(request),
          buildMeasurementAuditBinder(request, tenantId, 'UPDATE'),
        );
        return reply.status(200).send(entity);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.delete(
    `${prefix}/measurements/:id`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = validate(UuidParamsSchema, request.params);
      if (!params.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid ID',
          statusCode: 400,
          errors: params.errors,
        });
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      try {
        await healthService.deleteMeasurement(
          tenantId,
          params.data.id,
          getAccessContext(request),
          buildMeasurementAuditBinder(request, tenantId, 'DELETE'),
        );
        return reply.status(204).send();
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  // ─── Allergies ────────────────────────────────────────────────────────

  fastify.post(`${prefix}/allergies`, async (request: FastifyRequest, reply: FastifyReply) => {
    const result = validate(CreateAllergySchema, request.body);
    if (!result.success)
      return reply.status(400).send({
        code: 'VALIDATION_ERROR',
        message: 'Validation failed',
        statusCode: 400,
        errors: result.errors,
      });
    const tenantId = getTenantId(request);
    if (!tenantId)
      return reply
        .status(400)
        .send({ code: 'TENANT_REQUIRED', message: 'Tenant context is required', statusCode: 400 });
    try {
      const entity = await healthService.createAllergy(
        tenantId,
        result.data,
        getAccessContext(request),
        buildAllergyAuditBinder(request, tenantId),
      );
      return reply.status(201).send(entity);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  fastify.get(
    `${prefix}/allergies/student/:studentId`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = validate(StudentParamsSchema, request.params);
      if (!params.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid student ID',
          statusCode: 400,
          errors: params.errors,
        });
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      const pagination = resolveListPagination(request);
      if ('statusCode' in pagination) return reply.status(400).send(pagination);
      try {
        const result = await healthService.listAllergies(
          tenantId,
          params.data.studentId,
          pagination,
          getAccessContext(request),
        );
        return reply.status(200).send(result);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.put(`${prefix}/allergies/:id`, async (request: FastifyRequest, reply: FastifyReply) => {
    const params = validate(UuidParamsSchema, request.params);
    if (!params.success)
      return reply.status(400).send({
        code: 'VALIDATION_ERROR',
        message: 'Invalid ID',
        statusCode: 400,
        errors: params.errors,
      });
    const body = validate(UpdateAllergySchema, request.body);
    if (!body.success)
      return reply.status(400).send({
        code: 'VALIDATION_ERROR',
        message: 'Validation failed',
        statusCode: 400,
        errors: body.errors,
      });
    const tenantId = getTenantId(request);
    if (!tenantId)
      return reply
        .status(400)
        .send({ code: 'TENANT_REQUIRED', message: 'Tenant context is required', statusCode: 400 });
    try {
      const entity = await healthService.updateAllergy(
        tenantId,
        params.data.id,
        body.data,
        getAccessContext(request),
        buildAllergyAuditBinder(request, tenantId, 'UPDATE'),
      );
      return reply.status(200).send(entity);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  fastify.delete(
    `${prefix}/allergies/:id`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = validate(UuidParamsSchema, request.params);
      if (!params.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid ID',
          statusCode: 400,
          errors: params.errors,
        });
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      try {
        await healthService.deleteAllergy(
          tenantId,
          params.data.id,
          getAccessContext(request),
          buildAllergyAuditBinder(request, tenantId, 'DELETE'),
        );
        return reply.status(204).send();
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  // ─── Conditions ───────────────────────────────────────────────────────

  fastify.post(`${prefix}/conditions`, async (request: FastifyRequest, reply: FastifyReply) => {
    const result = validate(CreateConditionSchema, request.body);
    if (!result.success)
      return reply.status(400).send({
        code: 'VALIDATION_ERROR',
        message: 'Validation failed',
        statusCode: 400,
        errors: result.errors,
      });
    const tenantId = getTenantId(request);
    if (!tenantId)
      return reply
        .status(400)
        .send({ code: 'TENANT_REQUIRED', message: 'Tenant context is required', statusCode: 400 });
    try {
      const entity = await healthService.createCondition(
        tenantId,
        result.data,
        getAccessContext(request),
        buildConditionAuditBinder(request, tenantId),
      );
      return reply.status(201).send(entity);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  fastify.get(
    `${prefix}/conditions/student/:studentId`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = validate(StudentParamsSchema, request.params);
      if (!params.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid student ID',
          statusCode: 400,
          errors: params.errors,
        });
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      const pagination = resolveListPagination(request);
      if ('statusCode' in pagination) return reply.status(400).send(pagination);
      try {
        const result = await healthService.listConditions(
          tenantId,
          params.data.studentId,
          pagination,
          getAccessContext(request),
        );
        return reply.status(200).send(result);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.put(`${prefix}/conditions/:id`, async (request: FastifyRequest, reply: FastifyReply) => {
    const params = validate(UuidParamsSchema, request.params);
    if (!params.success)
      return reply.status(400).send({
        code: 'VALIDATION_ERROR',
        message: 'Invalid ID',
        statusCode: 400,
        errors: params.errors,
      });
    const body = validate(UpdateConditionSchema, request.body);
    if (!body.success)
      return reply.status(400).send({
        code: 'VALIDATION_ERROR',
        message: 'Validation failed',
        statusCode: 400,
        errors: body.errors,
      });
    const tenantId = getTenantId(request);
    if (!tenantId)
      return reply
        .status(400)
        .send({ code: 'TENANT_REQUIRED', message: 'Tenant context is required', statusCode: 400 });
    try {
      const entity = await healthService.updateCondition(
        tenantId,
        params.data.id,
        body.data,
        getAccessContext(request),
        buildConditionAuditBinder(request, tenantId, 'UPDATE'),
      );
      return reply.status(200).send(entity);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  fastify.delete(
    `${prefix}/conditions/:id`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = validate(UuidParamsSchema, request.params);
      if (!params.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid ID',
          statusCode: 400,
          errors: params.errors,
        });
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      try {
        await healthService.deleteCondition(
          tenantId,
          params.data.id,
          getAccessContext(request),
          buildConditionAuditBinder(request, tenantId, 'DELETE'),
        );
        return reply.status(204).send();
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  // ─── Vaccinations ─────────────────────────────────────────────────────

  fastify.post(`${prefix}/vaccinations`, async (request: FastifyRequest, reply: FastifyReply) => {
    const result = validate(CreateVaccinationSchema, request.body);
    if (!result.success)
      return reply.status(400).send({
        code: 'VALIDATION_ERROR',
        message: 'Validation failed',
        statusCode: 400,
        errors: result.errors,
      });
    const tenantId = getTenantId(request);
    if (!tenantId)
      return reply
        .status(400)
        .send({ code: 'TENANT_REQUIRED', message: 'Tenant context is required', statusCode: 400 });
    try {
      const entity = await healthService.createVaccination(
        tenantId,
        result.data,
        getAccessContext(request),
        buildVaccinationAuditBinder(request, tenantId),
      );
      return reply.status(201).send(entity);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  fastify.get(`${prefix}/vaccinations`, async (request: FastifyRequest, reply: FastifyReply) => {
    const tenantId = getTenantId(request);
    if (!tenantId)
      return reply
        .status(400)
        .send({ code: 'TENANT_REQUIRED', message: 'Tenant context is required', statusCode: 400 });
    // PRC-L408: opt-in paging (topic 11); without page/pageSize every row is returned.
    const paging = resolveOptInPagination(request.query as Record<string, unknown>);
    if (paging.paged === 'invalid')
      return reply.status(400).send({
        code: 'VALIDATION_ERROR',
        message: 'Invalid pagination parameters',
        statusCode: 400,
        errors: paging.errors,
      });
    try {
      const data = await healthService.listAllVaccinations(tenantId, getAccessContext(request));
      if (paging.paged) {
        return reply.status(200).send(sliceToPage(data, paging.page, paging.pageSize));
      }
      return reply.status(200).send({ data });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  fastify.get(
    `${prefix}/vaccinations/student/:studentId`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = validate(StudentParamsSchema, request.params);
      if (!params.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid student ID',
          statusCode: 400,
          errors: params.errors,
        });
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      const pagination = resolveListPagination(request);
      if ('statusCode' in pagination) return reply.status(400).send(pagination);
      try {
        const result = await healthService.listVaccinations(
          tenantId,
          params.data.studentId,
          pagination,
          getAccessContext(request),
        );
        return reply.status(200).send(result);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.put(
    `${prefix}/vaccinations/:id`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = validate(UuidParamsSchema, request.params);
      if (!params.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid ID',
          statusCode: 400,
          errors: params.errors,
        });
      const body = validate(UpdateVaccinationSchema, request.body);
      if (!body.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          statusCode: 400,
          errors: body.errors,
        });
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      try {
        const entity = await healthService.updateVaccination(
          tenantId,
          params.data.id,
          body.data,
          getAccessContext(request),
          buildVaccinationAuditBinder(request, tenantId, 'UPDATE'),
        );
        return reply.status(200).send(entity);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.delete(
    `${prefix}/vaccinations/:id`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = validate(UuidParamsSchema, request.params);
      if (!params.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid ID',
          statusCode: 400,
          errors: params.errors,
        });
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      try {
        await healthService.deleteVaccination(
          tenantId,
          params.data.id,
          getAccessContext(request),
          buildVaccinationAuditBinder(request, tenantId, 'DELETE'),
        );
        return reply.status(204).send();
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  // ─── Insurance ────────────────────────────────────────────────────────

  fastify.post(`${prefix}/insurance`, async (request: FastifyRequest, reply: FastifyReply) => {
    const result = validate(CreateInsuranceSchema, request.body);
    if (!result.success)
      return reply.status(400).send({
        code: 'VALIDATION_ERROR',
        message: 'Validation failed',
        statusCode: 400,
        errors: result.errors,
      });
    const tenantId = getTenantId(request);
    if (!tenantId)
      return reply
        .status(400)
        .send({ code: 'TENANT_REQUIRED', message: 'Tenant context is required', statusCode: 400 });
    try {
      const entity = await healthService.createInsurance(
        tenantId,
        result.data,
        getAccessContext(request),
        buildInsuranceAuditBinder(request, tenantId),
      );
      return reply.status(201).send(entity);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  fastify.get(
    `${prefix}/insurance/student/:studentId`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = validate(StudentParamsSchema, request.params);
      if (!params.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid student ID',
          statusCode: 400,
          errors: params.errors,
        });
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      const pagination = resolveListPagination(request);
      if ('statusCode' in pagination) return reply.status(400).send(pagination);
      try {
        const result = await healthService.listInsurance(
          tenantId,
          params.data.studentId,
          pagination,
          getAccessContext(request),
        );
        return reply.status(200).send(result);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.put(`${prefix}/insurance/:id`, async (request: FastifyRequest, reply: FastifyReply) => {
    const params = validate(UuidParamsSchema, request.params);
    if (!params.success)
      return reply.status(400).send({
        code: 'VALIDATION_ERROR',
        message: 'Invalid ID',
        statusCode: 400,
        errors: params.errors,
      });
    const body = validate(UpdateInsuranceSchema, request.body);
    if (!body.success)
      return reply.status(400).send({
        code: 'VALIDATION_ERROR',
        message: 'Validation failed',
        statusCode: 400,
        errors: body.errors,
      });
    const tenantId = getTenantId(request);
    if (!tenantId)
      return reply
        .status(400)
        .send({ code: 'TENANT_REQUIRED', message: 'Tenant context is required', statusCode: 400 });
    try {
      const entity = await healthService.updateInsurance(
        tenantId,
        params.data.id,
        body.data,
        getAccessContext(request),
        buildInsuranceAuditBinder(request, tenantId, 'UPDATE'),
      );
      return reply.status(200).send(entity);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  fastify.delete(
    `${prefix}/insurance/:id`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = validate(UuidParamsSchema, request.params);
      if (!params.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid ID',
          statusCode: 400,
          errors: params.errors,
        });
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      try {
        await healthService.deleteInsurance(
          tenantId,
          params.data.id,
          getAccessContext(request),
          buildInsuranceAuditBinder(request, tenantId, 'DELETE'),
        );
        return reply.status(204).send();
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  // ─── Special Needs Assessments ────────────────────────────────────────

  fastify.post(
    `${prefix}/special-needs/assessments`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const result = validate(CreateSpecialNeedsAssessmentSchema, request.body);
      if (!result.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          statusCode: 400,
          errors: result.errors,
        });
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      try {
        const entity = await healthService.createAssessment(
          tenantId,
          result.data,
          getAccessContext(request),
          buildAssessmentAuditBinder(request, tenantId),
        );
        return reply.status(201).send(entity);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.get(
    `${prefix}/special-needs/assessments/student/:studentId`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = validate(StudentParamsSchema, request.params);
      if (!params.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid student ID',
          statusCode: 400,
          errors: params.errors,
        });
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      const pagination = resolveListPagination(request);
      if ('statusCode' in pagination) return reply.status(400).send(pagination);
      try {
        const result = await healthService.listAssessments(
          tenantId,
          params.data.studentId,
          pagination,
          getAccessContext(request),
        );
        return reply.status(200).send(result);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  // ─── Diagnoses ────────────────────────────────────────────────────────

  fastify.post(
    `${prefix}/special-needs/diagnoses`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const result = validate(CreateDiagnosisSchema, request.body);
      if (!result.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          statusCode: 400,
          errors: result.errors,
        });
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      try {
        const entity = await healthService.createDiagnosis(
          tenantId,
          result.data,
          getAccessContext(request),
          buildDiagnosisAuditBinder(request, tenantId),
        );
        return reply.status(201).send(entity);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.get(
    `${prefix}/special-needs/diagnoses/student/:studentId`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = validate(StudentParamsSchema, request.params);
      if (!params.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid student ID',
          statusCode: 400,
          errors: params.errors,
        });
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      const pagination = resolveListPagination(request);
      if ('statusCode' in pagination) return reply.status(400).send(pagination);
      try {
        const result = await healthService.listDiagnoses(
          tenantId,
          params.data.studentId,
          pagination,
          getAccessContext(request),
        );
        return reply.status(200).send(result);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  // ─── Referrals ────────────────────────────────────────────────────────

  fastify.post(
    `${prefix}/special-needs/referrals`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const result = validate(CreateReferralSchema, request.body);
      if (!result.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          statusCode: 400,
          errors: result.errors,
        });
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      try {
        const entity = await healthService.createReferral(
          tenantId,
          result.data,
          getAccessContext(request),
          buildReferralAuditBinder(request, tenantId),
        );
        return reply.status(201).send(entity);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.get(
    `${prefix}/special-needs/referrals/student/:studentId`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = validate(StudentParamsSchema, request.params);
      if (!params.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid student ID',
          statusCode: 400,
          errors: params.errors,
        });
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      const pagination = resolveListPagination(request);
      if ('statusCode' in pagination) return reply.status(400).send(pagination);
      try {
        const result = await healthService.listReferrals(
          tenantId,
          params.data.studentId,
          pagination,
          getAccessContext(request),
        );
        return reply.status(200).send(result);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.put(
    `${prefix}/special-needs/referrals/:id`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = validate(UuidParamsSchema, request.params);
      if (!params.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid ID',
          statusCode: 400,
          errors: params.errors,
        });
      const body = validate(UpdateReferralSchema, request.body);
      if (!body.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          statusCode: 400,
          errors: body.errors,
        });
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      try {
        const entity = await healthService.updateReferral(
          tenantId,
          params.data.id,
          body.data,
          getAccessContext(request),
          buildReferralAuditBinder(request, tenantId, 'UPDATE'),
        );
        return reply.status(200).send(entity);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  // ─── Accommodation Plans ──────────────────────────────────────────────

  fastify.post(
    `${prefix}/special-needs/accommodation-plans`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const result = validate(CreateAccommodationPlanSchema, request.body);
      if (!result.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          statusCode: 400,
          errors: result.errors,
        });
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      try {
        const entity = await healthService.createAccommodationPlan(
          tenantId,
          result.data,
          getAccessContext(request),
          buildAccommodationPlanAuditBinder(request, tenantId),
        );
        return reply.status(201).send(entity);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.get(
    `${prefix}/special-needs/accommodation-plans/student/:studentId`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = validate(StudentParamsSchema, request.params);
      if (!params.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid student ID',
          statusCode: 400,
          errors: params.errors,
        });
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      const pagination = resolveListPagination(request);
      if ('statusCode' in pagination) return reply.status(400).send(pagination);
      try {
        const result = await healthService.listAccommodationPlans(
          tenantId,
          params.data.studentId,
          pagination,
          getAccessContext(request),
        );
        return reply.status(200).send(result);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.put(
    `${prefix}/special-needs/accommodation-plans/:id`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = validate(UuidParamsSchema, request.params);
      if (!params.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid ID',
          statusCode: 400,
          errors: params.errors,
        });
      const body = validate(UpdateAccommodationPlanSchema, request.body);
      if (!body.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          statusCode: 400,
          errors: body.errors,
        });
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      try {
        const entity = await healthService.updateAccommodationPlan(
          tenantId,
          params.data.id,
          body.data,
          getAccessContext(request),
          buildAccommodationPlanAuditBinder(request, tenantId, 'UPDATE'),
        );
        return reply.status(200).send(entity);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  // ─── Counselling Sessions ─────────────────────────────────────────────

  fastify.post(
    `${prefix}/counselling/sessions`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      // HL-O9: refuse a caller with no health role before validating the body, so an
      // unauthorised role gets 403 and never the schema's field rules. The per-student
      // write check still runs in the service.
      const access = getAccessContext(request);
      if (!isTenantWideHealthActor(access) && !isSchoolBoundHealthActor(access)) {
        return sendError(
          reply,
          new ForbiddenError(
            "Access denied: not authorized to modify this student's health records",
          ),
        );
      }
      const result = validate(CreateCounsellingSessionSchema, request.body);
      if (!result.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          statusCode: 400,
          errors: result.errors,
        });
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      try {
        const entity = await healthService.createCounsellingSession(
          tenantId,
          result.data,
          access,
          buildCounsellingSessionAuditBinder(request, tenantId),
        );
        return reply.status(201).send(entity);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.get(
    `${prefix}/counselling/sessions/student/:studentId`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = validate(StudentParamsSchema, request.params);
      if (!params.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid student ID',
          statusCode: 400,
          errors: params.errors,
        });
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      const pagination = resolveListPagination(request);
      if ('statusCode' in pagination) return reply.status(400).send(pagination);
      try {
        const result = await healthService.listCounsellingSessions(
          tenantId,
          params.data.studentId,
          pagination,
          getAccessContext(request),
        );
        return reply.status(200).send(result);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.put(
    `${prefix}/counselling/sessions/:id`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = validate(UuidParamsSchema, request.params);
      if (!params.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid ID',
          statusCode: 400,
          errors: params.errors,
        });
      const body = validate(UpdateCounsellingSessionSchema, request.body);
      if (!body.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          statusCode: 400,
          errors: body.errors,
        });
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      try {
        const entity = await healthService.updateCounsellingSession(
          tenantId,
          params.data.id,
          body.data,
          getAccessContext(request),
          buildCounsellingSessionAuditBinder(request, tenantId, 'UPDATE'),
        );
        return reply.status(200).send(entity);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  // ─── Screening Programs ───────────────────────────────────────────────

  fastify.post(
    `${prefix}/screening-programs`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const result = validate(CreateScreeningProgramSchema, request.body);
      if (!result.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          statusCode: 400,
          errors: result.errors,
        });
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      try {
        const entity = await healthService.createScreeningProgram(
          tenantId,
          result.data,
          getAccessContext(request),
          buildScreeningProgramAuditBinder(request, tenantId),
        );
        return reply.status(201).send(entity);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.get(
    `${prefix}/screening-programs`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      const query = request.query as { gradeLevel?: string };
      const pagination = resolveListPagination(request);
      if ('statusCode' in pagination) return reply.status(400).send(pagination);
      try {
        const result = query.gradeLevel
          ? await healthService.listScreeningProgramsByGrade(
              tenantId,
              query.gradeLevel,
              pagination,
              getAccessContext(request),
            )
          : await healthService.listScreeningPrograms(
              tenantId,
              pagination,
              getAccessContext(request),
            );
        return reply.status(200).send(result);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.get(
    `${prefix}/screening-programs/:id`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = validate(UuidParamsSchema, request.params);
      if (!params.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid ID',
          statusCode: 400,
          errors: params.errors,
        });
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      try {
        const entity = await healthService.getScreeningProgram(
          tenantId,
          params.data.id,
          getAccessContext(request),
        );
        return reply.status(200).send(entity);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.put(
    `${prefix}/screening-programs/:id`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = validate(UuidParamsSchema, request.params);
      if (!params.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid ID',
          statusCode: 400,
          errors: params.errors,
        });
      const body = validate(UpdateScreeningProgramSchema, request.body);
      if (!body.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          statusCode: 400,
          errors: body.errors,
        });
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      try {
        const entity = await healthService.updateScreeningProgram(
          tenantId,
          params.data.id,
          body.data,
          getAccessContext(request),
          buildScreeningProgramAuditBinder(request, tenantId, 'UPDATE'),
        );
        return reply.status(200).send(entity);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  /** W1-SEC: screening programs had no delete route anywhere in this API. */
  fastify.delete(
    `${prefix}/screening-programs/:id`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = validate(UuidParamsSchema, request.params);
      if (!params.success)
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid ID',
          statusCode: 400,
          errors: params.errors,
        });
      const tenantId = getTenantId(request);
      if (!tenantId)
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      try {
        await healthService.deleteScreeningProgram(
          tenantId,
          params.data.id,
          getAccessContext(request),
          buildScreeningProgramAuditBinder(request, tenantId, 'DELETE'),
        );
        return reply.status(204).send();
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  // G-734 — DSAR export of student PHI package
  fastify.get(`${prefix}/dsar/:studentId`, async (request: FastifyRequest, reply: FastifyReply) => {
    const params = validate(StudentParamsSchema, {
      studentId: (request.params as { studentId?: string }).studentId,
    });
    if (!params.success) {
      return reply.status(400).send({
        code: 'VALIDATION_ERROR',
        message: 'Validation failed',
        statusCode: 400,
        errors: params.errors,
      });
    }
    const tenantId = getTenantId(request);
    if (!tenantId) {
      return reply.status(400).send({
        code: 'TENANT_REQUIRED',
        message: 'Tenant context is required',
        statusCode: 400,
      });
    }
    try {
      const pack = await healthService.exportStudentDsarPackage(
        tenantId,
        params.data.studentId,
        getAccessContext(request),
      );
      return reply.status(200).send(pack);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // ─── PHI access log viewer (Wave 10 Option B) ───────────────────────────

  fastify.get(`${prefix}/phi-access`, async (request: FastifyRequest, reply: FastifyReply) => {
    const tenantId = getTenantId(request);
    if (!tenantId) {
      return reply.status(400).send({
        code: 'TENANT_REQUIRED',
        message: 'Tenant context is required',
        statusCode: 400,
      });
    }
    const query = request.query as { studentId?: string; limit?: string };
    try {
      const data = await healthService.listPhiAccessLogs(tenantId, getAccessContext(request), {
        studentId: query.studentId,
        limit: query.limit ? Number(query.limit) : 100,
      });
      return reply.status(200).send({ data });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // ─── Health PHI break-glass (P0-09) — field dual-control, not platform-admin ─

  fastify.post(`${prefix}/break-glass`, async (request: FastifyRequest, reply: FastifyReply) => {
    const result = validate(CreateHealthBreakGlassRequestSchema, request.body);
    if (!result.success) {
      return reply.status(400).send({
        code: 'VALIDATION_ERROR',
        message: 'Validation failed',
        statusCode: 400,
        errors: result.errors,
      });
    }
    const tenantId = getTenantId(request);
    if (!tenantId) {
      return reply.status(400).send({
        code: 'TENANT_REQUIRED',
        message: 'Tenant context is required',
        statusCode: 400,
      });
    }
    try {
      const grant = await healthService.requestBreakGlass(
        tenantId,
        result.data,
        getAccessContext(request),
        buildBreakGlassAuditBinder(request, tenantId),
      );
      return reply.status(201).send(grant);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  fastify.get(`${prefix}/break-glass`, async (request: FastifyRequest, reply: FastifyReply) => {
    const tenantId = getTenantId(request);
    if (!tenantId) {
      return reply.status(400).send({
        code: 'TENANT_REQUIRED',
        message: 'Tenant context is required',
        statusCode: 400,
      });
    }
    const query = request.query as { studentId?: string; limit?: string };
    try {
      const data = await healthService.listBreakGlassGrants(tenantId, getAccessContext(request), {
        studentId: query.studentId,
        limit: query.limit ? Number(query.limit) : 100,
      });
      return reply.status(200).send({ data });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  fastify.post(
    `${prefix}/break-glass/:id/approve`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = validate(UuidParamsSchema, request.params);
      if (!params.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid ID',
          statusCode: 400,
          errors: params.errors,
        });
      }
      const tenantId = getTenantId(request);
      if (!tenantId) {
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      }
      try {
        const grant = await healthService.approveBreakGlass(
          tenantId,
          params.data.id,
          getAccessContext(request),
          buildBreakGlassAuditBinder(request, tenantId, 'UPDATE'),
        );
        return reply.status(200).send(grant);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.post(
    `${prefix}/break-glass/:id/deny`,
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = validate(UuidParamsSchema, request.params);
      if (!params.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid ID',
          statusCode: 400,
          errors: params.errors,
        });
      }
      const tenantId = getTenantId(request);
      if (!tenantId) {
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      }
      try {
        const grant = await healthService.denyBreakGlass(
          tenantId,
          params.data.id,
          getAccessContext(request),
          buildBreakGlassAuditBinder(request, tenantId, 'UPDATE'),
        );
        return reply.status(200).send(grant);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  // ─── Nurse incidents (Wave 10 Option B) ─────────────────────────────────

  fastify.post(`${prefix}/incidents`, async (request: FastifyRequest, reply: FastifyReply) => {
    const result = validate(CreateNurseIncidentSchema, request.body);
    if (!result.success) {
      return reply.status(400).send({
        code: 'VALIDATION_ERROR',
        message: 'Validation failed',
        statusCode: 400,
        errors: result.errors,
      });
    }
    const tenantId = getTenantId(request);
    if (!tenantId) {
      return reply.status(400).send({
        code: 'TENANT_REQUIRED',
        message: 'Tenant context is required',
        statusCode: 400,
      });
    }
    try {
      const entity = await healthService.createNurseIncident(
        tenantId,
        {
          ...result.data,
          severity: result.data.severity as 'low' | 'medium' | 'high' | 'critical',
        },
        getAccessContext(request),
        buildNurseIncidentAuditBinder(request, tenantId),
      );
      return reply.status(201).send({
        ...entity,
        incidentAt: entity.incidentAt.toISOString(),
        createdAt: entity.createdAt.toISOString(),
        updatedAt: entity.updatedAt.toISOString(),
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  fastify.get(`${prefix}/incidents`, async (request: FastifyRequest, reply: FastifyReply) => {
    const tenantId = getTenantId(request);
    if (!tenantId) {
      return reply.status(400).send({
        code: 'TENANT_REQUIRED',
        message: 'Tenant context is required',
        statusCode: 400,
      });
    }
    try {
      const rows = await healthService.listNurseIncidents(tenantId, getAccessContext(request));
      return reply.status(200).send({
        data: rows.map((entity) => ({
          ...entity,
          incidentAt: entity.incidentAt.toISOString(),
          createdAt: entity.createdAt.toISOString(),
          updatedAt: entity.updatedAt.toISOString(),
        })),
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });
}
