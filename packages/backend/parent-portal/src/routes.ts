/**
 * Parent portal routes — child links, messaging, consents, fees.
 */
import { getActor } from '@proctira/backend-auth';
import { AppError, UnauthenticatedError } from '@proctira/common';
import {
  resolveOptInPagination,
  sliceToPage,
  validate,
  type OptInPagination,
} from '@proctira/validation';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { isAcademicColumnMissingError } from './academic-visibility-errors.js';
import type { AdmissionsOffersPort } from './admissions-offers-port.js';
import { isConsentStaff } from './parent-portal-consent-access.js';
import { isFeesStaff } from './parent-portal-fees-access.js';
import { deriveSenderRole } from './parent-portal-messaging-access.js';
import { isProvisioningStaff } from './parent-portal-provisioning-access.js';
import type {
  GuardianCustodyRestrictionEntity,
  GuardianHouseholdEntity,
  GuardianHouseholdMemberEntity,
  GuardianStudentCustodyEntity,
} from './parent-portal-repository.js';
import type {
  ParentPortalAuditActor,
  ParentPortalService,
  StudentActor,
} from './parent-portal-service.js';
import {
  AddHouseholdMemberSchema,
  AddMessageSchema,
  AssignCustodySchema,
  ChildListQuerySchema,
  CreateCustodyRestrictionSchema,
  CreateHouseholdSchema,
  HouseholdParamsSchema,
  StaffLinkChildSchema,
  StudentQuerySchema,
  type StaffLinkChildInput,
  type AddHouseholdMemberInput,
  type AssignCustodyInput,
  type CreateCustodyRestrictionInput,
  type CreateHouseholdInput,
  ConsentParamsSchema,
  CreateConsentSchema,
  CreateFeePlanSchema,
  CreateInvoiceSchema,
  CreateThreadSchema,
  DecideConsentSchema,
  SupersedeConsentSchema,
  WithdrawConsentSchema,
  InvoiceParamsSchema,
  LinkChildSchema,
  PayInvoiceSchema,
  ReceiptParamsSchema,
  ThreadParamsSchema,
  ChildParamsSchema,
  OfferParamsSchema,
  AcceptGuardianOfferSchema,
  type AddMessageInput,
  type CreateConsentInput,
  type CreateFeePlanInput,
  type CreateInvoiceInput,
  type CreateThreadInput,
  type DecideConsentInput,
  type SupersedeConsentInput,
  type WithdrawConsentInput,
  type LinkChildInput,
  type PayInvoiceInput,
  type ThreadParams,
  type ConsentParams,
  type InvoiceParams,
  type ReceiptParams,
  type ChildParams,
  type OfferParams,
  type AcceptGuardianOfferInput,
} from './schemas.js';

export interface ParentPortalRoutesOptions {
  parentPortalService: ParentPortalService;
  admissionsOffers?: AdmissionsOffersPort;
  prefix?: string;
  studentPrefix?: string;
  /** PRC-M533: see ParentPortalPluginOptions.auditActor — forwarded unchanged from the plugin. */
  auditActor?: (request: FastifyRequest) => ParentPortalAuditActor;
}

/**
 * PRC-M536: list body for an opt-in paged list (topic 11). Without page/pageSize the
 * frozen `{ data }` shape carries every row, so unpaged web and mobile consumers are
 * never truncated; with them, one page plus `meta` totals.
 */
function listBody<T>(rows: T[], paging: OptInPagination): { data: T[]; meta?: unknown } {
  if (paging.paged !== true) return { data: rows };
  return sliceToPage(rows, paging.page, paging.pageSize);
}

function sendInvalidPaging(reply: FastifyReply, errors: unknown): FastifyReply {
  return reply.status(400).send({
    code: 'VALIDATION_ERROR',
    message: 'Invalid pagination parameters',
    statusCode: 400,
    errors,
  });
}

function getTenantId(request: FastifyRequest): string | null {
  return (request as FastifyRequest & { tenantId?: string }).tenantId ?? null;
}

/**
 * PRC-L135: actor from verified JWT only (G-102 / G-306 — never trust x-user-id headers).
 * Throws UnauthenticatedError (401) instead of silently resolving a sub-less JWT to an
 * 'anonymous' sentinel actor id. `packages/backend/auth/src/get-actor.ts`'s shared getActor
 * already returns userId: '' for a missing `sub` claim — the 'anonymous' fallback was local to
 * this file, so this fix is entirely local to this package.
 */
function requireActorId(request: FastifyRequest): string {
  const actor = getActor(request);
  if (!actor.userId) {
    throw new UnauthenticatedError('Authentication is required for the parent/student portal');
  }
  return actor.userId;
}

/** Roles from the verified JWT actor (used by the PRC-H073 consent and PRC-C008 fee staff gates). */
function getActorRoles(request: FastifyRequest): unknown {
  return getActor(request).roles ?? [];
}

/**
 * PRC-H073: consent requests are raised/superseded by staff on behalf of a linked guardian.
 * A guardian may only decide/withdraw their own consent (those handlers keep their existing
 * ownership checks). Reject non-staff callers before touching the service so an authenticated
 * guardian or student cannot forge a consent naming any parent+student.
 */
function forbidNonConsentStaff(request: FastifyRequest, reply: FastifyReply): boolean {
  if (isConsentStaff(getActorRoles(request))) {
    return false;
  }
  void reply.status(403).send({
    code: 'FORBIDDEN',
    message: 'Consent requests may only be created or superseded by authorized staff',
    statusCode: 403,
  });
  return true;
}

/**
 * PRC-C008: gate a staff-only fee route. Returns true when the caller holds a finance/admin
 * role; otherwise sends 403 and returns false. Guardians/students (the parent-portal audience)
 * are denied.
 */
