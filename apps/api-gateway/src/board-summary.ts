/**
 * G-809 — Board-level rollup summary for the mounted insights `/reports` surface.
 *
 * When DATABASE_URL is set (and forceMemory is not), queries Postgres for
 * institution / enrolment / attendance / fees / LMS aggregates scoped to a
 * board (or area) id. Missing tables/columns (to_regclass / information_schema
 * misses) yield zeros. PRC-M009: a real query / pool failure is NOT swallowed
 * into zeros — it raises BoardSummaryUnavailableError (route → logged 503).
 *
 * Without Postgres (or in forceMemory tests), uses a seedable in-memory map.
 */
import { attendanceDayRollupSql, attendanceRatePercent } from '@proctira/common';
import { getSharedPgPool, withPgTenant, type PgQueryable } from '@proctira/database';

import {
  sharedTenantTimeZoneResolver,
  tenantAttendanceWindow,
  type TenantTimeZoneResolver,
} from './tenant-timezone.js';

export interface BoardSchoolBreakdown {
  institutionId: string;
  name: string;
  enrolment: number;
}

export interface BoardSummary {
  boardId: string;
  generatedAt: string;
  schools: number;
  enrolment: number;
  attendancePercent: number | null;
  feesCollectedCents: number;
  lmsCompletionPercent: number | null;
  schoolsBreakdown: BoardSchoolBreakdown[];
}

/** PRC-M009: Postgres rollup failed — callers must surface 503, never zeros. */
export class BoardSummaryUnavailableError extends Error {
  constructor(cause?: unknown) {
    super('Board summary is temporarily unavailable', { cause });
    this.name = 'BoardSummaryUnavailableError';
  }
}

/** In-memory seed map (tests / no DATABASE_URL). Cleared between suites via helper. */
const memorySummaries = new Map<string, BoardSummary>();

export function emptyBoardSummary(
  boardId: string,
  generatedAt = new Date().toISOString(),
): BoardSummary {
  return {
    boardId,
    generatedAt,
    schools: 0,
    enrolment: 0,
    attendancePercent: null,
    feesCollectedCents: 0,
    lmsCompletionPercent: null,
    schoolsBreakdown: [],
  };
}

/** Test helper: seed an in-memory board summary (forceMemory / no DB path). */
export function seedBoardSummaryForTests(
  boardId: string,
  partial: Partial<Omit<BoardSummary, 'boardId'>> = {},
): BoardSummary {
  const summary: BoardSummary = {
    ...emptyBoardSummary(boardId),
    ...partial,
    boardId,
    generatedAt: partial.generatedAt ?? new Date().toISOString(),
  };
  memorySummaries.set(boardId, summary);
  return summary;
}

/** Test helper: clear seeded summaries. */
export function clearBoardSummariesForTests(): void {
  memorySummaries.clear();
}

function isPgEnabled(forceMemory?: boolean): boolean {
  if (forceMemory) return false;
  return Boolean(process.env.DATABASE_URL?.trim());
}

/** Table-missing is a normal state (null to_regclass); a thrown error is a DB failure. */
async function relationExists(client: PgQueryable, name: string): Promise<boolean> {
  const result = await client.query(`SELECT to_regclass($1) AS reg`, [`public.${name}`]);
  const row = result.rows[0] as { reg?: string | null } | undefined;
  return Boolean(row?.reg);
}

async function columnExists(client: PgQueryable, table: string, column: string): Promise<boolean> {
  const result = await client.query(
    `SELECT 1 AS ok
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = $1
         AND column_name = $2
       LIMIT 1`,
    [table, column],
  );
  return result.rows.length > 0;
}

async function safeNumber(
  client: PgQueryable,
  sql: string,
  params: unknown[],
  field = 'value',
): Promise<number> {
  const result = await client.query(sql, params);
  const row = result.rows[0] as Record<string, unknown> | undefined;
  const raw = row?.[field];
  const n = typeof raw === 'number' ? raw : Number(raw ?? 0);
  return Number.isFinite(n) ? n : 0;
}

