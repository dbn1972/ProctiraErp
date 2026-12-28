/**
 * Workflow Engine Routes
 *
 * POST   /workflows                          - Create a workflow definition
 * GET    /workflows                          - List workflow definitions
 * GET    /workflows/:id                      - Get a workflow definition
 * PUT    /workflows/:id                      - Update a workflow definition
 * DELETE /workflows/:id                      - Delete a workflow definition
 * POST   /workflows/instances                - Create a workflow instance
 * GET    /workflows/instances                - List workflow instances
 * GET    /workflows/instances/:instanceId    - Get a workflow instance
 * POST   /workflows/instances/:instanceId/transition - Transition a workflow instance
 * GET    /workflows/instances/:instanceId/audit      - Get transition audit history
 *
 * Requirements: 13.1, 13.2, 13.3, 13.4
 */
import { AppError } from '@proctira/common';
import { validate } from '@proctira/validation';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';

import {
  DEFAULT_RESTRICTED_ENTITY_TYPES,
  canSeeEntityType,
  maskInstance,
  type InstancePriority,
  type InstanceSlaStatus,
  type RestrictedEntityTypes,
} from './instance-visibility.js';
import {
  CreateWorkflowDefinitionSchema,
  UpdateWorkflowDefinitionSchema,
  CreateWorkflowInstanceSchema,
  TransitionRequestSchema,
  WorkflowDefinitionParamsSchema,
  WorkflowInstanceParamsSchema,
  WorkflowDefinitionListQuerySchema,
  WorkflowInstanceListQuerySchema,
  type CreateWorkflowDefinitionInput,
  type UpdateWorkflowDefinitionInput,
  type CreateWorkflowInstanceInput,
  type TransitionRequestInput,
  type WorkflowDefinitionParams,
  type WorkflowInstanceParams,
  type WorkflowDefinitionListQuery,
  type WorkflowInstanceListQuery,
} from './schemas.js';
import type {
  WorkflowDefinitionEntity,
  WorkflowInstanceEntity,
  TransitionAuditEntity,
} from './workflow-repository.js';
import type { TransitionActor, WorkflowService } from './workflow-service.js';

/**
 * Options for registering workflow routes.
 */
export interface WorkflowRoutesOptions {
  workflowService: WorkflowService;
  /** Route prefix (default: '/workflows') */
  prefix?: string;
  /** PRC-M491: entity type -> roles allowed to see it (default: disciplinary/counselling). */
  restrictedEntityTypes?: RestrictedEntityTypes;
}

/**
 * Formats a workflow definition entity to the API response shape.
 */
function formatDefinitionResponse(entity: WorkflowDefinitionEntity) {
  return {
    id: entity.id,
    tenantId: entity.tenantId,
    name: entity.name,
    entityType: entity.entityType,
    description: entity.description,
    states: entity.states,
    transitions: entity.transitions,
    escalationRules: entity.escalationRules,
    // PRC-M462: current version (structural edits create the next one).
    version: entity.version,
    createdAt: entity.createdAt.toISOString(),
    updatedAt: entity.updatedAt.toISOString(),
  };
}

/**
 * Formats a workflow instance entity to the API response shape.
 */
function formatInstanceResponse(entity: WorkflowInstanceEntity) {
  return {
    id: entity.id,
    workflowDefinitionId: entity.workflowDefinitionId,
    // PRC-M462: the definition version this instance runs.
    definitionVersion: entity.definitionVersion,
    entityType: entity.entityType,
    entityId: entity.entityId,
    currentStateId: entity.currentStateId,
    status: entity.status,
    metadata: entity.metadata,
    approvals: entity.approvals.map((a) => ({
      stateId: a.stateId,
      actorId: a.actorId,
      action: a.action,
      timestamp: a.timestamp.toISOString(),
    })),
    createdAt: entity.createdAt.toISOString(),
    updatedAt: entity.updatedAt.toISOString(),
  };
}

/**
 * Formats a transition audit entity to the API response shape.
 */