function requireFeesStaff(request: FastifyRequest, reply: FastifyReply): boolean {
  if (isFeesStaff(getActorRoles(request))) return true;
  void reply.status(403).send({
    code: 'FORBIDDEN',
    message: 'Staff fee administration is not available for this account',
    statusCode: 403,
  });
  return false;
}

/**
 * PRC-L211: parse the optional `?studentId=` filter. Returns `undefined` when
 * absent, the id when valid, or `null` after sending a 400 for a malformed id.
 */
function childFilter(request: FastifyRequest, reply: FastifyReply): string | undefined | null {
  const result = validate(ChildListQuerySchema, {
    studentId: (request.query as { studentId?: unknown } | undefined)?.studentId,
  });
  if (!result.success) {
    void reply.status(400).send({
      code: 'VALIDATION_ERROR',
      message: 'Invalid studentId filter',
      statusCode: 400,
      errors: result.errors,
    });
    return null;
  }
  return result.data.studentId;
}

function formatLink(entity: {
  id: string;
  tenantId: string;
  parentUserId: string;
  studentId: string;
  relationship: string;
  status: string;
  isPrimary: boolean;
  canConsentMedical: boolean;
  canViewFees: boolean;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: entity.id,
    tenantId: entity.tenantId,
    parentUserId: entity.parentUserId,
    studentId: entity.studentId,
    relationship: entity.relationship,
    status: entity.status,
    isPrimary: entity.isPrimary,
    canConsentMedical: entity.canConsentMedical,
    canViewFees: entity.canViewFees,
    createdAt: entity.createdAt.toISOString(),
    updatedAt: entity.updatedAt.toISOString(),
  };
}

function formatThread(entity: {
  id: string;
  tenantId: string;
  studentId: string;
  subject: string;
  createdBy: string;
  status: string;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: entity.id,
    tenantId: entity.tenantId,
    studentId: entity.studentId,
    subject: entity.subject,
    createdBy: entity.createdBy,
    status: entity.status,
    createdAt: entity.createdAt.toISOString(),
    updatedAt: entity.updatedAt.toISOString(),
  };
}

function formatMessage(entity: {
  id: string;
  threadId: string;
  tenantId: string;
  senderUserId: string;
  senderRole: string;
  body: string;
  createdAt: Date;
}) {
  return {
    id: entity.id,
    threadId: entity.threadId,
    tenantId: entity.tenantId,
    senderUserId: entity.senderUserId,
    senderRole: entity.senderRole,
    body: entity.body,
    createdAt: entity.createdAt.toISOString(),
  };
}

function formatConsent(entity: {
  id: string;
  tenantId: string;
  studentId: string;
  parentUserId: string;
  consentType: string;
  title: string;
  description: string;
  status: string;
  consentVersion: string;
  consentChainId: string;
  version: number;
  supersedesId: string | null;
  validFrom: Date;
  validTo: Date | null;
  decidedAt: Date | null;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: entity.id,
    tenantId: entity.tenantId,
    studentId: entity.studentId,
    parentUserId: entity.parentUserId,
    consentType: entity.consentType,
    title: entity.title,
    description: entity.description,
    status: entity.status,
    consentVersion: entity.consentVersion,
    consentChainId: entity.consentChainId,
    version: entity.version,
    supersedesId: entity.supersedesId,
    validFrom: entity.validFrom.toISOString(),
    validTo: entity.validTo?.toISOString() ?? null,
    decidedAt: entity.decidedAt?.toISOString() ?? null,
    createdBy: entity.createdBy,
    createdAt: entity.createdAt.toISOString(),
    updatedAt: entity.updatedAt.toISOString(),
  };
}

function formatPlan(entity: {
  id: string;
  tenantId: string;
  code: string;
  name: string;
  description: string;
  amountCents: number;
  currency: string;
  frequency: string;
  status: string;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: entity.id,
    tenantId: entity.tenantId,
    code: entity.code,
    name: entity.name,
    description: entity.description,
    amountCents: entity.amountCents,
    currency: entity.currency,
    frequency: entity.frequency,
    status: entity.status,
    createdBy: entity.createdBy,
    createdAt: entity.createdAt.toISOString(),
    updatedAt: entity.updatedAt.toISOString(),
  };
}

function formatInvoice(entity: {
  id: string;
  tenantId: string;
  studentId: string;
  planId: string | null;
  title: string;
  description: string;
  amountCents: number;
  currency: string;
  status: string;
  dueAt: Date | null;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: entity.id,
    tenantId: entity.tenantId,
    studentId: entity.studentId,
    planId: entity.planId,
    title: entity.title,
    description: entity.description,
    amountCents: entity.amountCents,
    currency: entity.currency,
    status: entity.status,
    dueAt: entity.dueAt?.toISOString() ?? null,
    createdBy: entity.createdBy,
    createdAt: entity.createdAt.toISOString(),
    updatedAt: entity.updatedAt.toISOString(),
  };
}

function formatPayment(entity: {
  id: string;
  invoiceId: string;
  tenantId: string;
  payerUserId: string;
  amountCents: number;
  method: string;
  status: string;
  paidAt: Date;
  createdAt: Date;
}) {
  return {
    id: entity.id,
    invoiceId: entity.invoiceId,
    tenantId: entity.tenantId,
    payerUserId: entity.payerUserId,
    amountCents: entity.amountCents,
    method: entity.method,
    status: entity.status,
    paidAt: entity.paidAt.toISOString(),
    createdAt: entity.createdAt.toISOString(),
  };
}

function formatReceipt(entity: {
  id: string;
  tenantId: string;
  paymentId: string;
  invoiceId: string;
  receiptNumber: string;
  amountCents: number;
  currency: string;
  issuedAt: Date;
  createdAt: Date;
}) {
  return {
    id: entity.id,
    tenantId: entity.tenantId,
    paymentId: entity.paymentId,
    invoiceId: entity.invoiceId,
    receiptNumber: entity.receiptNumber,
    amountCents: entity.amountCents,
    currency: entity.currency,
    issuedAt: entity.issuedAt.toISOString(),
    createdAt: entity.createdAt.toISOString(),
  };
}

