/**
 * Institution Routes
 *
 * POST   /institutions       - Create a new institution
 * PUT    /institutions/:id   - Update an institution
 * POST   /institutions/:id/deactivate - Deactivate an institution
 * POST   /institutions/:id/reactivate - Reactivate an inactive institution
 * GET    /institutions       - List institutions (paginated, filterable)
 * GET    /institutions/lookups - Type / sector / ownership catalogue (PRC-M290)
 * GET    /institutions/:id   - Get a single institution
 */
import { AppError } from '@proctira/common';
import { validate, validateQuery } from '@proctira/validation';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';

import type { InstitutionService, InstitutionStatusAuditContext } from './institution-service.js';
import {
  CreateInstitutionSchema,
  UpdateInstitutionSchema,
  DeactivateInstitutionSchema,
  ReactivateInstitutionSchema,
  InstitutionParamsSchema,
  InstitutionListQuerySchema,
  type CreateInstitutionInput,
  type UpdateInstitutionInput,
  type DeactivateInstitutionInput,
  type ReactivateInstitutionInput,
  type InstitutionListQuery,
  type InstitutionParams,
} from './schemas.js';

/**
 * Options for registering institution routes.
 */
export interface InstitutionRoutesOptions {
  institutionService: InstitutionService;
  /** Route prefix (default: '/institutions') */
  prefix?: string;
}

/**
 * Formats an institution entity to the API response shape.
 */
interface StatusAuditRecorder {
  recordAudit: (input: {
    tenantId: string;
    entityType: string;
    entityId: string;
    operation: 'UPDATE';
    userId: string;
    userName: string;
    ipAddress: string;
    beforeValues: Record<string, unknown>;
    afterValues: Record<string, unknown>;
    metadata: Record<string, unknown>;
  }) => Promise<unknown>;
}

type StatusAuditUser = { sub?: string; displayName?: string; email?: string };

function statusAuditUser(request: FastifyRequest): StatusAuditUser | undefined {
  return (request as FastifyRequest & { user?: StatusAuditUser }).user;
}

/** PRC-L326: 401 when an audited status change has no verified actor (fail closed). */
function auditActorRequired(): AppError {
  return new AppError(
    'An authenticated actor is required to change institution status',
    'UNAUTHORIZED',
    401,
  );
}

/**
 * PRC-L326: verified caller for the same-transaction status audit, or null
 * when the request carries no `sub`.
 */
function statusAuditContext(
  request: FastifyRequest,
  reason: string,
): InstitutionStatusAuditContext | null {
  const user = statusAuditUser(request);
  if (!user?.sub) return null;
  return {
    actorId: user.sub,
    actorName: user.displayName ?? user.email ?? user.sub,
    ipAddress: request.ip || '0.0.0.0',
    reason,
  };
}

/**
 * Post-hoc status audit for a repository that cannot audit in-transaction
 * (in-memory dev/test): persists actor, reason, and before/after status when
 * the gateway audit service is decorated. Deactivate does not emit an outbox
 * or plugin event, so reactivate does not either. A missing decorator
 * (package route tests) skips the write.
 *
 * PRC-L326 (owner decision 2026-11-21, fail-closed): an audit failure or a
 * missing actor is no longer logged-and-swallowed; it fails the request. The
 * Postgres path writes the row in the status-change transaction instead
 * ({@link InstitutionService.supportsTransactionalStatusAudit}), so there a
 * failed audit write also rolls the status change back.
 */
async function recordInstitutionStatusAudit(
  fastify: FastifyInstance,
  request: FastifyRequest,
  input: {
    tenantId: string;
    institutionId: string;
    action: 'institution.deactivate' | 'institution.reactivate';
    reason: string;
    beforeStatus: string;
    afterStatus: string;
    beforeReason: string | null;
    afterReason: string | null;
  },
): Promise<void> {
  const audit = (fastify as FastifyInstance & { auditService?: StatusAuditRecorder }).auditService;
  if (!audit?.recordAudit) return;
  const user = statusAuditUser(request);
  if (!user?.sub) throw auditActorRequired();
  await audit.recordAudit({
    tenantId: input.tenantId,
    entityType: 'institution',
    entityId: input.institutionId,
    operation: 'UPDATE',
    userId: user.sub,
    userName: user.displayName ?? user.email ?? user.sub,
    ipAddress: request.ip || '0.0.0.0',
    beforeValues: {
      status: input.beforeStatus,
      deactivationReason: input.beforeReason,
    },
    afterValues: {
      status: input.afterStatus,
      deactivationReason: input.afterReason,
      reason: input.reason,
    },
    metadata: {
      action: input.action,
      reason: input.reason,
      actorId: user.sub,
    },
  });
}

/**
 * PRC-L326: resolves the audit path before anything is changed. Returns the
 * context for the service call when the repository audits in-transaction, and
 * undefined for the post-hoc path. Throws 401 (fail closed, nothing changed)
 * when an audited status change has no verified actor.
 */