function formatAuditResponse(entity: TransitionAuditEntity) {
  return {
    id: entity.id,
    instanceId: entity.instanceId,
    fromStateId: entity.fromStateId,
    toStateId: entity.toStateId,
    action: entity.action,
    actorId: entity.actorId,
    comments: entity.comments,
    timestamp: entity.timestamp.toISOString(),
  };
}

/**
 * Extracts tenant ID from request.
 */
function getTenantId(request: FastifyRequest): string | null {
  return (request as FastifyRequest & { tenantId?: string }).tenantId ?? null;
}

/**
 * Role key the engine matches against `assigneeId` / restricted entity roles.
 *
 * The gateway's `request.user` is a `JwtPayload` whose `roles` are `RoleAssignment`
 * objects (`{ roleId, roleName, areaId, institutionId? }`). Workflow definitions and
 * `DEFAULT_RESTRICTED_ENTITY_TYPES` use role ids ('principal', 'counsellor'), so only the
 * stable `roleId` is used. `roleName` is tenant-editable display text and is deliberately
 * NOT matched, so a custom role named e.g. 'Principal' cannot act as the `principal` role.
 * Plain string roles are still accepted for callers/tests that put role ids in the token.
 */
function roleKeyOf(role: unknown): string | null {
  if (typeof role === 'string') return role.trim() || null;
  if (role !== null && typeof role === 'object' && 'roleId' in role) {
    const { roleId } = role;
    if (typeof roleId === 'string') return roleId.trim() || null;
  }
  return null;
}

/** PRC-M490: authenticated actor (JWT subject + roles) from the auth plugin. */
function getActor(request: FastifyRequest): TransitionActor | null {
  // Read as `unknown`: the gateway augments `request.user` as `JwtPayload`, standalone
  // servers/tests may not, so narrow structurally instead of trusting either shape.
  const user: unknown = (request as { user?: unknown }).user;
  if (user === null || typeof user !== 'object') return null;
  const sub: unknown = 'sub' in user ? user.sub : undefined;
  if (typeof sub !== 'string' || sub.length === 0) return null;
  const rawRoles: unknown = 'roles' in user ? user.roles : undefined;
  const roles = Array.isArray(rawRoles)
    ? [
        ...new Set(
          (rawRoles as unknown[]).map((r) => roleKeyOf(r)).filter((r): r is string => r !== null),
        ),
      ]
    : [];
  return { id: sub, roles };
}
/**
 * Register workflow routes on a Fastify instance.
 */