/** PRC-M319: provisioning response shapes (dates as ISO strings, as elsewhere here). */
function formatHousehold(entity: GuardianHouseholdEntity) {
  return {
    id: entity.id,
    tenantId: entity.tenantId,
    label: entity.label,
    status: entity.status,
    createdAt: entity.createdAt.toISOString(),
    updatedAt: entity.updatedAt.toISOString(),
  };
}

function formatHouseholdMember(entity: GuardianHouseholdMemberEntity) {
  return {
    id: entity.id,
    tenantId: entity.tenantId,
    householdId: entity.householdId,
    parentUserId: entity.parentUserId,
    role: entity.role,
    status: entity.status,
    createdAt: entity.createdAt.toISOString(),
    updatedAt: entity.updatedAt.toISOString(),
  };
}

function formatCustody(entity: GuardianStudentCustodyEntity) {
  return {
    id: entity.id,
    tenantId: entity.tenantId,
    studentId: entity.studentId,
    householdId: entity.householdId,
    custodyType: entity.custodyType,
    status: entity.status,
    effectiveFrom: entity.effectiveFrom.toISOString(),
    effectiveTo: entity.effectiveTo?.toISOString() ?? null,
    createdAt: entity.createdAt.toISOString(),
    updatedAt: entity.updatedAt.toISOString(),
  };
}

function formatRestriction(entity: GuardianCustodyRestrictionEntity) {
  return {
    id: entity.id,
    tenantId: entity.tenantId,
    studentId: entity.studentId,
    parentUserId: entity.parentUserId,
    householdId: entity.householdId,
    restrictionKind: entity.restrictionKind,
    blocksMedical: entity.blocksMedical,
    blocksFees: entity.blocksFees,
    blocksAllAccess: entity.blocksAllAccess,
    status: entity.status,
    effectiveFrom: entity.effectiveFrom.toISOString(),
    effectiveTo: entity.effectiveTo?.toISOString() ?? null,
    courtOrderRef: entity.courtOrderRef,
    notes: entity.notes,
    createdAt: entity.createdAt.toISOString(),
    updatedAt: entity.updatedAt.toISOString(),
  };
}

