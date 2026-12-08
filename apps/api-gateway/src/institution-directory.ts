/**
 * Tenant-scoped institution directory aggregates.
 *
 * Students enrolled, staff assigned, and today's attendance are read from
 * existing tables (enrollments, staff_assignments, student_attendance).
 * Missing tables or no database return nulls — never fabricated counts.
 * Board labels come only from `boards`, never from geographic area names.
 */
import {
  attendanceDayRollupSql,
  attendanceRatePercent,
  isSchoolBoundPrincipal,
  principalInstitutions,
} from '@proctira/common';
import { getSharedPgPool, withPgTenant, type PgQueryable } from '@proctira/database';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import {
  sharedTenantTimeZoneResolver,
  tenantAttendanceWindow,
  type TenantTimeZoneResolver,
} from './tenant-timezone.js';

export interface InstitutionDirectorySchool {
  studentCount: number | null;
  staffCount: number | null;
  attendancePercent: number | null;
}

export interface InstitutionDirectoryContext {
  organizationName: string | null;
  /** Education board code or name. Never a geographic area. */
  boardLabel: string | null;
  studentsEnrolled: number | null;
  /** Schools with at least one student-attendance row dated today. */
  reportingToday: number | null;
  /** True when the source table was readable. Missing schools then mean zero. */
  studentsAvailable: boolean;
  staffAvailable: boolean;
  attendanceAvailable: boolean;
  schools: Record<string, InstitutionDirectorySchool>;
}

export const EMPTY_DIRECTORY_CONTEXT: InstitutionDirectoryContext = {
  organizationName: null,
  boardLabel: null,
  studentsEnrolled: null,
  reportingToday: null,
  studentsAvailable: false,
  staffAvailable: false,
  attendanceAvailable: false,
  schools: {},
};

interface BoardRow {
  code: string;
  name: string;
}

/** Board chip text. Area names are not accepted as a board. */
export function boardLabelFromRows(rows: BoardRow[]): string | null {
  const labels = rows
    .map((row) => {
      const code = row.code?.trim();
      const name = row.name?.trim();
      if (code && code.length > 0 && code.length <= 16) return code;
      return name || code || '';
    })
    .filter((label) => label.length > 0);
  if (labels.length === 0) return null;
  if (labels.length <= 3) return labels.join(' · ');
  return `${labels.slice(0, 3).join(' · ')} …`;
}

/** PRC-M009: a missing table is a normal state; a thrown query error propagates (→ 503). */
async function relationExists(client: PgQueryable, name: string): Promise<boolean> {
  const result = await client.query(`SELECT to_regclass($1) AS reg`, [`public.${name}`]);
  const row = result.rows[0] as { reg?: string | null } | undefined;
  return Boolean(row?.reg);
}

function asNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

async function scalar(client: PgQueryable, sql: string, params: unknown[]): Promise<number | null> {
  const result = await client.query(sql, params);
  const row = result.rows[0] as Record<string, unknown> | undefined;
  return asNumber(row?.['value']);
}

/**
 * PRC-M008: `today` is the tenant's calendar date (tenant timezone), never the database's
 * CURRENT_DATE, and the per-school rate is the topic 12 formula over that day.
 */