export async function registerWorkflowRoutes(
  fastify: FastifyInstance,
  options: WorkflowRoutesOptions,
): Promise<void> {
  const {
    workflowService,
    prefix = '/workflows',
    restrictedEntityTypes = DEFAULT_RESTRICTED_ENTITY_TYPES,
  } = options;

  // ─── Workflow Definition Routes ────────────────────────────────────────

  /**
   * POST /workflows
   * Create a new workflow definition.
   */
  fastify.post(
    prefix,
    async function createDefinitionHandler(
      request: FastifyRequest<{ Body: CreateWorkflowDefinitionInput }>,
      reply: FastifyReply,
    ) {
      const result = validate(CreateWorkflowDefinitionSchema, request.body);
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
        const definition = await workflowService.createDefinition(tenantId, result.data);
        return reply.status(201).send(formatDefinitionResponse(definition));
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  /**
   * GET /workflows
   * List workflow definitions with pagination.
   */
  fastify.get(
    prefix,
    async function listDefinitionsHandler(
      request: FastifyRequest<{ Querystring: WorkflowDefinitionListQuery }>,
      reply: FastifyReply,
    ) {
      const tenantId = getTenantId(request);
      if (!tenantId) {
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      }

      // PRC-L397: validate the querystring against the declared list schema.
      const queryResult = validate(WorkflowDefinitionListQuerySchema, request.query ?? {}, {
        convert: true,
      });
      if (!queryResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid query parameters',
          statusCode: 400,
          errors: queryResult.errors,
        });
      }
      const query = queryResult.data;
      const page = query.page ?? 1;
      const pageSize = query.pageSize ?? 20;

      const result = await workflowService.listDefinitions(
        tenantId,
        { entityType: query.entityType },
        { page, pageSize },
      );

      return reply.status(200).send({
        data: result.data.map(formatDefinitionResponse),
        meta: result.meta,
      });
    },
  );

  /**
   * GET /workflows/:id
   * Get a workflow definition by ID.
   */
  fastify.get(
    `${prefix}/:id`,
    async function getDefinitionHandler(
      request: FastifyRequest<{ Params: WorkflowDefinitionParams }>,
      reply: FastifyReply,
    ) {
      const paramsResult = validate(WorkflowDefinitionParamsSchema, request.params);
      if (!paramsResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid workflow definition ID',
          statusCode: 400,
          errors: paramsResult.errors,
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
        const definition = await workflowService.getDefinition(tenantId, paramsResult.data.id);
        return reply.status(200).send(formatDefinitionResponse(definition));
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  /**
   * PUT /workflows/:id
   * Update a workflow definition.
   */
  fastify.put(
    `${prefix}/:id`,
    async function updateDefinitionHandler(
      request: FastifyRequest<{
        Params: WorkflowDefinitionParams;
        Body: UpdateWorkflowDefinitionInput;
      }>,
      reply: FastifyReply,
    ) {
      const paramsResult = validate(WorkflowDefinitionParamsSchema, request.params);
      if (!paramsResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid workflow definition ID',
          statusCode: 400,
          errors: paramsResult.errors,
        });
      }

      const bodyResult = validate(UpdateWorkflowDefinitionSchema, request.body);
      if (!bodyResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          statusCode: 400,
          errors: bodyResult.errors,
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
        const definition = await workflowService.updateDefinition(
          tenantId,
          paramsResult.data.id,
          bodyResult.data,
        );
        return reply.status(200).send(formatDefinitionResponse(definition));
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  /**
   * DELETE /workflows/:id
   * Delete a workflow definition.
   */
  fastify.delete(
    `${prefix}/:id`,
    async function deleteDefinitionHandler(
      request: FastifyRequest<{ Params: WorkflowDefinitionParams }>,
      reply: FastifyReply,
    ) {
      const paramsResult = validate(WorkflowDefinitionParamsSchema, request.params);
      if (!paramsResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid workflow definition ID',
          statusCode: 400,
          errors: paramsResult.errors,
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
        await workflowService.deleteDefinition(tenantId, paramsResult.data.id);
        return reply.status(204).send();
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  // ─── Workflow Instance Routes ──────────────────────────────────────────

  /**
   * POST /workflows/instances
   * Create a new workflow instance linked to an entity.
   */
  fastify.post(
    `${prefix}/instances`,
    async function createInstanceHandler(
      request: FastifyRequest<{ Body: CreateWorkflowInstanceInput }>,
      reply: FastifyReply,
    ) {
      const result = validate(CreateWorkflowInstanceSchema, request.body);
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
        const instance = await workflowService.createInstance(tenantId, result.data);
        return reply.status(201).send(formatInstanceResponse(instance));
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  /**
   * GET /workflows/instances
   * List workflow instances with pagination and filtering.
   */
  fastify.get(
    `${prefix}/instances`,
    async function listInstancesHandler(
      request: FastifyRequest<{ Querystring: WorkflowInstanceListQuery }>,
      reply: FastifyReply,
    ) {
      const tenantId = getTenantId(request);
      if (!tenantId) {
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      }

      // PRC-M491: lists are scoped to the authenticated caller.
      const actor = getActor(request);
      if (!actor) {
        return reply.status(401).send({
          code: 'UNAUTHENTICATED',
          message: 'Authentication is required to list workflow instances',
          statusCode: 401,
        });
      }
      // PRC-L397: validate the querystring against the declared list schema.
      const queryResult = validate(WorkflowInstanceListQuerySchema, request.query ?? {}, {
        convert: true,
      });
      if (!queryResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid query parameters',
          statusCode: 400,
          errors: queryResult.errors,
        });
      }
      const query = queryResult.data;
      const page = query.page ?? 1;
      const pageSize = Math.min(query.pageSize ?? 20, 100);
      const priority = ['high', 'normal', 'low'].includes(String(query.priority))
        ? (query.priority as InstancePriority)
        : undefined;
      const slaStatus = ['on_track', 'at_risk', 'overdue'].includes(String(query.slaStatus))
        ? (query.slaStatus as InstanceSlaStatus)
        : undefined;
      const result = await workflowService.listInstancesForActor(
        tenantId,
        {
          entityType: query.entityType,
          entityId: query.entityId,
          status: query.status,
        },
        { page, pageSize },
        actor,
        {
          mine: String(query.mine) === 'true',
          ...(priority ? { priority } : {}),
          ...(slaStatus ? { slaStatus } : {}),
          restricted: restrictedEntityTypes,
        },
      );
      return reply.status(200).send({
        data: result.data.map(formatInstanceResponse),
        meta: result.meta,
      });
    },
  );

  /**
   * GET /workflows/instances/:instanceId
   * Get a workflow instance by ID.
   */
  fastify.get(
    `${prefix}/instances/:instanceId`,
    async function getInstanceHandler(
      request: FastifyRequest<{ Params: WorkflowInstanceParams }>,
      reply: FastifyReply,
    ) {
      const paramsResult = validate(WorkflowInstanceParamsSchema, request.params);
      if (!paramsResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid workflow instance ID',
          statusCode: 400,
          errors: paramsResult.errors,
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
        const instance = await workflowService.getInstance(tenantId, paramsResult.data.instanceId);
        // PRC-M491: restricted entity types are invisible (404) to unauthorised callers.
        const viewer = getActor(request);
        if (!viewer || !canSeeEntityType(instance.entityType, viewer, restrictedEntityTypes)) {
          return reply.status(404).send({
            code: 'NOT_FOUND',
            message: 'Workflow instance not found',
            statusCode: 404,
          });
        }
        return reply
          .status(200)
          .send(formatInstanceResponse(maskInstance(instance, restrictedEntityTypes)));
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  /**
   * POST /workflows/instances/:instanceId/transition
   * Perform a state transition on a workflow instance.
   */
  fastify.post(
    `${prefix}/instances/:instanceId/transition`,
    async function transitionHandler(
      request: FastifyRequest<{ Params: WorkflowInstanceParams; Body: TransitionRequestInput }>,
      reply: FastifyReply,
    ) {
      const paramsResult = validate(WorkflowInstanceParamsSchema, request.params);
      if (!paramsResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid workflow instance ID',
          statusCode: 400,
          errors: paramsResult.errors,
        });
      }

      const bodyResult = validate(TransitionRequestSchema, request.body);
      if (!bodyResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          statusCode: 400,
          errors: bodyResult.errors,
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

      // PRC-M490: the actor is the authenticated JWT subject; a body actorId is ignored.
      const actor = getActor(request);
      if (!actor) {
        return reply.status(401).send({
          code: 'UNAUTHENTICATED',
          message: 'Authentication is required to transition a workflow',
          statusCode: 401,
        });
      }
      try {
        const instance = await workflowService.transition(
          tenantId,
          paramsResult.data.instanceId,
          { action: bodyResult.data.action, comments: bodyResult.data.comments },
          actor,
        );
        return reply.status(200).send(formatInstanceResponse(instance));
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  /**
   * GET /workflows/instances/:instanceId/audit
   * Get the transition audit history for a workflow instance.
   */
  fastify.get(
    `${prefix}/instances/:instanceId/audit`,
    async function getAuditHandler(
      request: FastifyRequest<{ Params: WorkflowInstanceParams }>,
      reply: FastifyReply,
    ) {
      const paramsResult = validate(WorkflowInstanceParamsSchema, request.params);
      if (!paramsResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid workflow instance ID',
          statusCode: 400,
          errors: paramsResult.errors,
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
        const auditHistory = await workflowService.getAuditHistory(
          tenantId,
          paramsResult.data.instanceId,
        );
        return reply.status(200).send({
          data: auditHistory.map(formatAuditResponse),
        });
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );
}