export async function registerParentPortalRoutes(
  fastify: FastifyInstance,
  options: ParentPortalRoutesOptions,
): Promise<void> {
  const {
    parentPortalService,
    admissionsOffers,
    prefix = '/parent-portal',
    studentPrefix = '/student-portal',
    auditActor,
  } = options;

  /**
   * PRC-M533: resolve the audit actor for a regulated mutation, when the gateway supplied one.
   * Absent `auditActor` option ⇒ undefined, so the service appends no audit row for that call
   * (the mutation itself is unaffected — see ParentPortalPluginOptions.auditActor's doc comment).
   */
  function resolveAuditActor(request: FastifyRequest): ParentPortalAuditActor | undefined {
    return auditActor?.(request);
  }

  fastify.get(
    `${prefix}/children`,
    async function listChildrenHandler(request: FastifyRequest, reply: FastifyReply) {
      const tenantId = getTenantId(request);
      if (!tenantId) {
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      }

      try {
        const parentUserId = requireActorId(request);
        const children = await parentPortalService.listChildrenForParent(tenantId, parentUserId);
        return reply.status(200).send({ data: children.map(formatLink) });
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  fastify.post(
    `${prefix}/children/links`,
    async function linkChildHandler(
      request: FastifyRequest<{ Body: LinkChildInput }>,
      reply: FastifyReply,
    ) {
      const result = validate(LinkChildSchema, request.body);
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
        // G-306: parent identity from JWT only — ignore forgeable body.parentUserId.
        const parentUserId = requireActorId(request);
        // PRC-M531: only a staff caller may assert authority flags / create an active
        // link. A self-service guardian creates a pending, zero-authority link.
        const roles = getActorRoles(request);
        const isStaff = isConsentStaff(roles) || isFeesStaff(roles);
        const link = await parentPortalService.linkChild(tenantId, parentUserId, result.data, {
          isStaff,
          auditActor: resolveAuditActor(request),
        });
        return reply.status(201).send(formatLink(link));
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  fastify.get(
    `${prefix}/messages/threads`,
    async function listThreadsHandler(request: FastifyRequest, reply: FastifyReply) {
      const tenantId = getTenantId(request);
      if (!tenantId) {
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      }
      // PRC-M536: opt-in paging (topic 11); unpaged requests keep the full list.
      const paging = resolveOptInPagination(request.query as Record<string, unknown>);
      if (paging.paged === 'invalid') return sendInvalidPaging(reply, paging.errors);

      try {
        const studentId = childFilter(request, reply);
        if (studentId === null) return reply;
        const parentUserId = requireActorId(request);
        const threads = await parentPortalService.listThreadsForParent(
          tenantId,
          parentUserId,
          studentId,
        );
        return reply.status(200).send(listBody(threads.map(formatThread), paging));
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  fastify.post(
    `${prefix}/messages/threads`,
    async function createThreadHandler(
      request: FastifyRequest<{ Body: CreateThreadInput }>,
      reply: FastifyReply,
    ) {
      const result = validate(CreateThreadSchema, request.body);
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
        const parentUserId = requireActorId(request);
        const { thread, message } = await parentPortalService.createThread(
          tenantId,
          parentUserId,
          result.data,
          resolveAuditActor(request),
        );
        return reply.status(201).send({
          thread: formatThread(thread),
          message: formatMessage(message),
        });
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  fastify.get(
    `${prefix}/messages/threads/:threadId/messages`,
    async function listMessagesHandler(
      request: FastifyRequest<{ Params: ThreadParams }>,
      reply: FastifyReply,
    ) {
      const paramsResult = validate(ThreadParamsSchema, request.params);
      if (!paramsResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid thread ID',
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
      // PRC-M536: opt-in paging (topic 11); unpaged requests keep the full list.
      const paging = resolveOptInPagination(request.query as Record<string, unknown>);
      if (paging.paged === 'invalid') return sendInvalidPaging(reply, paging.errors);

      try {
        const parentUserId = requireActorId(request);
        const messages = await parentPortalService.listMessages(
          tenantId,
          parentUserId,
          paramsResult.data.threadId,
        );
        return reply.status(200).send(listBody(messages.map(formatMessage), paging));
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  fastify.post(
    `${prefix}/messages/threads/:threadId/messages`,
    async function addMessageHandler(
      request: FastifyRequest<{ Params: ThreadParams; Body: AddMessageInput }>,
      reply: FastifyReply,
    ) {
      const paramsResult = validate(ThreadParamsSchema, request.params);
      if (!paramsResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid thread ID',
          statusCode: 400,
          errors: paramsResult.errors,
        });
      }

      const bodyResult = validate(AddMessageSchema, request.body);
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
        const parentUserId = requireActorId(request);
        const senderRole = deriveSenderRole(getActorRoles(request));
        const message = await parentPortalService.addMessage(
          tenantId,
          parentUserId,
          paramsResult.data.threadId,
          bodyResult.data.body,
          senderRole,
          resolveAuditActor(request),
        );
        return reply.status(201).send(formatMessage(message));
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  fastify.get(
    `${prefix}/consents`,
    async function listConsentsHandler(request: FastifyRequest, reply: FastifyReply) {
      const tenantId = getTenantId(request);
      if (!tenantId) {
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      }
      // PRC-M536: opt-in paging (topic 11); unpaged requests keep the full list.
      const paging = resolveOptInPagination(request.query as Record<string, unknown>);
      if (paging.paged === 'invalid') return sendInvalidPaging(reply, paging.errors);

      try {
        const studentId = childFilter(request, reply);
        if (studentId === null) return reply;
        const parentUserId = requireActorId(request);
        const consents = await parentPortalService.listConsentsForParent(
          tenantId,
          parentUserId,
          studentId,
        );
        return reply.status(200).send(listBody(consents.map(formatConsent), paging));
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  fastify.post(
    `${prefix}/consents`,
    async function createConsentHandler(
      request: FastifyRequest<{ Body: CreateConsentInput }>,
      reply: FastifyReply,
    ) {
      const result = validate(CreateConsentSchema, request.body);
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

      if (forbidNonConsentStaff(request, reply)) return reply;

      try {
        const actorId = requireActorId(request);
        const consent = await parentPortalService.createConsentRequest(
          tenantId,
          actorId,
          result.data,
        );
        return reply.status(201).send(formatConsent(consent));
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  fastify.post(
    `${prefix}/consents/:id/decide`,
    async function decideConsentHandler(
      request: FastifyRequest<{ Params: ConsentParams; Body: DecideConsentInput }>,
      reply: FastifyReply,
    ) {
      const paramsResult = validate(ConsentParamsSchema, request.params);
      if (!paramsResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid consent ID',
          statusCode: 400,
          errors: paramsResult.errors,
        });
      }

      const bodyResult = validate(DecideConsentSchema, request.body);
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
        const parentUserId = requireActorId(request);
        const consent = await parentPortalService.decideConsent(
          tenantId,
          parentUserId,
          paramsResult.data.id,
          bodyResult.data,
          resolveAuditActor(request),
        );
        return reply.status(200).send(formatConsent(consent));
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  fastify.post(
    `${prefix}/consents/:id/withdraw`,
    async function withdrawConsentHandler(
      request: FastifyRequest<{ Params: ConsentParams; Body: WithdrawConsentInput }>,
      reply: FastifyReply,
    ) {
      const paramsResult = validate(ConsentParamsSchema, request.params);
      if (!paramsResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid consent ID',
          statusCode: 400,
          errors: paramsResult.errors,
        });
      }

      const bodyResult = validate(WithdrawConsentSchema, request.body ?? {});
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
        const parentUserId = requireActorId(request);
        const consent = await parentPortalService.withdrawConsent(
          tenantId,
          parentUserId,
          paramsResult.data.id,
          bodyResult.data,
          resolveAuditActor(request),
        );
        return reply.status(200).send(formatConsent(consent));
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  fastify.post(
    `${prefix}/consents/:id/supersede`,
    async function supersedeConsentHandler(
      request: FastifyRequest<{ Params: ConsentParams; Body: SupersedeConsentInput }>,
      reply: FastifyReply,
    ) {
      const paramsResult = validate(ConsentParamsSchema, request.params);
      if (!paramsResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid consent ID',
          statusCode: 400,
          errors: paramsResult.errors,
        });
      }

      const bodyResult = validate(SupersedeConsentSchema, request.body);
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

      if (forbidNonConsentStaff(request, reply)) return reply;

      try {
        const actorId = requireActorId(request);
        const consent = await parentPortalService.supersedeConsent(
          tenantId,
          actorId,
          paramsResult.data.id,
          bodyResult.data,
          resolveAuditActor(request),
        );
        return reply.status(201).send(formatConsent(consent));
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  fastify.get(
    `${prefix}/consents/:id/history`,
    async function consentHistoryHandler(
      request: FastifyRequest<{ Params: ConsentParams }>,
      reply: FastifyReply,
    ) {
      const paramsResult = validate(ConsentParamsSchema, request.params);
      if (!paramsResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid consent ID',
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
        const parentUserId = requireActorId(request);
        const versions = await parentPortalService.listConsentHistory(
          tenantId,
          parentUserId,
          paramsResult.data.id,
        );
        return reply.status(200).send({ data: versions.map(formatConsent) });
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  fastify.get(
    `${prefix}/fees/plans`,
    async function listFeePlansHandler(request: FastifyRequest, reply: FastifyReply) {
      const tenantId = getTenantId(request);
      if (!tenantId) {
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      }
      // PRC-M536: opt-in paging (topic 11); unpaged requests keep the full list.
      const paging = resolveOptInPagination(request.query as Record<string, unknown>);
      if (paging.paged === 'invalid') return sendInvalidPaging(reply, paging.errors);
      if (!requireFeesStaff(request, reply)) return; // PRC-C008: staff-only

      const plans = await parentPortalService.listFeePlans(tenantId);
      return reply.status(200).send(listBody(plans.map(formatPlan), paging));
    },
  );

  fastify.post(
    `${prefix}/fees/plans`,
    async function createFeePlanHandler(
      request: FastifyRequest<{ Body: CreateFeePlanInput }>,
      reply: FastifyReply,
    ) {
      const result = validate(CreateFeePlanSchema, request.body);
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

      if (!requireFeesStaff(request, reply)) return; // PRC-C008: staff-only

      try {
        const actorId = requireActorId(request);
        const plan = await parentPortalService.createFeePlan(tenantId, actorId, result.data);
        return reply.status(201).send(formatPlan(plan));
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  fastify.get(
    `${prefix}/fees/invoices`,
    async function listInvoicesHandler(request: FastifyRequest, reply: FastifyReply) {
      const tenantId = getTenantId(request);
      if (!tenantId) {
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      }
      // PRC-M536: opt-in paging (topic 11); unpaged requests keep the full list.
      const paging = resolveOptInPagination(request.query as Record<string, unknown>);
      if (paging.paged === 'invalid') return sendInvalidPaging(reply, paging.errors);

      const scope = String(
        (request.query as { scope?: string } | undefined)?.scope ?? 'parent',
      ).toLowerCase();

      // PRC-C008: the tenant-wide staff view is honoured only for finance/admin staff. A
      // guardian/student who passes ?scope=staff is served their own children's invoices, never
      // the tenant-wide list.
      try {
        if (scope === 'staff' && isFeesStaff(getActorRoles(request))) {
          const invoices = await parentPortalService.listInvoicesForStaff(tenantId);
          return reply.status(200).send(listBody(invoices.map(formatInvoice), paging));
        }

        const studentId = childFilter(request, reply);
        if (studentId === null) return reply;
        const parentUserId = requireActorId(request);
        const invoices = await parentPortalService.listInvoicesForParent(
          tenantId,
          parentUserId,
          studentId,
        );
        return reply.status(200).send(listBody(invoices.map(formatInvoice), paging));
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  fastify.post(
    `${prefix}/fees/invoices`,
    async function createInvoiceHandler(
      request: FastifyRequest<{ Body: CreateInvoiceInput }>,
      reply: FastifyReply,
    ) {
      const result = validate(CreateInvoiceSchema, request.body);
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

      if (!requireFeesStaff(request, reply)) return; // PRC-C008: staff-only

      try {
        const actorId = requireActorId(request);
        const invoice = await parentPortalService.createInvoice(tenantId, actorId, result.data);
        return reply.status(201).send(formatInvoice(invoice));
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  fastify.post(
    `${prefix}/fees/invoices/:id/void`,
    async function voidInvoiceHandler(
      request: FastifyRequest<{ Params: InvoiceParams }>,
      reply: FastifyReply,
    ) {
      const paramsResult = validate(InvoiceParamsSchema, request.params);
      if (!paramsResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid invoice ID',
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

      if (!requireFeesStaff(request, reply)) return; // PRC-C008: staff-only
      try {
        const invoice = await parentPortalService.voidInvoice(tenantId, paramsResult.data.id, {
          actorId: requireActorId(request),
          auditActor: resolveAuditActor(request),
        });
        return reply.status(200).send(formatInvoice(invoice));
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  fastify.get(
    `${prefix}/fees/payments`,
    async function listPaymentsHandler(request: FastifyRequest, reply: FastifyReply) {
      const tenantId = getTenantId(request);
      if (!tenantId) {
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      }
      // PRC-M536: opt-in paging (topic 11); unpaged requests keep the full list.
      const paging = resolveOptInPagination(request.query as Record<string, unknown>);
      if (paging.paged === 'invalid') return sendInvalidPaging(reply, paging.errors);

      // PRC-C008: this returns the tenant-wide payment ledger — finance/admin staff only.
      // A guardian's own payment history is available via receipts on the parent-scope routes.
      if (!requireFeesStaff(request, reply)) return;
      const payments = await parentPortalService.listPaymentsForStaff(tenantId);
      return reply.status(200).send(listBody(payments.map(formatPayment), paging));
    },
  );

  fastify.get(
    `${prefix}/fees/receipts`,
    async function listReceiptsHandler(request: FastifyRequest, reply: FastifyReply) {
      const tenantId = getTenantId(request);
      if (!tenantId) {
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      }
      // PRC-M536: opt-in paging (topic 11); unpaged requests keep the full list.
      const paging = resolveOptInPagination(request.query as Record<string, unknown>);
      if (paging.paged === 'invalid') return sendInvalidPaging(reply, paging.errors);

      const scope = String(
        (request.query as { scope?: string } | undefined)?.scope ?? 'parent',
      ).toLowerCase();

      // PRC-C008: staff tenant-wide receipts only for finance/admin; guardians/students always
      // get their own children's receipts regardless of ?scope.
      try {
        if (scope === 'staff' && isFeesStaff(getActorRoles(request))) {
          const receipts = await parentPortalService.listReceiptsForStaff(tenantId);
          return reply.status(200).send(listBody(receipts.map(formatReceipt), paging));
        }

        const parentUserId = requireActorId(request);
        const receipts = await parentPortalService.listReceiptsForParent(tenantId, parentUserId);
        return reply.status(200).send(listBody(receipts.map(formatReceipt), paging));
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  fastify.get(
    `${prefix}/fees/receipts/:id`,
    async function getReceiptHandler(
      request: FastifyRequest<{ Params: ReceiptParams }>,
      reply: FastifyReply,
    ) {
      const paramsResult = validate(ReceiptParamsSchema, request.params);
      if (!paramsResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid receipt ID',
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
        // PRC-C008: staff read any receipt; a guardian/student may only read a receipt for one
        // of their fee-visible linked children (404 otherwise — no id probing).
        const receipt = isFeesStaff(getActorRoles(request))
          ? await parentPortalService.getReceipt(tenantId, paramsResult.data.id)
          : await parentPortalService.getReceiptForParent(
              tenantId,
              requireActorId(request),
              paramsResult.data.id,
            );
        return reply.status(200).send(formatReceipt(receipt));
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  // PR A T1.6: guardian starts an online (PSP) payment; the signed webhook settles it.
  fastify.post(
    `${prefix}/fees/invoices/:id/online-payment`,
    async function startOnlinePaymentHandler(
      request: FastifyRequest<{ Params: InvoiceParams }>,
      reply: FastifyReply,
    ) {
      const paramsResult = validate(InvoiceParamsSchema, request.params);
      if (!paramsResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid invoice ID',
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
        const parentUserId = requireActorId(request);
        const order = await parentPortalService.startOnlinePayment(
          tenantId,
          parentUserId,
          paramsResult.data.id,
        );
        return reply.status(201).send(order);
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );
  fastify.post(
    `${prefix}/fees/invoices/:id/pay`,
    async function payInvoiceHandler(
      request: FastifyRequest<{ Params: InvoiceParams; Body: PayInvoiceInput }>,
      reply: FastifyReply,
    ) {
      const paramsResult = validate(InvoiceParamsSchema, request.params);
      if (!paramsResult.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid invoice ID',
          statusCode: 400,
          errors: paramsResult.errors,
        });
      }

      const bodyResult = validate(PayInvoiceSchema, request.body ?? {});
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
        const parentUserId = requireActorId(request);
        const { invoice, payment, receipt } = await parentPortalService.payInvoice(
          tenantId,
          parentUserId,
          paramsResult.data.id,
          bodyResult.data,
          resolveAuditActor(request),
        );
        return reply.status(200).send({
          invoice: formatInvoice(invoice),
          payment: formatPayment(payment),
          receipt: formatReceipt(receipt),
        });
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  /**
   * PRC-M538: guardian offers are matched by email, so only an email the IdP
   * asserted as verified counts. The auth layer sets `emailVerified` on the
   * principal (Keycloak `email_verified`, or a verified external-provider email).
   */
  function actorEmail(request: FastifyRequest): string | null {
    const user = (
      request as FastifyRequest & { user?: { email?: string; emailVerified?: unknown } }
    ).user;
    if (user?.emailVerified !== true) return null;
    return typeof user.email === 'string' && user.email.trim() ? user.email : null;
  }

  async function requireTenant(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<string | null> {
    const tenantId = getTenantId(request);
    if (!tenantId) {
      await reply.status(400).send({
        code: 'TENANT_REQUIRED',
        message: 'Tenant context is required',
        statusCode: 400,
      });
      return null;
    }
    return tenantId;
  }

  async function sendOrAppError(reply: FastifyReply, run: () => Promise<unknown>) {
    try {
      const payload = await run();
      return reply.status(200).send(payload);
    } catch (error: unknown) {
      // PRC-M316: a 42703 academic-read error must surface as its own 503, not swallowed or
      // routed through the generic AppError branch, mirroring gradebook/src/routes.ts's
      // sendDomainError -> isGradebookSchemaMissingError precedent.
      if (isAcademicColumnMissingError(error)) {
        return reply.status(error.statusCode).send(error.toJSON());
      }
      if (error instanceof AppError) {
        return reply.status(error.statusCode).send(error.toJSON());
      }
      throw error;
    }
  }

  // ─── PRC-M319: staff provisioning of the custody graph and staff messaging ─────────────
  // Owner decision 2026-11-21: school_admin and registrar only (isProvisioningStaff). Every
  // row is bound to the request tenant; household ids are checked against it in the service.
  const staffPrefix = `${prefix}/staff`;

  /**
   * Runs a staff route: tenant required, provisioning role required (403), body/params
   * validated (400), then `run` with the verified actor id. AppErrors map to their status.
   */
  async function staffRoute<T>(
    request: FastifyRequest,
    reply: FastifyReply,
    input: { schema: Parameters<typeof validate>[0]; value: unknown; message: string } | null,
    status: 200 | 201,
    run: (tenantId: string, actorId: string, data: T) => Promise<unknown>,
  ) {
    const tenantId = await requireTenant(request, reply);
    if (!tenantId) return reply;
    if (!isProvisioningStaff(getActorRoles(request))) {
      return reply.status(403).send({
        code: 'FORBIDDEN',
        message:
          'Guardian custody provisioning and staff messaging are not available for this account',
        statusCode: 403,
      });
    }
    let data = undefined as T;
    if (input) {
      const result = validate(input.schema, input.value);
      if (!result.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: input.message,
          statusCode: 400,
          errors: result.errors,
        });
      }
      data = result.data as T;
    }
    try {
      const actorId = requireActorId(request);
      return reply.status(status).send(await run(tenantId, actorId, data));
    } catch (error: unknown) {
      if (error instanceof AppError) {
        return reply.status(error.statusCode).send(error.toJSON());
      }
      throw error;
    }
  }

  fastify.post(`${staffPrefix}/households`, async (request, reply) =>
    staffRoute<CreateHouseholdInput>(
      request,
      reply,
      { schema: CreateHouseholdSchema, value: request.body ?? {}, message: 'Validation failed' },
      201,
      async (tenantId, _actorId, body) =>
        formatHousehold(
          await parentPortalService.createHousehold(tenantId, { label: body.label ?? '' }),
        ),
    ),
  );

  fastify.post(`${staffPrefix}/households/:householdId/members`, async (request, reply) => {
    const params = validate(HouseholdParamsSchema, request.params);
    if (!params.success) {
      return reply.status(400).send({
        code: 'VALIDATION_ERROR',
        message: 'Invalid household ID',
        statusCode: 400,
        errors: params.errors,
      });
    }
    return staffRoute<AddHouseholdMemberInput>(
      request,
      reply,
      { schema: AddHouseholdMemberSchema, value: request.body, message: 'Validation failed' },
      201,
      async (tenantId, _actorId, body) =>
        formatHouseholdMember(
          await parentPortalService.addHouseholdMember(tenantId, {
            householdId: params.data.householdId,
            parentUserId: body.parentUserId,
            role: body.role,
          }),
        ),
    );
  });

  fastify.post(`${staffPrefix}/custody`, async (request, reply) =>
    staffRoute<AssignCustodyInput>(
      request,
      reply,
      { schema: AssignCustodySchema, value: request.body, message: 'Validation failed' },
      201,
      async (tenantId, _actorId, body) =>
        formatCustody(
          await parentPortalService.assignStudentCustody(tenantId, {
            studentId: body.studentId,
            householdId: body.householdId,
            custodyType: body.custodyType,
            effectiveFrom: body.effectiveFrom ? new Date(body.effectiveFrom) : undefined,
          }),
        ),
    ),
  );

  fastify.post(`${staffPrefix}/custody-restrictions`, async (request, reply) =>
    staffRoute<CreateCustodyRestrictionInput>(
      request,
      reply,
      {
        schema: CreateCustodyRestrictionSchema,
        value: request.body,
        message: 'Validation failed',
      },
      201,
      async (tenantId, _actorId, body) =>
        formatRestriction(
          await parentPortalService.createCustodyRestriction(tenantId, {
            ...body,
            effectiveFrom: body.effectiveFrom ? new Date(body.effectiveFrom) : undefined,
            effectiveTo: body.effectiveTo ? new Date(body.effectiveTo) : undefined,
          }),
        ),
    ),
  );

  fastify.post(`${staffPrefix}/links`, async (request, reply) =>
    staffRoute<StaffLinkChildInput>(
      request,
      reply,
      { schema: StaffLinkChildSchema, value: request.body, message: 'Validation failed' },
      201,
      async (tenantId, _actorId, body) => {
        const { parentUserId, ...input } = body;
        return formatLink(
          await parentPortalService.linkChildByStaff(
            tenantId,
            parentUserId,
            input,
            resolveAuditActor(request),
          ),
        );
      },
    ),
  );

  fastify.get(`${staffPrefix}/messages/threads`, async (request, reply) => {
    // PRC-M536: opt-in paging (topic 11), as on the guardian list.
    const paging = resolveOptInPagination(request.query as Record<string, unknown>);
    if (paging.paged === 'invalid') return sendInvalidPaging(reply, paging.errors);
    return staffRoute<{ studentId: string }>(
      request,
      reply,
      {
        schema: StudentQuerySchema,
        value: { studentId: (request.query as { studentId?: unknown } | undefined)?.studentId },
        message: 'A valid studentId query parameter is required',
      },
      200,
      async (tenantId, _actorId, query) =>
        listBody(
          (await parentPortalService.listStaffThreadsForStudent(tenantId, query.studentId)).map(
            formatThread,
          ),
          paging,
        ),
    );
  });

  fastify.post(`${staffPrefix}/messages/threads`, async (request, reply) =>
    staffRoute<CreateThreadInput>(
      request,
      reply,
      { schema: CreateThreadSchema, value: request.body, message: 'Validation failed' },
      201,
      async (tenantId, actorId, body) => {
        const { thread, message } = await parentPortalService.createStaffThread(
          tenantId,
          actorId,
          body,
        );
        return { thread: formatThread(thread), message: formatMessage(message) };
      },
    ),
  );

  fastify.get(`${staffPrefix}/messages/threads/:threadId/messages`, async (request, reply) => {
    const paging = resolveOptInPagination(request.query as Record<string, unknown>);
    if (paging.paged === 'invalid') return sendInvalidPaging(reply, paging.errors);
    return staffRoute<ThreadParams>(
      request,
      reply,
      { schema: ThreadParamsSchema, value: request.params, message: 'Invalid thread ID' },
      200,
      async (tenantId, _actorId, params) =>
        listBody(
          (await parentPortalService.listStaffMessages(tenantId, params.threadId)).map(
            formatMessage,
          ),
          paging,
        ),
    );
  });

  fastify.post(`${staffPrefix}/messages/threads/:threadId/messages`, async (request, reply) => {
    const params = validate(ThreadParamsSchema, request.params);
    if (!params.success) {
      return reply.status(400).send({
        code: 'VALIDATION_ERROR',
        message: 'Invalid thread ID',
        statusCode: 400,
        errors: params.errors,
      });
    }
    return staffRoute<AddMessageInput>(
      request,
      reply,
      { schema: AddMessageSchema, value: request.body, message: 'Validation failed' },
      201,
      async (tenantId, actorId, body) =>
        formatMessage(
          await parentPortalService.addStaffMessage(
            tenantId,
            actorId,
            params.data.threadId,
            body.body,
          ),
        ),
    );
  });

  // A2 — guardian offer-pay (sandbox honesty; scopes by JWT email ↔ guardianEmail)
  fastify.get(`${prefix}/offers`, async (request, reply) => {
    const tenantId = await requireTenant(request, reply);
    if (!tenantId) return;
    if (!admissionsOffers) {
      return reply.status(503).send({
        code: 'OFFERS_UNAVAILABLE',
        message: 'Admission offers are not configured for the family portal',
        statusCode: 503,
      });
    }
    const email = actorEmail(request);
    if (!email) {
      return reply.status(400).send({
        code: 'EMAIL_REQUIRED',
        message: 'A verified email on your account is required to view admission offers',
        statusCode: 400,
      });
    }
    return sendOrAppError(reply, async () => ({
      data: await admissionsOffers.listGuardianOffers(tenantId, email),
    }));
  });

  fastify.post(
    `${prefix}/offers/:id/accept`,
    async (
      request: FastifyRequest<{ Params: OfferParams; Body: AcceptGuardianOfferInput }>,
      reply: FastifyReply,
    ) => {
      const tenantId = await requireTenant(request, reply);
      if (!tenantId) return;
      if (!admissionsOffers) {
        return reply.status(503).send({
          code: 'OFFERS_UNAVAILABLE',
          message: 'Admission offers are not configured for the family portal',
          statusCode: 503,
        });
      }
      const params = validate(OfferParamsSchema, request.params);
      const body = validate(AcceptGuardianOfferSchema, request.body);
      if (!params.success || !body.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid offer accept',
          statusCode: 400,
          errors: [...(params.success ? [] : params.errors), ...(body.success ? [] : body.errors)],
        });
      }
      const email = actorEmail(request);
      if (!email) {
        return reply.status(400).send({
          code: 'EMAIL_REQUIRED',
          message: 'A verified email on your account is required to accept an offer',
          statusCode: 400,
        });
      }
      return sendOrAppError(reply, () =>
        admissionsOffers.acceptOfferForGuardian(tenantId, params.data.id, email, body.data),
      );
    },
  );

  const childViews = [
    {
      path: 'attendance',
      parent: (tenantId: string, parentUserId: string, studentId: string) =>
        parentPortalService.getChildAttendance(tenantId, parentUserId, studentId),
      self: (tenantId: string, actor: StudentActor) =>
        parentPortalService.getSelfAttendance(tenantId, actor),
    },
    {
      path: 'grades',
      parent: (tenantId: string, parentUserId: string, studentId: string) =>
        parentPortalService.getChildGrades(tenantId, parentUserId, studentId),
      self: (tenantId: string, actor: StudentActor) =>
        parentPortalService.getSelfGrades(tenantId, actor),
    },
    {
      path: 'report-cards',
      parent: (tenantId: string, parentUserId: string, studentId: string) =>
        parentPortalService.getChildReportCards(tenantId, parentUserId, studentId),
      self: (tenantId: string, actor: StudentActor) =>
        parentPortalService.getSelfReportCards(tenantId, actor),
    },
    {
      path: 'lms',
      parent: (tenantId: string, parentUserId: string, studentId: string) =>
        parentPortalService.getChildLms(tenantId, parentUserId, studentId),
      self: (tenantId: string, actor: StudentActor) =>
        parentPortalService.getSelfLms(tenantId, actor),
    },
    {
      path: 'pal',
      parent: (tenantId: string, parentUserId: string, studentId: string) =>
        parentPortalService.getChildPalPlan(tenantId, parentUserId, studentId),
      self: (tenantId: string, actor: StudentActor) =>
        parentPortalService.getSelfPalPlan(tenantId, actor),
    },
    {
      path: 'timetable',
      parent: (tenantId: string, parentUserId: string, studentId: string) =>
        parentPortalService.getChildTimetable(tenantId, parentUserId, studentId),
      self: (tenantId: string, actor: StudentActor) =>
        parentPortalService.getSelfTimetable(tenantId, actor),
    },
    {
      path: 'homework',
      parent: (tenantId: string, parentUserId: string, studentId: string) =>
        parentPortalService.getChildHomework(tenantId, parentUserId, studentId),
      self: (tenantId: string, actor: StudentActor) =>
        parentPortalService.getSelfHomework(tenantId, actor),
    },
    {
      path: 'calendar',
      parent: (tenantId: string, parentUserId: string, studentId: string) =>
        parentPortalService.getChildCalendar(tenantId, parentUserId, studentId),
      self: (tenantId: string, actor: StudentActor) =>
        parentPortalService.getSelfCalendar(tenantId, actor),
    },
    {
      path: 'notices',
      parent: (tenantId: string, parentUserId: string, studentId: string) =>
        parentPortalService.getChildNotices(tenantId, parentUserId, studentId),
      self: (tenantId: string, actor: StudentActor) =>
        parentPortalService.getSelfNotices(tenantId, actor),
    },
  ] as const;

  for (const view of childViews) {
    fastify.get(
      `${prefix}/children/:studentId/${view.path}`,
      async (request: FastifyRequest<{ Params: ChildParams }>, reply: FastifyReply) => {
        const paramsResult = validate(ChildParamsSchema, request.params);
        if (!paramsResult.success) {
          return reply.status(400).send({
            code: 'VALIDATION_ERROR',
            message: 'Invalid student ID',
            statusCode: 400,
            errors: paramsResult.errors,
          });
        }
        const tenantId = await requireTenant(request, reply);
        if (!tenantId) return;
        return sendOrAppError(reply, () => {
          const parentUserId = requireActorId(request);
          return view.parent(tenantId, parentUserId, paramsResult.data.studentId);
        });
      },
    );

    fastify.get(`${studentPrefix}/me/${view.path}`, async (request, reply) => {
      const tenantId = await requireTenant(request, reply);
      if (!tenantId) return;
      return sendOrAppError(reply, () => {
        // PRC-H075: bind on the verified principal id only; the email claim is not an identity link.
        const actor = { userId: requireActorId(request) };
        return view.self(tenantId, actor);
      });
    });
  }
}
