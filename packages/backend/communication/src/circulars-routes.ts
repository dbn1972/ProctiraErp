/**
 * Circular + delivery-log routes (G-922).
 *
 * GET/POST /communication/circulars
 * GET      /communication/circulars/:id
 * POST     /communication/circulars/:id/send
 * POST     /communication/circulars/:id/ack
 * POST     /communication/circulars/:id/ack-on-behalf   (admin; reason + audit)
 * GET      /communication/delivery-log
 * POST     /communication/delivery-log/:id/retry
 */
import { createHash } from 'node:crypto';

import { AppError } from '@proctira/common';
import { validate } from '@proctira/validation';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import {
  AckCircularOnBehalfSchema,
  AckCircularSchema,
  CircularParamsSchema,
  CreateCircularSchema,
  DeliveryLogParamsSchema,
  DeliveryLogQuerySchema,
  type AckCircularInput,
  type AckCircularOnBehalfInput,
  type CircularParams,
  type CreateCircularInput,
  type DeliveryLogParams,
  type DeliveryLogQuery,
} from './circular-schemas.js';
import type { CircularsService } from './circulars-service.js';
import { hasCommunicationAccess } from './communication-access.js';
import {
  communicationActorId,
  communicationRequestRoles,
  enforceCommunicationRouteAccess,
} from './communication-http-guard.js';
import { MAX_PAGE_LIMIT, parsePageQuery } from './pagination.js';

/** Resolves identities the caller may acknowledge for besides itself (PRC-M188). */
export interface CircularRecipientBinding {
  listLinkedRecipientIds(tenantId: string, actorId: string): Promise<string[]>;
}

export interface CircularRoutesOptions {
  circularsService: CircularsService;
  prefix?: string;
  recipientBinding?: CircularRecipientBinding;
}

function getTenantId(request: FastifyRequest): string | null {
  return (request as FastifyRequest & { tenantId?: string }).tenantId ?? null;
}

function tenantRequired(reply: FastifyReply) {
  return reply.status(400).send({
    code: 'TENANT_REQUIRED',
    message: 'Tenant context is required',
    statusCode: 400,
  });
}

function invalidPage(reply: FastifyReply) {
  return reply.status(400).send({
    code: 'VALIDATION_ERROR',
    message: `limit must be 1-${MAX_PAGE_LIMIT}; cursor must be a token from nextCursor`,
    statusCode: 400,
  });
}

function iso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

function formatCircular(entity: {
  id: string;
  tenantId: string;
  title: string;
  body: string;
  audienceType: string;
  audienceJson: Record<string, unknown>;
  requiresAck: boolean;
  channels: string[];
  status: string;
  createdBy: string | null;
  sentAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  ackTotal: number;
  ackCount: number;
  ackRate: number;
  acks: Array<{
    id: string;
    recipientId: string;
    recipientLabel: string | null;
    acknowledgedAt: Date | null;
  }>;
}) {
  return {
    id: entity.id,
    tenantId: entity.tenantId,
    title: entity.title,
    body: entity.body,
    audienceType: entity.audienceType,
    audienceJson: entity.audienceJson,
    requiresAck: entity.requiresAck,
    channels: entity.channels,
    status: entity.status,
    createdBy: entity.createdBy,
    sentAt: iso(entity.sentAt),
    createdAt: entity.createdAt.toISOString(),
    updatedAt: entity.updatedAt.toISOString(),
    ackTotal: entity.ackTotal,
    ackCount: entity.ackCount,
    ackRate: entity.ackRate,
    acks: entity.acks.map((ack) => ({
      id: ack.id,
      recipientId: ack.recipientId,
      recipientLabel: ack.recipientLabel,
      acknowledgedAt: iso(ack.acknowledgedAt),
    })),
  };
}

function formatLog(entity: {
  id: string;
  tenantId: string;
  channel: string;
  recipientId: string;
  recipientLabel: string | null;
  status: string;
  providerRef: string | null;
  sourceType: string;
  sourceId: string | null;
  errorMessage: string | null;
  queuedAt: Date;
  sentAt: Date | null;
  deliveredAt: Date | null;
  failedAt: Date | null;
  retriedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: entity.id,
    tenantId: entity.tenantId,
    channel: entity.channel,
    recipientId: entity.recipientId,
    recipientLabel: entity.recipientLabel,
    status: entity.status,
    providerRef: entity.providerRef,
    sourceType: entity.sourceType,
    sourceId: entity.sourceId,
    errorMessage: entity.errorMessage,
    queuedAt: entity.queuedAt.toISOString(),
    sentAt: iso(entity.sentAt),
    deliveredAt: iso(entity.deliveredAt),
    failedAt: iso(entity.failedAt),
    retriedAt: iso(entity.retriedAt),
    createdAt: entity.createdAt.toISOString(),
    updatedAt: entity.updatedAt.toISOString(),
  };
}

