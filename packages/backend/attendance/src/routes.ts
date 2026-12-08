/**
 * Attendance Routes
 *
 * POST   /attendance/student          - Record single student attendance
 * POST   /attendance/student/bulk     - Record bulk student attendance (class)
 * POST   /attendance/staff            - Record staff attendance
 * GET    /attendance/roster           - Get class roster with attendance
 * GET    /attendance/config/:institutionId - Get institution attendance config
 *
 * Requirements:
 * - 9.1: Student attendance recording with configurable mode
 * - 9.2: Staff attendance with leave types
 * - 9.3: Pre-populate roster from enrollment
 * - 9.7: Date validation (no future dates)
 */
import { AppError } from '@proctira/common';
import { Type, UuidSchema, validate } from '@proctira/validation';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';

import { enforceAttendanceRouteAccess } from './attendance-http-guard.js';
import type { AttendanceService } from './attendance-service.js';
import {
  RecordStudentAttendanceSchema,
  RecordBulkStudentAttendanceSchema,
  RecordStaffAttendanceSchema,
  ClassRosterQuerySchema,
  AttendancePercentageQuerySchema,
  AbsenceThresholdCheckQuerySchema,
  UpdateAttendanceSettingsSchema,
  isValidIsoDate,
  type UpdateAttendanceSettingsInput,
  type RecordStudentAttendanceInput,
  type RecordBulkStudentAttendanceInput,
  type RecordStaffAttendanceInput,
  type ClassRosterQuery,
  type AttendancePercentageQueryInput,
  type AbsenceThresholdCheckQueryInput,
} from './schemas.js';

/** AIT-T02-003: the audit route's path id (any UUID version, as #805). */
const AuditTrailParamsSchema = Type.Object({ attendanceId: UuidSchema });

/**
 * PRC-M496 part 2: `DatePattern` matches shape (`YYYY-MM-DD`) but not real
 * calendar validity — `2026-02-30` passes the regex. This guard runs after
 * schema validation and 400s any field whose value is shape-valid but not a
 * real date, instead of letting it reach a silently-rolling-over `Date`
 * construction downstream.
 */
function firstInvalidCalendarDate(
  data: Record<string, unknown>,
  fields: readonly string[],
): string | null {
  for (const field of fields) {
    const value = data[field];
    if (typeof value === 'string' && !isValidIsoDate(value)) {
      return field;
    }
  }
  return null;
}

function sendInvalidDateError(reply: FastifyReply, field: string) {
  return reply.status(400).send({
    code: 'VALIDATION_ERROR',
    message: 'Validation failed',
    statusCode: 400,
    errors: [{ field, rule: 'format', message: `${field} is not a valid calendar date` }],
  });
}

/**
 * PRC-M468 / DR45: attendance never stores device location. A write that
 * carries location keys (top level, or inside an array of records) is
 * refused with 400 instead of being silently accepted.
 */
const DEVICE_LOCATION_KEYS = new Set([
  'latitude',
  'longitude',
  'lat',
  'lng',
  'lon',
  'location',
  'geolocation',
  'coordinates',
]);

export function deviceLocationField(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    if (DEVICE_LOCATION_KEYS.has(key.toLowerCase())) return key;
    if (Array.isArray(value)) {
      for (const [index, item] of value.entries()) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const nested = Object.keys(item as Record<string, unknown>).find((k) =>
          DEVICE_LOCATION_KEYS.has(k.toLowerCase()),
        );
        if (nested) return `${key}[${index}].${nested}`;
      }
    }
  }
  return null;
}

/**
 * Options for registering attendance routes.
 */
export interface AttendanceRoutesOptions {
  attendanceService: AttendanceService;
  /** Route prefix (default: '/attendance') */
  prefix?: string;
}

/**
 * Formats a student attendance entity to the API response shape.
 */