async function loadFromPostgres(
  tenantId: string,
  boardId: string,
  attendanceWindow: { today: string; windowStart: string },
): Promise<BoardSummary> {
  const pool = getSharedPgPool();
  if (!pool) throw new BoardSummaryUnavailableError(new Error('Postgres pool unavailable'));
  try {
    return await withPgTenant(pool, tenantId, async (client) => {
      const summary = emptyBoardSummary(boardId);

      if (!(await relationExists(client, 'institutions'))) {
        return summary;
      }

      const hasBoardCol = await columnExists(client, 'institutions', 'board_id');
      const hasAreaCol = await columnExists(client, 'institutions', 'area_id');
      const hasDeleted = await columnExists(client, 'institutions', 'deleted_at');

      const deletedClause = hasDeleted ? 'AND deleted_at IS NULL' : '';
      let institutionsSql: string;
      let institutionsParams: unknown[];

      if (hasBoardCol && hasAreaCol) {
        institutionsSql = `
          SELECT id::text AS id, name
          FROM institutions
          WHERE (board_id::text = $1 OR area_id::text = $1)
            ${deletedClause}
          ORDER BY name ASC`;
        institutionsParams = [boardId];
      } else if (hasBoardCol) {
        institutionsSql = `
          SELECT id::text AS id, name
          FROM institutions
          WHERE board_id::text = $1
            ${deletedClause}
          ORDER BY name ASC`;
        institutionsParams = [boardId];
      } else if (hasAreaCol) {
        institutionsSql = `
          SELECT id::text AS id, name
          FROM institutions
          WHERE area_id::text = $1
            ${deletedClause}
          ORDER BY name ASC`;
        institutionsParams = [boardId];
      } else {
        // No board/area column — fall back to all institutions for the tenant (RLS).
        institutionsSql = `
          SELECT id::text AS id, name
          FROM institutions
          WHERE TRUE ${deletedClause}
          ORDER BY name ASC`;
        institutionsParams = [];
      }

      let institutionRows: Array<{ id: string; name: string }> = [];
      try {
        const result = await client.query(institutionsSql, institutionsParams);
        institutionRows = (result.rows as Array<{ id: string; name: string }>).map((r) => ({
          id: String(r.id),
          name: String(r.name ?? ''),
        }));
      } catch (error) {
        throw new BoardSummaryUnavailableError(error);
      }

      summary.schools = institutionRows.length;
      if (institutionRows.length === 0) {
        return summary;
      }

      const institutionIds = institutionRows.map((r) => r.id);
      const enrolmentByInstitution = new Map<string, number>();

      if (await relationExists(client, 'enrollments')) {
        try {
          const result = await client.query(
            `SELECT institution_id::text AS institution_id, COUNT(*)::int AS cnt
             FROM enrollments
             WHERE institution_id::text = ANY($1::text[])
             GROUP BY institution_id`,
            [institutionIds],
          );
          for (const row of result.rows as Array<{ institution_id: string; cnt: number }>) {
            enrolmentByInstitution.set(String(row.institution_id), Number(row.cnt) || 0);
          }
        } catch (error) {
          throw new BoardSummaryUnavailableError(error);
        }
      } else if (await relationExists(client, 'students')) {
        const total = await safeNumber(client, `SELECT COUNT(*)::int AS value FROM students`, []);
        summary.enrolment = total;
      }

      let enrolmentTotal = 0;
      summary.schoolsBreakdown = institutionRows.map((inst) => {
        const enrolment = enrolmentByInstitution.get(inst.id) ?? 0;
        enrolmentTotal += enrolment;
        return {
          institutionId: inst.id,
          name: inst.name,
          enrolment,
        };
      });
      if (enrolmentByInstitution.size > 0) {
        summary.enrolment = enrolmentTotal;
      }

      if (await relationExists(client, 'student_attendance')) {
        try {
          // PRC-M008: the topic 12 formula (day level, EXCUSED out of the denominator) over
          // the 30 days ending on the tenant's today, not every row ever recorded.
          const result = await client.query(
            attendanceDayRollupSql(
              `SELECT student_id, date, status
                 FROM student_attendance
                WHERE institution_id::text = ANY($1::text[])
                  AND date >= $2::date
                  AND date <= $3::date`,
            ),
            [institutionIds, attendanceWindow.windowStart, attendanceWindow.today],
          );
          const row = result.rows[0] as
            { attended_days?: unknown; counted_days?: unknown } | undefined;
          summary.attendancePercent = attendanceRatePercent({
            attendedDays: Number(row?.attended_days ?? 0),
            countedDays: Number(row?.counted_days ?? 0),
          });
        } catch (error) {
          throw new BoardSummaryUnavailableError(error);
        }
      }

      // G-809 fee scope. parent_fee_payments has no institution_id, so a payment is
      // attributed to a school through its invoice. Without this predicate the sum
      // is tenant-wide: because boards.tenant_id permits several boards per tenant,
      // every board was shown every other board's collections, while each sibling
      // metric here is board-scoped.
      //
      // Attribution, in preference order:
      //   1. invoice.class_id -> classes.institution_id. Unambiguous, since a class
      //      belongs to exactly one institution.
      //   2. the enrolment that was active when the payment was taken. Temporal,
      //      because a student may transfer between schools mid-year.
      //
      // When neither path resolves the payment is excluded, so the figure can
      // understate. That is deliberate: an understated total is recoverable, whereas
      // surfacing another board's revenue is not.
      if (
        (await relationExists(client, 'parent_fee_payments')) &&
        (await relationExists(client, 'parent_fee_invoices'))
      ) {
        const hasClassPath =
          (await relationExists(client, 'classes')) &&
          (await columnExists(client, 'parent_fee_invoices', 'class_id')) &&
          (await columnExists(client, 'classes', 'institution_id'));
        const hasEnrolmentPath =
          (await relationExists(client, 'enrollments')) &&
          (await columnExists(client, 'parent_fee_invoices', 'student_id')) &&
          (await columnExists(client, 'enrollments', 'institution_id'));

        if (hasClassPath || hasEnrolmentPath) {
          const classJoin = hasClassPath
            ? 'LEFT JOIN classes c ON c.id = i.class_id'
            : 'LEFT JOIN (SELECT NULL::uuid AS id, NULL::uuid AS institution_id) c ON FALSE';
          const enrolmentJoin = hasEnrolmentPath
            ? `LEFT JOIN LATERAL (
                 SELECT e.institution_id
                   FROM enrollments e
                  WHERE e.student_id = i.student_id
                    AND (p.paid_at IS NULL OR e.enrolled_at IS NULL OR e.enrolled_at <= p.paid_at)
                    AND (e.exited_at IS NULL OR p.paid_at IS NULL OR e.exited_at >= p.paid_at)
                  ORDER BY e.enrolled_at DESC NULLS LAST
                  LIMIT 1
               ) en ON TRUE`
            : 'LEFT JOIN (SELECT NULL::uuid AS institution_id) en ON FALSE';

          summary.feesCollectedCents = await safeNumber(
            client,
            `SELECT COALESCE(SUM(p.amount_cents), 0)::bigint AS value
               FROM parent_fee_payments p
               JOIN parent_fee_invoices i ON i.id = p.invoice_id
               ${classJoin}
               ${enrolmentJoin}
              WHERE p.status = 'succeeded'
                AND COALESCE(c.institution_id, en.institution_id)::text = ANY($1::text[])`,
            [institutionIds],
          );
        }
      }

      if (await relationExists(client, 'lms_skill_mastery')) {
        try {
          const result = await client.query(
            `SELECT AVG(mastery)::float AS avg_mastery
             FROM lms_skill_mastery
             WHERE institution_id IS NULL
                OR institution_id::text = ANY($1::text[])`,
            [institutionIds],
          );
          const row = result.rows[0] as { avg_mastery?: number | null } | undefined;
          if (row?.avg_mastery != null && Number.isFinite(Number(row.avg_mastery))) {
            summary.lmsCompletionPercent = Math.round(Number(row.avg_mastery) * 10000) / 100;
          }
        } catch (error) {
          throw new BoardSummaryUnavailableError(error);
        }
      } else if (await relationExists(client, 'lms_submissions')) {
        try {
          const result = await client.query(
            `SELECT
               COUNT(*) FILTER (WHERE status IN ('graded', 'returned'))::float AS done,
               COUNT(*)::float AS total
             FROM lms_submissions
             WHERE institution_id IS NULL
                OR institution_id::text = ANY($1::text[])`,
            [institutionIds],
          );
          const row = result.rows[0] as { done?: number; total?: number } | undefined;
          const total = Number(row?.total ?? 0);
          if (total > 0) {
            summary.lmsCompletionPercent =
              Math.round((Number(row?.done ?? 0) / total) * 10000) / 100;
          }
        } catch (error) {
          throw new BoardSummaryUnavailableError(error);
        }
      }

      return summary;
    });
  } catch (error) {
    if (error instanceof BoardSummaryUnavailableError) throw error;
    throw new BoardSummaryUnavailableError(error);
  }
}

