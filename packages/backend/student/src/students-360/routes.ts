/**
 * G-914 — Students 360 routes (mounted under the students prefix).
 *
 * POST   /students/:id/photo
 * GET    /students/:id/photo
 * GET    /students/:id/id-card.pdf
 * GET    /students/:id/siblings
 * POST   /students/:id/siblings
 * DELETE /students/:id/siblings/:siblingId
 * GET    /students/:id/consents
 * PUT    /students/:id/consents
 * GET    /students/:id/discipline
 * POST   /students/:id/discipline
 * DELETE /students/:id/discipline/:incidentId
 * GET    /students/:id/attendance-heatmap
 * POST   /students/:id/documents          (W2-SIS-03)
 * GET    /students/:id/documents          (W2-SIS-03)
 * GET    /students/:id/documents/:docId   (W2-SIS-03)
 * DELETE /students/:id/documents/:docId   (W2-SIS-03)
 */
import { AppError } from '@proctira/common';
import { validate } from '@proctira/validation';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { StudentParamsSchema } from '../schemas.js';
import {
  isDisciplineStaff,
  isMedicalStaff,
  isRegistrarOrAdmin,
  isSectionScopedDisciplineStaff,
  isStudentReadStaff,
  mayViewNationalId,
  resolveStudentReadScope,
  type StudentPortalBinding,
  type TeacherStudentScope,
} from '../student-portal-access.js';

import {
  CreateDisciplineSchema,
  CreateSiblingSchema,
  DocumentParamsSchema,
  HeatmapQuerySchema,
  LIST_PAGE_DEFAULT_LIMIT,
  LIST_PAGE_MAX_LIMIT,
  ListPageQuerySchema,
  SetConsentSchema,
  UploadDocumentSchema,
  UploadPhotoSchema,
  type CreateDisciplineDto,
  type CreateSiblingDto,
  type DocumentParamsDto,
  type HeatmapQueryDto,
  type SetConsentDto,
  type UploadDocumentDto,
  type UploadPhotoDto,
} from './schemas.js';
import type { Students360Service } from './service.js';
import type {
  ConsentRecord,
  DisciplineRecord,
  DocumentRecord,
  PhotoRecord,
  SiblingRecord,
} from './store.js';

/** AIT-T10-006: one read-audit row per id-card export (shape of the gateway domainAuditSink). */
export interface Students360AccessAuditEntry {
  tenantId: string;
  action: string;
  entityType: string;
  entityId: string;
  actorId: string | null;
  operation: 'CREATE';
  metadata?: Record<string, unknown>;
}

export type Students360AccessAuditSink = (entry: Students360AccessAuditEntry) => Promise<void>;

export interface Students360RoutesOptions {
  service: Students360Service;
  prefix?: string;
  /** PRC-C011: portal ownership binding (guardian/parent → children, student → self). */
  studentBinding?: StudentPortalBinding;
  /**
   * PRC-M121: teacher → taught-students lookup. Without it, teacher-only roles are denied
   * discipline records (fail closed).
   */
  teacherStudentScope?: TeacherStudentScope;
  /**
   * AIT-T10-006: audit sink for exports that carry identifiers (id-card PDF). When set, the
   * PDF is sent only after its audit row is written; a failed write answers 503.
   */
  accessAuditSink?: Students360AccessAuditSink | null;
}

function tenantOf(request: FastifyRequest): string | null {
  return (request as FastifyRequest & { tenantId?: string }).tenantId ?? null;
}

function actorOf(request: FastifyRequest): string {
  const user = (request as FastifyRequest & { user?: { sub?: string; userId?: string } }).user;
  return user?.sub ?? user?.userId ?? 'system';
}

/** PRC-M121: the caller's principal ids (JWT sub and user id), for staff.user_id matching. */
function principalIdsOf(request: FastifyRequest): string[] {
  const user = (request as FastifyRequest & { user?: { sub?: unknown; userId?: unknown } }).user;
  return [user?.sub, user?.userId].filter(
    (id): id is string => typeof id === 'string' && id.trim().length > 0,
  );
}
function rolesOf(request: FastifyRequest): unknown {
  const user = (request as FastifyRequest & { user?: { roles?: unknown } }).user;
  return user?.roles ?? [];
}

function forbid(reply: FastifyReply, message = 'Forbidden') {
  return reply.status(403).send({ code: 'FORBIDDEN', message, statusCode: 403 });
}