function resolveStatusAudit(
  fastify: FastifyInstance,
  institutionService: InstitutionService,
  request: FastifyRequest,
  reason: string,
): InstitutionStatusAuditContext | undefined {
  const ctx = statusAuditContext(request, reason);
  if (institutionService.supportsTransactionalStatusAudit) {
    if (!ctx) throw auditActorRequired();
    return ctx;
  }
  const audit = (fastify as FastifyInstance & { auditService?: StatusAuditRecorder }).auditService;
  if (audit && !ctx) throw auditActorRequired();
  return undefined;
}

function formatInstitutionResponse(entity: {
  id: string;
  name: string;
  code: string;
  areaId: string;
  typeId: string;
  sectorId: string;
  ownershipId: string;
  status: string;
  latitude: number | null;
  longitude: number | null;
  address: string | null;
  contactPhone: string | null;
  contactEmail: string | null;
  deactivationReason: string | null;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: entity.id,
    name: entity.name,
    code: entity.code,
    areaId: entity.areaId,
    typeId: entity.typeId,
    sectorId: entity.sectorId,
    ownershipId: entity.ownershipId,
    status: entity.status,
    latitude: entity.latitude,
    longitude: entity.longitude,
    address: entity.address,
    contactPhone: entity.contactPhone,
    contactEmail: entity.contactEmail,
    deactivationReason: entity.deactivationReason,
    createdAt: entity.createdAt.toISOString(),
    updatedAt: entity.updatedAt.toISOString(),
  };
}

/**
 * Register institution routes on a Fastify instance.
 */