export async function loadInstitutionDirectoryContext(
  tenantId: string,
  client: PgQueryable,
  today: string,
): Promise<InstitutionDirectoryContext> {
  const context: InstitutionDirectoryContext = {
    organizationName: null,
    boardLabel: null,
    studentsEnrolled: null,
    reportingToday: null,
    studentsAvailable: false,
    staffAvailable: false,
    attendanceAvailable: false,
    schools: {},
  };

  if (await relationExists(client, 'tenants')) {
    const result = await client.query(
      `SELECT name FROM tenants WHERE id = $1::uuid AND deleted_at IS NULL LIMIT 1`,
      [tenantId],
    );
    const row = result.rows[0] as { name?: unknown } | undefined;
    context.organizationName = typeof row?.name === 'string' ? row.name : null;
  }

  if (await relationExists(client, 'boards')) {
    const result = await client.query(
      `SELECT code, name
         FROM boards
        WHERE tenant_id = $1::uuid
          AND deleted_at IS NULL
        ORDER BY name
        LIMIT 8`,
      [tenantId],
    );
    const rows = result.rows as BoardRow[];
    context.boardLabel = boardLabelFromRows(rows);
  }

  const hasEnrollments = await relationExists(client, 'enrollments');
  const hasStaff = await relationExists(client, 'staff_assignments');
  const hasAttendance = await relationExists(client, 'student_attendance');

  if (hasEnrollments) {
    context.studentsEnrolled = await scalar(
      client,
      `SELECT COUNT(*)::int AS value
         FROM enrollments
        WHERE tenant_id = $1::uuid
          AND status = 'ENROLLED'`,
      [tenantId],
    );
    context.studentsAvailable = context.studentsEnrolled !== null;
    const result = await client.query(
      `SELECT institution_id::text AS id, COUNT(*)::int AS student_count
         FROM enrollments
        WHERE tenant_id = $1::uuid
          AND status = 'ENROLLED'
        GROUP BY institution_id`,
      [tenantId],
    );
    for (const row of result.rows as { id?: unknown; student_count?: unknown }[]) {
      if (typeof row.id !== 'string') continue;
      context.schools[row.id] = {
        studentCount: asNumber(row.student_count),
        staffCount: null,
        attendancePercent: null,
      };
    }
  }

  if (hasStaff) {
    const result = await client.query(
      `SELECT institution_id::text AS id, COUNT(DISTINCT staff_id)::int AS staff_count
         FROM staff_assignments
        WHERE tenant_id = $1::uuid
          AND status = 'ACTIVE'
          AND (end_date IS NULL OR end_date >= $2::date)
        GROUP BY institution_id`,
      [tenantId, today],
    );
    for (const row of result.rows as { id?: unknown; staff_count?: unknown }[]) {
      if (typeof row.id !== 'string') continue;
      const existing = context.schools[row.id] ?? {
        studentCount: null,
        staffCount: null,
        attendancePercent: null,
      };
      existing.staffCount = asNumber(row.staff_count);
      context.schools[row.id] = existing;
    }
    context.staffAvailable = true;
  }

  if (hasAttendance) {
    context.attendanceAvailable = true;
    context.reportingToday = await scalar(
      client,
      `SELECT COUNT(DISTINCT institution_id)::int AS value
         FROM student_attendance
        WHERE tenant_id = $1::uuid
          AND date = $2::date`,
      [tenantId, today],
    );
    const result = await client.query(
      attendanceDayRollupSql(
        `SELECT institution_id::text AS id, student_id, date, status
           FROM student_attendance
          WHERE tenant_id = $1::uuid
            AND date = $2::date`,
        ['id'],
      ),
      [tenantId, today],
    );
    for (const row of result.rows as {
      id?: unknown;
      attended_days?: unknown;
      counted_days?: unknown;
    }[]) {
      if (typeof row.id !== 'string') continue;
      const existing = context.schools[row.id] ?? {
        studentCount: null,
        staffCount: null,
        attendancePercent: null,
      };
      const rate = attendanceRatePercent({
        attendedDays: Number(row.attended_days ?? 0),
        countedDays: Number(row.counted_days ?? 0),
      });
      // Whole percent, as before (directory cards show an integer).
      existing.attendancePercent = rate === null ? null : Math.round(rate);
      context.schools[row.id] = existing;
    }
  }

  return context;
}

/**
 * PRC-H004 (fix step 6): a school-bound caller only sees its own schools' rows, and the
 * tenant-wide KPIs are recomputed from those rows so other schools' totals do not leak.
 */
export function scopeDirectoryContextToInstitutions(
  context: InstitutionDirectoryContext,
  allowed: readonly string[],
): InstitutionDirectoryContext {
  const allowedSet = new Set(allowed);
  const schools: Record<string, InstitutionDirectorySchool> = {};
  for (const [id, school] of Object.entries(context.schools)) {
    if (allowedSet.has(id)) schools[id] = { ...school };
  }
  const rows = Object.values(schools);
  const sum = (values: Array<number | null>): number =>
    values.reduce<number>((total, value) => total + (value ?? 0), 0);
  return {
    ...context,
    studentsEnrolled:
      context.studentsEnrolled === null ? null : sum(rows.map((row) => row.studentCount)),
    reportingToday:
      context.reportingToday === null
        ? null
        : rows.filter((row) => row.attendancePercent !== null).length,
    schools,
  };
}
export function registerInstitutionDirectoryRoutes(
  fastify: FastifyInstance,
  deps: { timeZone?: TenantTimeZoneResolver; now?: () => Date } = {},
): void {
  fastify.get(
    '/institutions/directory-context',
    async function directoryContextHandler(request: FastifyRequest, reply: FastifyReply) {
      const tenantId = (request as FastifyRequest & { tenantId?: string }).tenantId;
      if (!tenantId) {
        return reply.status(400).send({
          code: 'TENANT_REQUIRED',
          message: 'Tenant context is required',
          statusCode: 400,
        });
      }

      const pool = getSharedPgPool();
      if (!pool) {
        // No database configured (dev / in-memory): an explicit, logged, non-error
        // state — every *Available flag is false, so clients do not read zeros.
        request.log.warn({ reqId: request.id }, 'directory context: no database configured');
        return reply.status(200).send({ ...EMPTY_DIRECTORY_CONTEXT, degraded: true });
      }

      try {
        const { today } = await tenantAttendanceWindow(
          deps.timeZone ?? sharedTenantTimeZoneResolver(),
          tenantId,
          deps.now?.() ?? new Date(),
        );
        const context = await withPgTenant(pool, tenantId, (client) =>
          loadInstitutionDirectoryContext(tenantId, client, today),
        );
        const user = (request as FastifyRequest & { user?: unknown }).user as
          Parameters<typeof isSchoolBoundPrincipal>[0] | undefined;
        if (isSchoolBoundPrincipal(user)) {
          return reply
            .status(200)
            .send(scopeDirectoryContextToInstitutions(context, principalInstitutions(user)));
        }
        return reply.status(200).send(context);
      } catch (error) {
        // PRC-M009: a DB failure is a 503 with a log line, not an empty 200.
        request.log.error({ err: error, reqId: request.id }, 'directory context unavailable');
        return reply.status(503).send({
          code: 'DIRECTORY_CONTEXT_UNAVAILABLE',
          message: 'Institution directory is temporarily unavailable.',
          statusCode: 503,
        });
      }
    },
  );
}