export interface GetBoardSummaryOptions {
  /** Force in-memory path (unit tests), even when DATABASE_URL is set. */
  forceMemory?: boolean;
  /** Tenant timezone for the attendance window (defaults to the shared Postgres resolver). */
  timeZone?: TenantTimeZoneResolver;
  /** Clock override (tests). */
  now?: () => Date;
}

/**
 * Resolve a board rollup. Always returns a full shape (unknown board → zeros).
 */
export async function getBoardSummary(
  boardId: string,
  tenantId: string,
  options: GetBoardSummaryOptions = {},
): Promise<BoardSummary> {
  const id = boardId?.trim() || '';
  if (!id) {
    return emptyBoardSummary('');
  }

  if (isPgEnabled(options.forceMemory)) {
    const tenant = tenantId || 'default';
    let attendanceWindow: { today: string; windowStart: string };
    try {
      attendanceWindow = await tenantAttendanceWindow(
        options.timeZone ?? sharedTenantTimeZoneResolver(),
        tenant,
        options.now?.() ?? new Date(),
      );
    } catch (error) {
      throw new BoardSummaryUnavailableError(error);
    }
    return loadFromPostgres(tenant, id, attendanceWindow);
  }

  const seeded = memorySummaries.get(id);
  if (seeded) {
    return { ...seeded, schoolsBreakdown: [...seeded.schoolsBreakdown] };
  }
  return emptyBoardSummary(id);
}