function formatStudentAttendanceResponse(entity: {
  id: string;
  studentId: string;
  institutionId: string;
  classId: string;
  academicPeriodId: string;
  date: string;
  subjectId: string | null;
  periodId: string | null;
  status: string;
  comment: string | null;
  recordedBy: string;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: entity.id,
    studentId: entity.studentId,
    institutionId: entity.institutionId,
    classId: entity.classId,
    academicPeriodId: entity.academicPeriodId,
    date: entity.date,
    subjectId: entity.subjectId,
    periodId: entity.periodId,
    status: entity.status,
    comment: entity.comment,
    recordedBy: entity.recordedBy,
    createdAt: entity.createdAt.toISOString(),
    updatedAt: entity.updatedAt.toISOString(),
  };
}

/**
 * Formats a staff attendance entity to the API response shape.
 */
function formatStaffAttendanceResponse(entity: {
  id: string;
  staffId: string;
  institutionId: string;
  date: string;
  status: string;
  leaveTypeId: string | null;
  comment: string | null;
  recordedBy: string;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: entity.id,
    staffId: entity.staffId,
    institutionId: entity.institutionId,
    date: entity.date,
    status: entity.status,
    leaveTypeId: entity.leaveTypeId,
    comment: entity.comment,
    recordedBy: entity.recordedBy,
    createdAt: entity.createdAt.toISOString(),
    updatedAt: entity.updatedAt.toISOString(),
  };
}

/**
 * Register attendance routes on a Fastify instance.
 */