function notFoundStudent(reply: FastifyReply) {
  return reply
    .status(404)
    .send({ code: 'NOT_FOUND', message: 'Student not found', statusCode: 404 });
}

function sendError(reply: FastifyReply, error: unknown) {
  if (error instanceof AppError) {
    return reply.status(error.statusCode).send(error.toJSON());
  }
  throw error;
}

/**
 * PRC-L367: RFC 6266/5987 Content-Disposition — ASCII fallback plus UTF-8
 * `filename*`, so non-Latin1 names never break the header (Node ERR_INVALID_CHAR).
 */
export function attachmentDisposition(fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download';
  const encoded = encodeURIComponent(fileName).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** PRC-L368: parse ?limit&offset (limit clamped to 1..100). Returns null when invalid. */
function parseListPage(query: unknown): { limit: number; offset: number } | null {
  const q = validate(ListPageQuerySchema, query ?? {});
  if (!q.success) return null;
  const limit = q.data.limit === undefined ? LIST_PAGE_DEFAULT_LIMIT : Number(q.data.limit);
  const offset = q.data.offset === undefined ? 0 : Number(q.data.offset);
  if (limit < 1 || limit > LIST_PAGE_MAX_LIMIT) return null;
  return { limit, offset };
}

function invalidPage(reply: FastifyReply) {
  return reply.status(400).send({
    code: 'VALIDATION_ERROR',
    message: `limit must be 1-${LIST_PAGE_MAX_LIMIT} and offset a non-negative integer`,
    statusCode: 400,
  });
}

function tenantRequired(reply: FastifyReply) {
  return reply
    .status(400)
    .send({ code: 'TENANT_REQUIRED', message: 'Tenant context is required', statusCode: 400 });
}

function formatPhoto(photo: PhotoRecord) {
  return {
    id: photo.id,
    studentId: photo.studentId,
    mimeType: photo.mimeType,
    sizeBytes: photo.sizeBytes,
    uploadedBy: photo.uploadedBy,
    createdAt: photo.createdAt.toISOString(),
  };
}

function formatSibling(row: SiblingRecord) {
  return {
    id: row.id,
    studentId: row.studentId,
    siblingId: row.siblingId,
    createdAt: row.createdAt.toISOString(),
  };
}

function formatConsent(row: ConsentRecord) {
  return {
    id: row.id,
    studentId: row.studentId,
    kind: row.kind,
    granted: row.granted,
    actorId: row.actorId,
    recordedAt: row.recordedAt.toISOString(),
  };
}

function formatDiscipline(row: DisciplineRecord) {
  return {
    id: row.id,
    studentId: row.studentId,
    incidentType: row.incidentType,
    severity: row.severity,
    description: row.description,
    actionTaken: row.actionTaken,
    reporterId: row.reporterId,
    incidentDate: row.incidentDate,
    visibleToParent: row.visibleToParent,
    createdAt: row.createdAt.toISOString(),
  };
}

function formatDocument(row: DocumentRecord) {
  return {
    id: row.id,
    studentId: row.studentId,
    category: row.category,
    fileName: row.fileName,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    uploadedBy: row.uploadedBy,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Route body limits sized to the upload schemas (base64 maxLength + JSON envelope headroom). */
export const PHOTO_UPLOAD_BODY_LIMIT_BYTES = 4 * 1024 * 1024;
export const DOCUMENT_UPLOAD_BODY_LIMIT_BYTES = 15 * 1024 * 1024;

export async function registerStudents360Routes(
  fastify: FastifyInstance,
  options: Students360RoutesOptions,
): Promise<void> {
  const {
    service,
    prefix = '/students',
    studentBinding,
    teacherStudentScope,
    accessAuditSink = null,
  } = options;

  /**
   * PRC-C011: central authorization for every students-360 route. These routes were previously
   * open to any authenticated caller. Rules:
   *  - all routes require the caller to be able to read the target student (staff, or a portal
   *    owner via the binding); otherwise 403 (no scope) / 404 (not their student).
   *  - mutations (POST/PUT/DELETE) require staff — portal owners are read-only here.
   *  - sensitive sub-resources: documents require medical/registrar staff (or the owning
   *    guardian for read); discipline writes require discipline staff; consents writes require
   *    registrar/admin. (Per-route refinement below the ownership gate.)
   */
  // The students-360 sub-resource path segments this hook governs. studentPlugin is
  // fastify-plugin-wrapped, so this hook would otherwise also run against sibling student-domain
  // routes (certificates, enrollment, import) where `:id` is NOT a student id. Restrict it to the
  // 360 URL shapes so the ownership gate cannot drift onto unrelated routes.
  const STUDENTS_360_SEGMENTS = [
    '/photo',
    '/id-card.pdf',
    '/siblings',
    '/consents',
    '/discipline',
    '/attendance-heatmap',
    '/documents',
  ];
  // Classify by the *matched route pattern*, not the raw request URL. The gateway mounts this
  // plugin under `/api/v1`, so a `request.url.startsWith(prefix)` test never matched in
  // production and the whole gate was skipped. The route pattern also ignores query strings and
  // percent-encoding (Fastify routes on the decoded path), same as staff `hr-routes.ts`.
  const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const STUDENTS_360_ROUTE = new RegExp(
    `${escapeRegExp(prefix)}/:id(?:${STUDENTS_360_SEGMENTS.map(escapeRegExp).join('|')})(?:/|$)`,
  );
  const routePathOf = (request: FastifyRequest): string =>
    request.routeOptions.url ?? request.url.split('?')[0] ?? request.url;

  fastify.addHook('preHandler', async (request, reply) => {
    const method = request.method.toUpperCase();
    // HEAD is served by Fastify's auto-HEAD route from the GET handler, so it is a read and must
    // pass the same gate (otherwise document filename/type/size leak without an ownership check).
    if (method === 'OPTIONS') return;

    // Only govern students-360 routes; defer everything else (certificates, enrollment, import,
    // base roster) to their own gates.
    const routePath = routePathOf(request);
    if (!STUDENTS_360_ROUTE.test(routePath)) return;

    const tenantId = tenantOf(request);
    if (!tenantId) return; // handler returns TENANT_REQUIRED

    // The student id is the first :id path segment for every 360 route.
    const studentId = (request.params as { id?: string } | undefined)?.id;
    if (!studentId) return; // let the handler's schema validation produce 400

    const roles = rolesOf(request);
    const staff = isStudentReadStaff(roles);

    // Mutations are staff-only.
    const isWrite =
      method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
    if (isWrite && !staff) {
      forbid(reply, 'Forbidden: portal roles cannot modify student records');
      return;
    }

    // Ownership: staff pass; portal readers must own the target student.
    if (!staff) {
      const scope = await resolveStudentReadScope(
        roles,
        actorOf(request),
        tenantId,
        studentBinding,
      );
      if (scope.kind === 'denied') {
        forbid(reply, 'Forbidden: role cannot read student records');
        return;
      }
      if (scope.kind === 'self' && !scope.studentIds.has(studentId)) {
        notFoundStudent(reply);
        return;
      }
    }

    // Sensitive sub-resources: student documents may contain medical/legal records and are
    // restricted to medical/registrar staff — no portal reader and no non-medical staff.
    const url = routePath;
    if (url.includes('/documents') && !isMedicalStaff(roles)) {
      forbid(reply, 'Forbidden: student documents require registrar/nurse/admin');
      return;
    }
    // Consent writes require registrar/admin.
    if (url.includes('/consents') && isWrite && !isRegistrarOrAdmin(roles)) {
      forbid(reply, 'Forbidden: consents require registrar/admin');
      return;
    }
    if (url.includes('/discipline')) {
      // PRC-M121: discipline records are not part of the general student profile. Staff need a
      // discipline role to read or write them; portal owners still read visibleToParent rows.
      if (staff && !isDisciplineStaff(roles)) {
        forbid(reply, 'Forbidden: discipline requires teacher/registrar/admin');
        return;
      }
      // PRC-M121: a teacher (no admin / registrar role) is limited to students they teach. A
      // missing or failing lookup denies (topic 7 Option A: fail closed on scope errors).
      if (staff && isSectionScopedDisciplineStaff(roles)) {
        const principalIds = principalIdsOf(request);
        let teaches = false;
        if (teacherStudentScope && principalIds.length > 0) {
          try {
            teaches = await teacherStudentScope.teachesStudent(tenantId, principalIds, studentId);
          } catch (error) {
            request.log.warn({ err: error }, 'teacher section scope lookup failed; denying');
            teaches = false;
          }
        }
        if (!teaches) {
          forbid(reply, 'Forbidden: discipline records are limited to students you teach');
          return;
        }
      }
    }
  });

  fastify.post(
    `${prefix}/:id/photo`,
    // PRC-H096: base64 photo payloads (schema max 2.8M chars) exceed Fastify's 1 MiB default.
    { bodyLimit: PHOTO_UPLOAD_BODY_LIMIT_BYTES },
    async (
      request: FastifyRequest<{ Params: { id: string }; Body: UploadPhotoDto }>,
      reply: FastifyReply,
    ) => {
      const tenantId = tenantOf(request);
      if (!tenantId) return tenantRequired(reply);
      const params = validate(StudentParamsSchema, request.params);
      if (!params.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid student ID',
          statusCode: 400,
          errors: params.errors,
        });
      }
      const body = validate(UploadPhotoSchema, request.body);
      if (!body.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid photo payload',
          statusCode: 400,
          errors: body.errors,
        });
      }
      try {
        const photo = await service.uploadPhoto(
          tenantId,
          params.data.id,
          body.data,
          actorOf(request),
        );
        return reply.status(201).send(formatPhoto(photo));
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.get(
    `${prefix}/:id/photo`,
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const tenantId = tenantOf(request);
      if (!tenantId) return tenantRequired(reply);
      const params = validate(StudentParamsSchema, request.params);
      if (!params.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid student ID',
          statusCode: 400,
          errors: params.errors,
        });
      }
      try {
        const { bytes, mimeType, signedUrl } = await service.getPhotoBytes(
          tenantId,
          params.data.id,
        );
        if (signedUrl) {
          return reply.status(200).send({ url: signedUrl, mimeType });
        }
        return reply
          .status(200)
          .header('content-type', mimeType)
          .header('x-content-type-options', 'nosniff')
          .header('cache-control', 'private, no-store')
          .send(bytes);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.get(
    `${prefix}/:id/id-card.pdf`,
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const tenantId = tenantOf(request);
      if (!tenantId) return tenantRequired(reply);
      const params = validate(StudentParamsSchema, request.params);
      if (!params.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid student ID',
          statusCode: 400,
          errors: params.errors,
        });
      }
      try {
        // AIT-T10-001 (PRC-C010): only registrar/admin roles get the national ID on the card.
        const includeNationalId = mayViewNationalId(rolesOf(request));
        const pdf = await service.renderIdCardPdf(tenantId, params.data.id, { includeNationalId });
        // AIT-T10-006: no audit row, no card (read audit as report downloads do).
        if (accessAuditSink) {
          try {
            await accessAuditSink({
              tenantId,
              action: 'id_card.export',
              entityType: 'student',
              entityId: params.data.id,
              actorId: actorOf(request),
              operation: 'CREATE',
              metadata: {
                read: true,
                export: 'id-card.pdf',
                nationalIdIncluded: includeNationalId,
              },
            });
          } catch (auditError) {
            request.log.error(
              { err: auditError, tenantId, studentId: params.data.id },
              'student id-card export audit failed',
            );
            return reply.status(503).send({
              code: 'AUDIT_UNAVAILABLE',
              message: 'ID card download is temporarily unavailable',
              statusCode: 503,
            });
          }
        }
        return reply
          .status(200)
          .header('content-type', 'application/pdf')
          .header(
            'content-disposition',
            `attachment; filename="student-${params.data.id}-id-card.pdf"`,
          )
          .header('cache-control', 'private, no-store')
          .send(pdf);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.get(
    `${prefix}/:id/siblings`,
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const tenantId = tenantOf(request);
      if (!tenantId) return tenantRequired(reply);
      const params = validate(StudentParamsSchema, request.params);
      if (!params.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid student ID',
          statusCode: 400,
          errors: params.errors,
        });
      }
      try {
        const rows = await service.listSiblings(tenantId, params.data.id);
        return reply.status(200).send({ data: rows.map(formatSibling) });
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.post(
    `${prefix}/:id/siblings`,
    async (
      request: FastifyRequest<{ Params: { id: string }; Body: CreateSiblingDto }>,
      reply: FastifyReply,
    ) => {
      const tenantId = tenantOf(request);
      if (!tenantId) return tenantRequired(reply);
      const params = validate(StudentParamsSchema, request.params);
      if (!params.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid student ID',
          statusCode: 400,
          errors: params.errors,
        });
      }
      const body = validate(CreateSiblingSchema, request.body);
      if (!body.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid sibling',
          statusCode: 400,
          errors: body.errors,
        });
      }
      try {
        const row = await service.addSibling(tenantId, params.data.id, body.data);
        return reply.status(201).send(formatSibling(row));
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.delete(
    `${prefix}/:id/siblings/:siblingId`,
    async (
      request: FastifyRequest<{ Params: { id: string; siblingId: string } }>,
      reply: FastifyReply,
    ) => {
      const tenantId = tenantOf(request);
      if (!tenantId) return tenantRequired(reply);
      const params = validate(StudentParamsSchema, { id: request.params.id });
      const sibling = validate(StudentParamsSchema, { id: request.params.siblingId });
      if (!params.success || !sibling.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid student ID',
          statusCode: 400,
        });
      }
      try {
        await service.removeSibling(tenantId, params.data.id, sibling.data.id);
        return reply.status(204).send();
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.get(
    `${prefix}/:id/consents`,
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const tenantId = tenantOf(request);
      if (!tenantId) return tenantRequired(reply);
      const params = validate(StudentParamsSchema, request.params);
      if (!params.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid student ID',
          statusCode: 400,
          errors: params.errors,
        });
      }
      try {
        const rows = await service.listConsents(tenantId, params.data.id);
        return reply.status(200).send({ data: rows.map(formatConsent) });
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.put(
    `${prefix}/:id/consents`,
    async (
      request: FastifyRequest<{ Params: { id: string }; Body: SetConsentDto }>,
      reply: FastifyReply,
    ) => {
      const tenantId = tenantOf(request);
      if (!tenantId) return tenantRequired(reply);
      const params = validate(StudentParamsSchema, request.params);
      if (!params.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid student ID',
          statusCode: 400,
          errors: params.errors,
        });
      }
      const body = validate(SetConsentSchema, request.body);
      if (!body.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid consent',
          statusCode: 400,
          errors: body.errors,
        });
      }
      try {
        const row = await service.setConsent(tenantId, params.data.id, body.data, actorOf(request));
        return reply.status(200).send(formatConsent(row));
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.get(
    `${prefix}/:id/discipline`,
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const tenantId = tenantOf(request);
      if (!tenantId) return tenantRequired(reply);
      const params = validate(StudentParamsSchema, request.params);
      if (!params.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid student ID',
          statusCode: 400,
          errors: params.errors,
        });
      }
      const page = parseListPage(request.query);
      if (!page) return invalidPage(reply);
      try {
        // PRC-C011: a portal reader (owning guardian/student) only sees incidents explicitly
        // marked visibleToParent; staff discipline roles see all. The filter is applied in the
        // store so PRC-L368 pagination totals never count hidden incidents.
        const result = await service.listDiscipline(tenantId, params.data.id, page, {
          visibleToParentOnly: !isDisciplineStaff(rolesOf(request)),
        });
        return reply.status(200).send({
          data: result.data.map(formatDiscipline),
          total: result.total,
          limit: page.limit,
          offset: page.offset,
        });
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.post(
    `${prefix}/:id/discipline`,
    async (
      request: FastifyRequest<{ Params: { id: string }; Body: CreateDisciplineDto }>,
      reply: FastifyReply,
    ) => {
      const tenantId = tenantOf(request);
      if (!tenantId) return tenantRequired(reply);
      const params = validate(StudentParamsSchema, request.params);
      if (!params.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid student ID',
          statusCode: 400,
          errors: params.errors,
        });
      }
      const body = validate(CreateDisciplineSchema, request.body);
      if (!body.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid discipline incident',
          statusCode: 400,
          errors: body.errors,
        });
      }
      try {
        const row = await service.addDiscipline(
          tenantId,
          params.data.id,
          body.data,
          actorOf(request),
        );
        return reply.status(201).send(formatDiscipline(row));
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.delete(
    `${prefix}/:id/discipline/:incidentId`,
    async (
      request: FastifyRequest<{ Params: { id: string; incidentId: string } }>,
      reply: FastifyReply,
    ) => {
      const tenantId = tenantOf(request);
      if (!tenantId) return tenantRequired(reply);
      const params = validate(StudentParamsSchema, { id: request.params.id });
      const incident = validate(StudentParamsSchema, { id: request.params.incidentId });
      if (!params.success || !incident.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid id',
          statusCode: 400,
        });
      }
      try {
        await service.removeDiscipline(tenantId, params.data.id, incident.data.id);
        return reply.status(204).send();
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.get(
    `${prefix}/:id/attendance-heatmap`,
    async (
      request: FastifyRequest<{ Params: { id: string }; Querystring: HeatmapQueryDto }>,
      reply: FastifyReply,
    ) => {
      const tenantId = tenantOf(request);
      if (!tenantId) return tenantRequired(reply);
      const params = validate(StudentParamsSchema, request.params);
      if (!params.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid student ID',
          statusCode: 400,
          errors: params.errors,
        });
      }
      const query = validate(HeatmapQuerySchema, request.query ?? {});
      if (!query.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid heatmap range',
          statusCode: 400,
          errors: query.errors,
        });
      }
      try {
        const heatmap = await service.attendanceHeatmap(
          tenantId,
          params.data.id,
          query.data.from,
          query.data.to,
        );
        return reply.status(200).send(heatmap);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  // --- W2-SIS-03 student document registry ---------------------------------

  fastify.post(
    `${prefix}/:id/documents`,
    // PRC-H096: base64 document payloads (schema max 14M chars) exceed Fastify's 1 MiB default.
    { bodyLimit: DOCUMENT_UPLOAD_BODY_LIMIT_BYTES },
    async (
      request: FastifyRequest<{ Params: { id: string }; Body: UploadDocumentDto }>,
      reply: FastifyReply,
    ) => {
      const tenantId = tenantOf(request);
      if (!tenantId) return tenantRequired(reply);
      const params = validate(StudentParamsSchema, request.params);
      if (!params.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid student ID',
          statusCode: 400,
          errors: params.errors,
        });
      }
      const body = validate(UploadDocumentSchema, request.body);
      if (!body.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid document payload',
          statusCode: 400,
          errors: body.errors,
        });
      }
      try {
        const doc = await service.uploadDocument(
          tenantId,
          params.data.id,
          body.data,
          actorOf(request),
        );
        return reply.status(201).send(formatDocument(doc));
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.get(
    `${prefix}/:id/documents`,
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const tenantId = tenantOf(request);
      if (!tenantId) return tenantRequired(reply);
      const params = validate(StudentParamsSchema, request.params);
      if (!params.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid student ID',
          statusCode: 400,
          errors: params.errors,
        });
      }
      const page = parseListPage(request.query);
      if (!page) return invalidPage(reply);
      try {
        const result = await service.listDocuments(tenantId, params.data.id, page);
        // PRC-L368: consistent { data, total, limit, offset } envelope (was a bare array).
        return reply.status(200).send({
          data: result.data.map(formatDocument),
          total: result.total,
          limit: page.limit,
          offset: page.offset,
        });
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.get(
    `${prefix}/:id/documents/:docId`,
    async (request: FastifyRequest<{ Params: DocumentParamsDto }>, reply: FastifyReply) => {
      const tenantId = tenantOf(request);
      if (!tenantId) return tenantRequired(reply);
      const params = validate(DocumentParamsSchema, request.params);
      if (!params.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid document path',
          statusCode: 400,
          errors: params.errors,
        });
      }
      try {
        const { bytes, mimeType, fileName, signedUrl } = await service.getDocumentBytes(
          tenantId,
          params.data.id,
          params.data.docId,
        );
        if (signedUrl) {
          return reply.status(200).send({ url: signedUrl, mimeType, fileName });
        }
        return reply
          .status(200)
          .header('content-type', mimeType)
          .header('content-disposition', attachmentDisposition(fileName))
          .header('x-content-type-options', 'nosniff')
          .header('cache-control', 'private, no-store')
          .send(bytes);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  fastify.delete(
    `${prefix}/:id/documents/:docId`,
    async (request: FastifyRequest<{ Params: DocumentParamsDto }>, reply: FastifyReply) => {
      const tenantId = tenantOf(request);
      if (!tenantId) return tenantRequired(reply);
      const params = validate(DocumentParamsSchema, request.params);
      if (!params.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid document path',
          statusCode: 400,
          errors: params.errors,
        });
      }
      try {
        await service.removeDocument(tenantId, params.data.id, params.data.docId);
        return reply.status(204).send();
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );
}