export async function registerInstitutionRoutes(
  fastify: FastifyInstance,
  options: InstitutionRoutesOptions,
): Promise<void> {
  const { institutionService, prefix = '/institutions' } = options;

  /**
   * POST /institutions
   * Create a new institution.
   */
  fastify.post(
    prefix,
    async function createHandler(
      request: FastifyRequest<{ Body: CreateInstitutionInput }>,
      reply: FastifyReply,
    ) {
      // Validate request body
      const result = validate(CreateInstitutionSchema, request.body);
      if (!result.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          statusCode: 400,
          errors: result.errors,
        });
      }

      const tenantId = (request as FastifyRequest & { tenantId?: string }).tenantId;
      if (!tenantId) {
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      }

      try {
        const institution = await institutionService.create(tenantId, result.data);
        return reply.status(201).send(formatInstitutionResponse(institution));
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  /**
   * PUT /institutions/:id
   * Update an existing institution.
   */
  fastify.put(
    `${prefix}/:id`,
    async function updateHandler(
      request: FastifyRequest<{ Params: InstitutionParams; Body: UpdateInstitutionInput }>,
      reply: FastifyReply,
    ) {
      // Validate params
      const paramsResult = validate(InstitutionParamsSchema, request.params);
      if (!paramsResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid institution ID',
          statusCode: 400,
          errors: paramsResult.errors,
        });
      }

      // Validate body
      const bodyResult = validate(UpdateInstitutionSchema, request.body);
      if (!bodyResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          statusCode: 400,
          errors: bodyResult.errors,
        });
      }

      const tenantId = (request as FastifyRequest & { tenantId?: string }).tenantId;
      if (!tenantId) {
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      }

      try {
        const institution = await institutionService.update(
          tenantId,
          paramsResult.data.id,
          bodyResult.data,
        );
        return reply.status(200).send(formatInstitutionResponse(institution));
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  /**
   * POST /institutions/:id/deactivate
   * Deactivate an institution (set status to INACTIVE).
   */
  fastify.post(
    `${prefix}/:id/deactivate`,
    async function deactivateHandler(
      request: FastifyRequest<{ Params: InstitutionParams; Body: DeactivateInstitutionInput }>,
      reply: FastifyReply,
    ) {
      // Validate params
      const paramsResult = validate(InstitutionParamsSchema, request.params);
      if (!paramsResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid institution ID',
          statusCode: 400,
          errors: paramsResult.errors,
        });
      }

      // Validate body
      const bodyResult = validate(DeactivateInstitutionSchema, request.body);
      if (!bodyResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          statusCode: 400,
          errors: bodyResult.errors,
        });
      }

      const tenantId = (request as FastifyRequest & { tenantId?: string }).tenantId;
      if (!tenantId) {
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      }

      try {
        const auditCtx = resolveStatusAudit(
          fastify,
          institutionService,
          request,
          bodyResult.data.reason,
        );
        const before = await institutionService.getById(tenantId, paramsResult.data.id);
        const institution = await institutionService.deactivate(
          tenantId,
          paramsResult.data.id,
          bodyResult.data.reason,
          auditCtx,
        );
        // PRC-L326: written in the status-change transaction when auditCtx is set.
        if (!auditCtx) {
          await recordInstitutionStatusAudit(fastify, request, {
            tenantId,
            institutionId: institution.id,
            action: 'institution.deactivate',
            reason: bodyResult.data.reason,
            beforeStatus: before.status,
            afterStatus: institution.status,
            beforeReason: before.deactivationReason,
            afterReason: institution.deactivationReason,
          });
        }
        return reply.status(200).send(formatInstitutionResponse(institution));
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  /**
   * POST /institutions/:id/reactivate
   * Reactivate an inactive institution (set status to ACTIVE).
   * Authorized as institution:update, same as deactivate.
   */
  fastify.post(
    `${prefix}/:id/reactivate`,
    async function reactivateHandler(
      request: FastifyRequest<{ Params: InstitutionParams; Body: ReactivateInstitutionInput }>,
      reply: FastifyReply,
    ) {
      const paramsResult = validate(InstitutionParamsSchema, request.params);
      if (!paramsResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid institution ID',
          statusCode: 400,
          errors: paramsResult.errors,
        });
      }

      const bodyResult = validate(ReactivateInstitutionSchema, request.body);
      if (!bodyResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          statusCode: 400,
          errors: bodyResult.errors,
        });
      }

      const tenantId = (request as FastifyRequest & { tenantId?: string }).tenantId;
      if (!tenantId) {
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      }

      try {
        const auditCtx = resolveStatusAudit(
          fastify,
          institutionService,
          request,
          bodyResult.data.reason,
        );
        const before = await institutionService.getById(tenantId, paramsResult.data.id);
        const institution = await institutionService.reactivate(
          tenantId,
          paramsResult.data.id,
          auditCtx,
        );
        // PRC-L326: written in the status-change transaction when auditCtx is set.
        if (!auditCtx) {
          await recordInstitutionStatusAudit(fastify, request, {
            tenantId,
            institutionId: institution.id,
            action: 'institution.reactivate',
            reason: bodyResult.data.reason,
            beforeStatus: before.status,
            afterStatus: institution.status,
            beforeReason: before.deactivationReason,
            afterReason: institution.deactivationReason,
          });
        }
        return reply.status(200).send(formatInstitutionResponse(institution));
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  /**
   * GET /institutions
   * List institutions with pagination and filtering.
   */
  fastify.get(
    prefix,
    async function listHandler(
      request: FastifyRequest<{ Querystring: InstitutionListQuery }>,
      reply: FastifyReply,
    ) {
      const tenantId = (request as FastifyRequest & { tenantId?: string }).tenantId;
      if (!tenantId) {
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      }

      // PRC-L126: validate + coerce the query (strings → numbers) before it reaches Prisma.
      const parsed = validateQuery(InstitutionListQuerySchema, request.query ?? {});
      if (!parsed.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid list query',
          statusCode: 400,
          errors: parsed.errors,
        });
      }
      const query = parsed.data;
      const page = query.page ?? 1;
      const pageSize = query.pageSize ?? 20;
      const sortBy = query.sortBy ?? 'name';
      const sortOrder = query.sortOrder ?? 'asc';

      const result = await institutionService.list(
        tenantId,
        {
          areaId: query.areaId,
          status: query.status,
          search: query.search,
        },
        { page, pageSize, sortBy, sortOrder },
      );

      return reply.status(200).send({
        data: result.data.map(formatInstitutionResponse),
        meta: result.meta,
      });
    },
  );

  /**
   * GET /institutions/lookups
   * PRC-M290 / PRC-M155: type, sector and ownership catalogue (db/sql/381) for
   * the institution form. Registered before `/:id`; the static segment wins.
   */
  fastify.get(`${prefix}/lookups`, async function lookupsHandler(request, reply) {
    const tenantId = (request as FastifyRequest & { tenantId?: string }).tenantId;
    if (!tenantId) {
      return reply.status(400).send({
        code: 'TENANT_REQUIRED',
        message: 'Tenant context is required',
        statusCode: 400,
      });
    }
    return reply.status(200).send(await institutionService.listLookups(tenantId));
  });

  /**
   * GET /institutions/:id
   * Get a single institution by ID.
   */
  fastify.get(
    `${prefix}/:id`,
    async function getHandler(
      request: FastifyRequest<{ Params: InstitutionParams }>,
      reply: FastifyReply,
    ) {
      // Validate params
      const paramsResult = validate(InstitutionParamsSchema, request.params);
      if (!paramsResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid institution ID',
          statusCode: 400,
          errors: paramsResult.errors,
        });
      }

      const tenantId = (request as FastifyRequest & { tenantId?: string }).tenantId;
      if (!tenantId) {
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      }

      try {
        const institution = await institutionService.getById(tenantId, paramsResult.data.id);
        return reply.status(200).send(formatInstitutionResponse(institution));
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );
}