export async function registerAttendanceRoutes(
  fastify: FastifyInstance,
  options: AttendanceRoutesOptions,
): Promise<void> {
  const { attendanceService, prefix = '/attendance' } = options;

  // W1-SEC-02: package-level RBAC (clears deferred attendance inventory residual).
  fastify.addHook('preHandler', async (request, reply) => {
    if (!enforceAttendanceRouteAccess(request, reply)) {
      return reply;
    }
    const method = request.method.toUpperCase();
    if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
      const field = deviceLocationField(request.body);
      if (field) {
        return reply.status(400).send({
          code: 'DEVICE_LOCATION_NOT_ACCEPTED',
          message: 'Attendance does not accept device location',
          statusCode: 400,
          errors: [
            { field, rule: 'not_allowed', message: 'Remove device location from the request' },
          ],
        });
      }
    }
  });

  /**
   * POST /attendance/student
   * Record a single student's attendance.
   */
  fastify.post(
    `${prefix}/student`,
    async function recordStudentHandler(
      request: FastifyRequest<{ Body: RecordStudentAttendanceInput }>,
      reply: FastifyReply,
    ) {
      const result = validate(RecordStudentAttendanceSchema, request.body);
      if (!result.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          statusCode: 400,
          errors: result.errors,
        });
      }
      const badDateField = firstInvalidCalendarDate(result.data, ['date']);
      if (badDateField) {
        return sendInvalidDateError(reply, badDateField);
      }

      const tenantId = (request as FastifyRequest & { tenantId?: string }).tenantId;
      if (!tenantId) {
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      }

      // Use authenticated user ID or fallback
      const user = (request as FastifyRequest & { user?: { sub?: string; roles?: unknown } }).user;
      const recordedBy = user?.sub ?? 'system';

      try {
        // PRC-M172: pass the actor so a teacher's write is scoped to their assigned class.
        const record = await attendanceService.recordStudentAttendance(
          tenantId,
          result.data,
          recordedBy,
          user ? { id: user.sub, sub: user.sub, roles: user.roles } : undefined,
        );
        return reply.status(201).send(formatStudentAttendanceResponse(record));
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  /**
   * POST /attendance/student/bulk
   * Record attendance for an entire class.
   */
  fastify.post(
    `${prefix}/student/bulk`,
    async function recordBulkStudentHandler(
      request: FastifyRequest<{ Body: RecordBulkStudentAttendanceInput }>,
      reply: FastifyReply,
    ) {
      const result = validate(RecordBulkStudentAttendanceSchema, request.body);
      if (!result.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          statusCode: 400,
          errors: result.errors,
        });
      }
      const badDateField = firstInvalidCalendarDate(result.data, ['date']);
      if (badDateField) {
        return sendInvalidDateError(reply, badDateField);
      }

      const tenantId = (request as FastifyRequest & { tenantId?: string }).tenantId;
      if (!tenantId) {
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      }

      const user = (request as FastifyRequest & { user?: { sub?: string; roles?: unknown } }).user;
      const recordedBy = user?.sub ?? 'system';

      try {
        // PRC-M172: pass the actor so a teacher's write is scoped to their assigned class.
        const bulkResult = await attendanceService.recordBulkStudentAttendance(
          tenantId,
          result.data,
          recordedBy,
          user ? { id: user.sub, sub: user.sub, roles: user.roles } : undefined,
        );
        return reply.status(201).send({
          recorded: bulkResult.recorded.map(formatStudentAttendanceResponse),
          updated: bulkResult.updated.map(formatStudentAttendanceResponse),
          errors: bulkResult.errors,
          summary: {
            totalRecorded: bulkResult.recorded.length,
            totalUpdated: bulkResult.updated.length,
            totalErrors: bulkResult.errors.length,
          },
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
   * POST /attendance/staff
   * Record staff attendance.
   */
  fastify.post(
    `${prefix}/staff`,
    async function recordStaffHandler(
      request: FastifyRequest<{ Body: RecordStaffAttendanceInput }>,
      reply: FastifyReply,
    ) {
      const result = validate(RecordStaffAttendanceSchema, request.body);
      if (!result.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          statusCode: 400,
          errors: result.errors,
        });
      }
      const badDateField = firstInvalidCalendarDate(result.data, ['date']);
      if (badDateField) {
        return sendInvalidDateError(reply, badDateField);
      }

      const tenantId = (request as FastifyRequest & { tenantId?: string }).tenantId;
      if (!tenantId) {
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      }

      const recordedBy =
        (request as FastifyRequest & { user?: { sub?: string } }).user?.sub ?? 'system';

      try {
        const record = await attendanceService.recordStaffAttendance(
          tenantId,
          result.data,
          recordedBy,
        );
        return reply.status(201).send(formatStaffAttendanceResponse(record));
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  /**
   * GET /attendance/roster
   * Get class roster with existing attendance data for a date.
   */
  fastify.get(
    `${prefix}/roster`,
    async function getRosterHandler(
      request: FastifyRequest<{ Querystring: ClassRosterQuery }>,
      reply: FastifyReply,
    ) {
      const result = validate(ClassRosterQuerySchema, { ...request.query });
      if (!result.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          statusCode: 400,
          errors: result.errors,
        });
      }
      const badDateField = firstInvalidCalendarDate(result.data, ['date']);
      if (badDateField) {
        return sendInvalidDateError(reply, badDateField);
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
        const roster = await attendanceService.getClassRoster(
          tenantId,
          result.data.classId,
          result.data.academicPeriodId,
          result.data.date,
          result.data.subjectId !== undefined || result.data.periodId !== undefined
            ? { subjectId: result.data.subjectId ?? null, periodId: result.data.periodId ?? null }
            : undefined,
        );
        return reply.status(200).send({ data: roster });
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  /**
   * GET /attendance/config/:institutionId
   * Get institution attendance configuration.
   */
  fastify.get(
    `${prefix}/config/:institutionId`,
    async function getConfigHandler(
      request: FastifyRequest<{ Params: { institutionId: string } }>,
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

      const { institutionId } = request.params;

      try {
        const config = await attendanceService.getAttendanceConfig(tenantId, institutionId);
        return reply.status(200).send(config);
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  /**
   * GET /attendance/settings — PRC-M496: the tenant's attendance settings (attendance read).
   * PUT /attendance/settings — set the back-dating window (attendance manage; the gateway
   * inventory rule `attendance.settings` requires `{attendance: manage}` too).
   */
  fastify.get(
    `${prefix}/settings`,
    async function getSettingsHandler(request: FastifyRequest, reply: FastifyReply) {
      const tenantId = (request as FastifyRequest & { tenantId?: string }).tenantId;
      if (!tenantId) {
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      }
      return reply.status(200).send(await attendanceService.getAttendanceSettings(tenantId));
    },
  );

  fastify.put(
    `${prefix}/settings`,
    async function putSettingsHandler(
      request: FastifyRequest<{ Body: UpdateAttendanceSettingsInput }>,
      reply: FastifyReply,
    ) {
      const result = validate(UpdateAttendanceSettingsSchema, request.body ?? {});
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
      const actorId = (request as FastifyRequest & { user?: { sub?: string } }).user?.sub ?? null;
      try {
        const saved = await attendanceService.updateAttendanceSettings(
          tenantId,
          result.data,
          actorId,
        );
        return reply.status(200).send(saved);
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  /**
   * GET /attendance/percentage
   * Calculate attendance percentage for a student, class, or institution.
   *
   * Requirement 9.4: Calculate attendance percentages per student, class, and
   * institution for configurable date ranges, rounded to two decimal places.
   */
  fastify.get(
    `${prefix}/percentage`,
    async function getPercentageHandler(
      request: FastifyRequest<{ Querystring: AttendancePercentageQueryInput }>,
      reply: FastifyReply,
    ) {
      const result = validate(AttendancePercentageQuerySchema, { ...request.query });
      if (!result.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          statusCode: 400,
          errors: result.errors,
        });
      }
      const badDateField = firstInvalidCalendarDate(result.data, ['startDate', 'endDate']);
      if (badDateField) {
        return sendInvalidDateError(reply, badDateField);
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
        const percentage = await attendanceService.calculateAttendancePercentage(
          tenantId,
          result.data,
        );
        return reply.status(200).send(percentage);
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  /**
   * POST /attendance/reports/export
   * PRC-M082: explicit export action for the attendance report. Same
   * computation as GET /percentage, but as a mutating request so the
   * gateway's mutation audit trail records who exported which scope/range.
   */
  fastify.post(
    `${prefix}/reports/export`,
    async function exportReportHandler(
      request: FastifyRequest<{ Body: AttendancePercentageQueryInput }>,
      reply: FastifyReply,
    ) {
      const result = validate(AttendancePercentageQuerySchema, { ...(request.body ?? {}) });
      if (!result.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          statusCode: 400,
          errors: result.errors,
        });
      }
      const badDateField = firstInvalidCalendarDate(result.data, ['startDate', 'endDate']);
      if (badDateField) {
        return sendInvalidDateError(reply, badDateField);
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
        const percentage = await attendanceService.calculateAttendancePercentage(
          tenantId,
          result.data,
        );
        return reply.status(200).send({ ...percentage, exportedAt: new Date().toISOString() });
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  /**
   * GET /attendance/threshold-check
   * Check if a student's absence count exceeds the configured threshold.
   *
   * Requirement 9.5: Trigger alert notification when threshold exceeded.
   */
  fastify.get(
    `${prefix}/threshold-check`,
    async function thresholdCheckHandler(
      request: FastifyRequest<{ Querystring: AbsenceThresholdCheckQueryInput }>,
      reply: FastifyReply,
    ) {
      const result = validate(AbsenceThresholdCheckQuerySchema, { ...request.query });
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
        const thresholdResult = await attendanceService.checkAbsenceThreshold(
          tenantId,
          result.data.studentId,
          result.data.institutionId,
        );
        return reply.status(200).send(thresholdResult);
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );

  /**
   * GET /attendance/audit/:attendanceId
   * Get audit trail for a specific attendance record.
   *
   * Requirement 9.6: Maintain audit trail of changes with previous status value.
   */
  fastify.get(
    `${prefix}/audit/:attendanceId`,
    async function getAuditTrailHandler(
      request: FastifyRequest<{ Params: { attendanceId: string } }>,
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

      // AIT-T02-003: a non-UUID id must not reach Prisma ("Error creating UUID" -> 500).
      const params = validate(AuditTrailParamsSchema, request.params);
      if (!params.success) {
        return reply.status(400).send({
          code: 'VALIDATION_ERROR',
          message: 'Invalid attendance ID',
          statusCode: 400,
          errors: params.errors,
        });
      }
      const { attendanceId } = params.data;

      try {
        const auditTrail = await attendanceService.getAttendanceAuditTrail(attendanceId, tenantId);
        return reply.status(200).send({ data: auditTrail });
      } catch (error: unknown) {
        if (error instanceof AppError) {
          return reply.status(error.statusCode).send(error.toJSON());
        }
        throw error;
      }
    },
  );
}