/**
 * PRT-T10-2: the request's Idempotency-Key scoped to the caller (the gateway's Redis record
 * is keyed the same way), hashed for storage. Null when there is no key or no subject.
 */
function durableIdempotencyKey(request: FastifyRequest): string | null {
  const raw = request.headers['idempotency-key'];
  const key = typeof raw === 'string' ? raw.trim() : '';
  const sub = (request as FastifyRequest & { user?: { sub?: string } }).user?.sub;
  if (!key || !sub) return null;
  return createHash('sha256').update(`${sub}\n${key}`).digest('hex');
}

export async function registerCircularRoutes(
  fastify: FastifyInstance,
  options: CircularRoutesOptions,
): Promise<void> {
  const { circularsService, prefix = '/communication', recipientBinding } = options;

  // W1-SEC-02: package RBAC — staff CRM fail-closed; circular ack allowed for authenticated users.
  fastify.addHook('preHandler', async (request, reply) => {
    if (!enforceCommunicationRouteAccess(request, reply)) {
      return reply;
    }
  });

  fastify.get(
    `${prefix}/circulars`,
    async function listCircularsHandler(request: FastifyRequest, reply: FastifyReply) {
      const tenantId = getTenantId(request);
      if (!tenantId) return tenantRequired(reply);
      const page = parsePageQuery(request.query);
      if (!page) return invalidPage(reply);
      const result = await circularsService.listCirculars(tenantId, page);
      return reply
        .status(200)
        .send({ data: result.data.map(formatCircular), nextCursor: result.nextCursor });
    },
  );

  fastify.post(
    `${prefix}/circulars`,
    async function createCircularHandler(
      request: FastifyRequest<{ Body: CreateCircularInput }>,
      reply: FastifyReply,
    ) {
      const result = validate(CreateCircularSchema, request.body);
      if (!result.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          statusCode: 400,
          errors: result.errors,
        });
      }
      const tenantId = getTenantId(request);
      if (!tenantId) return tenantRequired(reply);
      try {
        const row = await circularsService.createCircular(tenantId, result.data, {
          idempotencyKey: durableIdempotencyKey(request),
        });
        return reply.status(201).send(formatCircular(row));
      } catch (error: unknown) {
        if (error instanceof AppError) return reply.status(error.statusCode).send(error.toJSON());
        throw error;
      }
    },
  );

  fastify.get(
    `${prefix}/circulars/:id`,
    async function getCircularHandler(
      request: FastifyRequest<{ Params: CircularParams }>,
      reply: FastifyReply,
    ) {
      const paramsResult = validate(CircularParamsSchema, request.params);
      if (!paramsResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid circular ID',
          statusCode: 400,
          errors: paramsResult.errors,
        });
      }
      const tenantId = getTenantId(request);
      if (!tenantId) return tenantRequired(reply);
      try {
        const row = await circularsService.getCircular(tenantId, paramsResult.data.id);
        return reply.status(200).send(formatCircular(row));
      } catch (error: unknown) {
        if (error instanceof AppError) return reply.status(error.statusCode).send(error.toJSON());
        throw error;
      }
    },
  );

  fastify.post(
    `${prefix}/circulars/:id/send`,
    async function sendCircularHandler(
      request: FastifyRequest<{ Params: CircularParams }>,
      reply: FastifyReply,
    ) {
      const paramsResult = validate(CircularParamsSchema, request.params);
      if (!paramsResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid circular ID',
          statusCode: 400,
          errors: paramsResult.errors,
        });
      }
      const tenantId = getTenantId(request);
      if (!tenantId) return tenantRequired(reply);
      try {
        const row = await circularsService.sendCircular(tenantId, paramsResult.data.id);
        return reply.status(200).send(formatCircular(row));
      } catch (error: unknown) {
        if (error instanceof AppError) return reply.status(error.statusCode).send(error.toJSON());
        throw error;
      }
    },
  );

  fastify.post(
    `${prefix}/circulars/:id/ack`,
    async function ackCircularHandler(
      request: FastifyRequest<{ Params: CircularParams; Body: AckCircularInput }>,
      reply: FastifyReply,
    ) {
      const paramsResult = validate(CircularParamsSchema, request.params);
      if (!paramsResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid circular ID',
          statusCode: 400,
          errors: paramsResult.errors,
        });
      }
      const bodyResult = validate(AckCircularSchema, request.body);
      if (!bodyResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          statusCode: 400,
          errors: bodyResult.errors,
        });
      }
      const tenantId = getTenantId(request);
      if (!tenantId) return tenantRequired(reply);
      // PRC-M188: bind the ack to the verified session, never to a body claim.
      const actorId = communicationActorId(request);
      if (!actorId) {
        return reply.status(403).send({ code: 'FORBIDDEN', message: 'Forbidden', statusCode: 403 });
      }
      const recipientId = bodyResult.data.recipientId ?? actorId;
      if (recipientId !== actorId) {
        // PRC-M188: a normal ack is for the caller or a linked student only.
        // Staff-recorded acks for anyone else use the explicit, admin-gated and
        // audited `POST /circulars/:id/ack-on-behalf` (owner decision, PR #548).
        const linked = recipientBinding
          ? await recipientBinding.listLinkedRecipientIds(tenantId, actorId)
          : [];
        if (!linked.includes(recipientId)) {
          return reply.status(403).send({
            code: 'FORBIDDEN',
            message: 'You can only acknowledge for yourself or a linked student',
            statusCode: 403,
          });
        }
      }
      try {
        const row = await circularsService.ackCircular(tenantId, paramsResult.data.id, recipientId);
        return reply.status(200).send(formatCircular(row));
      } catch (error: unknown) {
        if (error instanceof AppError) return reply.status(error.statusCode).send(error.toJSON());
        throw error;
      }
    },
  );

  fastify.post(
    `${prefix}/circulars/:id/ack-on-behalf`,
    async function ackCircularOnBehalfHandler(
      request: FastifyRequest<{ Params: CircularParams; Body: AckCircularOnBehalfInput }>,
      reply: FastifyReply,
    ) {
      // Owner decision (PR #548): admin-only (`communication.admin`), required
      // reason, audit row naming the acting staff member.
      const actorId = communicationActorId(request);
      if (
        !actorId ||
        !hasCommunicationAccess(communicationRequestRoles(request), 'communication.admin')
      ) {
        return reply.status(403).send({
          code: 'FORBIDDEN',
          message: 'Only an administrator can record an acknowledgement on behalf of a recipient',
          statusCode: 403,
        });
      }
      const paramsResult = validate(CircularParamsSchema, request.params);
      if (!paramsResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid circular ID',
          statusCode: 400,
          errors: paramsResult.errors,
        });
      }
      const bodyResult = validate(AckCircularOnBehalfSchema, request.body);
      if (!bodyResult.success || !bodyResult.data.reason.trim()) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'recipientId and a reason are required',
          statusCode: 400,
          errors: bodyResult.success
            ? [{ field: 'reason', rule: 'required', message: 'Reason is required' }]
            : bodyResult.errors,
        });
      }
      const tenantId = getTenantId(request);
      if (!tenantId) return tenantRequired(reply);
      try {
        const row = await circularsService.ackCircularOnBehalf(
          tenantId,
          paramsResult.data.id,
          bodyResult.data.recipientId,
          { actorId, reason: bodyResult.data.reason },
        );
        request.log.info(
          {
            circularId: paramsResult.data.id,
            recipientId: bodyResult.data.recipientId,
            ackedBy: actorId,
            tenantId,
          },
          'circular acknowledgement recorded on behalf of recipient',
        );
        return reply.status(200).send(formatCircular(row));
      } catch (error: unknown) {
        if (error instanceof AppError) return reply.status(error.statusCode).send(error.toJSON());
        throw error;
      }
    },
  );

  fastify.get(
    `${prefix}/delivery-log`,
    async function listDeliveryLogHandler(
      request: FastifyRequest<{ Querystring: DeliveryLogQuery }>,
      reply: FastifyReply,
    ) {
      const tenantId = getTenantId(request);
      if (!tenantId) return tenantRequired(reply);
      const page = parsePageQuery(request.query);
      if (!page) return invalidPage(reply);
      const {
        limit: _limit,
        cursor: _cursor,
        ...filterQuery
      } = (request.query ?? {}) as Record<string, unknown>;
      // PRC-M192: an invalid filter is a 400, never silently widened to "all rows".
      const result = validate(DeliveryLogQuerySchema, filterQuery);
      if (!result.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid delivery-log query',
          statusCode: 400,
          errors: result.errors,
        });
      }
      const filter = result.data;
      const rows = await circularsService.listDeliveryLogs(tenantId, filter, page);
      return reply
        .status(200)
        .send({ data: rows.data.map(formatLog), nextCursor: rows.nextCursor });
    },
  );

  fastify.post(
    `${prefix}/delivery-log/:id/retry`,
    async function retryDeliveryHandler(
      request: FastifyRequest<{ Params: DeliveryLogParams }>,
      reply: FastifyReply,
    ) {
      const paramsResult = validate(DeliveryLogParamsSchema, request.params);
      if (!paramsResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid delivery log ID',
          statusCode: 400,
          errors: paramsResult.errors,
        });
      }
      const tenantId = getTenantId(request);
      if (!tenantId) return tenantRequired(reply);
      try {
        const row = await circularsService.retryFailed(tenantId, paramsResult.data.id);
        return reply.status(200).send(formatLog(row));
      } catch (error: unknown) {
        if (error instanceof AppError) return reply.status(error.statusCode).send(error.toJSON());
        throw error;
      }
    },
  );
}
