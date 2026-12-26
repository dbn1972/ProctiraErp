/**
 * Postgres-backed timetable store (raw `pg` — no Prisma).
 * Aligns with db/sql/003_sis_timetable_schedule_schema.sql:
 *   bell_schedules, bell_periods, section_meetings, substitutions, rooms, sections
 */
import { NotFoundError } from '@proctira/common';
import { getSharedPgPool } from '@proctira/database';
import type pg from 'pg';

import { withTimetableTenant } from './timetable-ambient-transaction.js';
import {
  TimetableClashError,
  TimetableSchemaMissingError,
  TimetableVersionConflictError,
} from './timetable-errors.js';
import type {
  AttendancePeriodSlot,
  BellScheduleEntity,
  PeriodEntity,
  RoomEntity,
  SectionEnrollmentEntity,
  SectionEntity,
  SectionMeetingEntity,
  SectionPublishStatus,
  SubstitutionEntity,
  TimetableRepository,
  ListBellSchedulesFilter,
  ListMeetingsFilter,
  ListRoomsFilter,
  ListSectionsFilter,
  ListSubstitutionsFilter,
  UpdateConcurrencyOpts,
  ListPageFilter,
  EnrollWithinCapacityInput,
  EnrollWithinCapacityResult,
} from './timetable-repository.js';

export type PgPoolLike = Pick<pg.Pool, 'query' | 'end'> & Partial<Pick<pg.Pool, 'connect'>>;

export function isPgTimetableEnabled(): boolean {
  return Boolean(process.env.DATABASE_URL?.trim());
}

export function getSharedTimetablePool(): pg.Pool | null {
  return getSharedPgPool();
}

/** Schema is applied via psql (003). Do not re-run psql meta from node-pg. */
export async function ensureTimetableSchema(_pool?: PgPoolLike): Promise<void> {
  // no-op — tables come from db/sql/003_sis_timetable_schedule_schema.sql
}

function isUndefinedTable(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: string }).code === '42P01'
  );
}

async function withSchemaCheck<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (isUndefinedTable(error)) {
      throw new TimetableSchemaMissingError();
    }
    // PRC-M396: db/sql/369's cross-bell-schedule guard (a writer that raced past the
    // service clash check) is the same 409 the service check returns.
    const pgErr = error as { code?: string; constraint?: string; message?: string } | null;
    if (pgErr?.code === '23P01' && pgErr.constraint === 'section_meetings_no_clash') {
      throw new TimetableClashError(String(pgErr.message ?? 'section meeting clash'), []);
    }
    throw error;
  }
}

/** `<child>_<column>` -> [parent label, caller-supplied id] for {@link withParentFkAs404}. */
type ParentRefs = Record<string, readonly [string, string | null | undefined]>;

function meetingParentRefs(row: Partial<SectionMeetingEntity>): ParentRefs {
  return {
    section_meetings_bell_period_id: ['Bell period', row.periodId],
    section_meetings_room_id: ['Room', row.roomId],
    section_meetings_section_id: ['Section', row.sectionId],
    section_meetings_subject_id: ['Subject', row.subjectId],
  };
}

/**
 * FKB-091..094/FKB-096: a parent FK violation (id-only `_fkey` or tenant-composite
 * `_tenant_fk`, e.g. a parent deleted after the service lookup) becomes the same 404 the
 * tenant-scoped lookup gives. Other FKs (staff, tenant) are rethrown unchanged and keep the
 * route's 23503 mapping.
 */
async function withParentFkAs404<T>(parents: ParentRefs, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    const pgErr = error as { code?: string; constraint?: string } | null;
    if (pgErr?.code === '23503') {
      const key = /^(.*)_(fkey|tenant_fk)$/.exec(String(pgErr.constraint ?? ''))?.[1];
      const parent = key ? parents[key] : undefined;
      if (parent?.[1]) {
        throw new NotFoundError(`${parent[0]} with id '${parent[1]}' not found`);
      }
    }
    throw error;
  }
}

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

/** Ensure OCC tokens always advance (same-ms Date.now collisions). */
function nextUpdatedAt(previous: string): string {
  const now = new Date().toISOString();
  if (now > previous) return now;
  return new Date(Date.parse(previous) + 1).toISOString();
}

function dateOnly(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

function timeText(value: unknown): string {
  if (value instanceof Date) {
    return value.toISOString().slice(11, 16);
  }
  const s = String(value);
  // TIME may come as "08:00:00"
  return s.length >= 5 ? s.slice(0, 5) : s;
}

function dayPatternToJson(pattern: string): number[] {
  const trimmed = pattern.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.map((n) => Number(n)).filter((n) => n >= 1 && n <= 7);
      }
    } catch {
      // fall through
    }
  }
  return trimmed
    .split(',')
    .map((p) => Number(p.trim()))
    .filter((n) => n >= 1 && n <= 7);
}

function dayPatternFromDb(value: unknown): string {
  if (Array.isArray(value)) return value.join(',');
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (Array.isArray(parsed)) return parsed.join(',');
    } catch {
      return value;
    }
  }
  return '1,2,3,4,5';
}

function mapBellSchedule(row: Record<string, unknown>): BellScheduleEntity {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    institutionId: String(row.institution_id),
    academicPeriodId: String(row.academic_period_id),
    code: String(row.code),
    name: String(row.name),
    dayPattern: dayPatternFromDb(row.day_pattern),
    status: String(row.status),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function mapPeriod(row: Record<string, unknown>): PeriodEntity {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    bellScheduleId: String(row.bell_schedule_id),
    name: String(row.name),
    periodOrder: Number(row.period_order),
    startTime: timeText(row.start_time),
    endTime: timeText(row.end_time),
    isBreak: row.is_break === true,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function mapMeeting(row: Record<string, unknown>): SectionMeetingEntity {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    institutionId: String(row.institution_id ?? ''),
    academicPeriodId: String(row.academic_period_id ?? ''),
    sectionId: String(row.section_id),
    // PRC-M400: round-trip the persisted subject instead of hardcoding null.
    subjectId: row.subject_id == null ? null : String(row.subject_id),
    staffId: row.teacher_staff_id == null ? '' : String(row.teacher_staff_id),
    periodId: String(row.bell_period_id),
    roomId: row.room_id == null ? null : String(row.room_id),
    dayOfWeek: Number(row.day_of_week),
    status: String(row.status),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function mapSubstitution(row: Record<string, unknown>): SubstitutionEntity {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    institutionId: String(row.institution_id ?? ''),
    sectionMeetingId: String(row.section_meeting_id),
    originalStaffId: String(row.original_staff_id),
    substituteStaffId: String(row.substitute_staff_id),
    substitutionDate: dateOnly(row.substitution_date),
    reason: row.reason == null ? null : String(row.reason),
    status: String(row.status),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function mapRoom(row: Record<string, unknown>): RoomEntity {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    institutionId: String(row.institution_id),
    code: String(row.code),
    name: String(row.name),
    capacity: Number(row.capacity),
    roomType: String(row.room_type),
    status: String(row.status),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function mapSection(row: Record<string, unknown>): SectionEntity {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    institutionId: String(row.institution_id),
    academicPeriodId: String(row.academic_period_id),
    gradeId: row.grade_id == null ? null : String(row.grade_id),
    code: String(row.code),
    name: String(row.name),
    primaryTeacherId: row.primary_teacher_id == null ? null : String(row.primary_teacher_id),
    defaultRoomId: row.default_room_id == null ? null : String(row.default_room_id),
    capacity: Number(row.capacity),
    status: String(row.status).toUpperCase() as SectionPublishStatus,
    publishedAt: row.published_at == null ? null : iso(row.published_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function mapEnrollment(row: Record<string, unknown>): SectionEnrollmentEntity {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    sectionId: String(row.section_id),
    studentId: String(row.student_id),
    status: String(row.status),
    enrolledAt: dateOnly(row.enrolled_at),
    withdrawnAt: row.withdrawn_at == null ? null : dateOnly(row.withdrawn_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

const MEETING_SELECT = `
  SELECT sm.*,
         s.institution_id,
         s.academic_period_id
  FROM section_meetings sm
  JOIN sections s ON s.id = sm.section_id
`;

/** PRC-M407: append a bounded LIMIT/OFFSET when the caller asked for a page. */
function pageSql(filter: ListPageFilter | undefined, params: unknown[]): string {
  if (filter?.limit === undefined) return '';
  params.push(Math.max(1, Math.trunc(filter.limit)), Math.max(0, Math.trunc(filter.offset ?? 0)));
  return ` LIMIT $${params.length - 1} OFFSET $${params.length}`;
}

const SECTION_INSERT_SQL = `INSERT INTO sections (
          id, tenant_id, institution_id, academic_period_id, grade_id, code, name,
          primary_teacher_id, default_room_id, capacity, status, published_at,
          created_at, updated_at
        ) VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::section_publish_status,
          $12::timestamptz,$13::timestamptz,$14::timestamptz
        ) RETURNING *`;

function sectionInsertParams(row: SectionEntity): unknown[] {
  return [
    row.id,
    row.tenantId,
    row.institutionId,
    row.academicPeriodId,
    row.gradeId,
    row.code,
    row.name,
    row.primaryTeacherId,
    row.defaultRoomId,
    row.capacity,
    row.status,
    row.publishedAt,
    row.createdAt,
    row.updatedAt,
  ];
}

const MEETING_INSERT_SQL = `INSERT INTO section_meetings (
          id, tenant_id, section_id, bell_period_id, day_of_week,
          room_id, teacher_staff_id, subject_id, status, created_at, updated_at
        ) VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz,$11::timestamptz
        ) RETURNING *`;

function meetingInsertParams(row: SectionMeetingEntity): unknown[] {
  return [
    row.id,
    row.tenantId,
    row.sectionId,
    row.periodId,
    row.dayOfWeek,
    row.roomId,
    row.staffId || null,
    // PRC-M400: persist the subject instead of silently dropping it.
    row.subjectId,
    row.status,
    row.createdAt,
    row.updatedAt,
  ];
}

export class PgTimetableRepository implements TimetableRepository {
  constructor(private readonly pool: PgPoolLike) {}

  /** PRC-M397: insert a whole cloned period in ONE tenant transaction. */
  async insertClonedTimetable(
    tenantId: string,
    sections: SectionEntity[],
    meetings: SectionMeetingEntity[],
  ): Promise<void> {
    await withSchemaCheck(() =>
      withTimetableTenant(this.pool, tenantId, async (client) => {
        for (const row of sections) {
          if (row.tenantId !== tenantId) throw new Error('clone tenant mismatch');
          await client.query(SECTION_INSERT_SQL, sectionInsertParams(row));
        }
        for (const row of meetings) {
          if (row.tenantId !== tenantId) throw new Error('clone tenant mismatch');
          await client.query(MEETING_INSERT_SQL, meetingInsertParams(row));
        }
      }),
    );
  }

  /** G-710: every query runs with the tenant GUC bound so RLS applies. */
  private query(tenantId: string, text: string, values?: unknown[]): Promise<pg.QueryResult> {
    return withTimetableTenant(
      this.pool,
      tenantId,
      (client) => client.query(text, values) as unknown as Promise<pg.QueryResult>,
    );
  }

  async listBellSchedules(tenantId: string, filter?: ListBellSchedulesFilter) {
    return withSchemaCheck(async () => {
      const clauses = ['tenant_id = $1', 'deleted_at IS NULL'];
      const params: unknown[] = [tenantId];
      if (filter?.institutionId) {
        params.push(filter.institutionId);
        clauses.push(`institution_id = $${params.length}`);
      }
      if (filter?.academicPeriodId) {
        params.push(filter.academicPeriodId);
        clauses.push(`academic_period_id = $${params.length}`);
      }
      const result = await this.query(
        tenantId,
        `SELECT * FROM bell_schedules WHERE ${clauses.join(' AND ')} ORDER BY name ASC, id ASC${pageSql(filter, params)}`,
        params,
      );
      return result.rows.map((row) => mapBellSchedule(row as Record<string, unknown>));
    });
  }

  async getBellSchedule(tenantId: string, id: string) {
    return withSchemaCheck(async () => {
      const result = await this.query(
        tenantId,
        `SELECT * FROM bell_schedules WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL`,
        [tenantId, id],
      );
      const row = result.rows[0] as Record<string, unknown> | undefined;
      return row ? mapBellSchedule(row) : null;
    });
  }

  async createBellSchedule(row: BellScheduleEntity) {
    return withSchemaCheck(async () => {
      const result = await this.query(
        row.tenantId,
        `INSERT INTO bell_schedules (
          id, tenant_id, institution_id, academic_period_id, code, name,
          day_pattern, status, created_at, updated_at
        ) VALUES (
          $1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9::timestamptz,$10::timestamptz
        ) RETURNING *`,
        [
          row.id,
          row.tenantId,
          row.institutionId,
          row.academicPeriodId,
          row.code,
          row.name,
          JSON.stringify(dayPatternToJson(row.dayPattern)),
          row.status,
          row.createdAt,
          row.updatedAt,
        ],
      );
      return mapBellSchedule(result.rows[0] as Record<string, unknown>);
    });
  }

  async updateBellSchedule(
    tenantId: string,
    id: string,
    patch: Partial<BellScheduleEntity>,
    opts?: UpdateConcurrencyOpts,
  ) {
    return withSchemaCheck(async () => {
      const cur = await this.getBellSchedule(tenantId, id);
      if (!cur) return null;
      if (opts?.expectedUpdatedAt && cur.updatedAt !== opts.expectedUpdatedAt) {
        throw new TimetableVersionConflictError('bell_schedule', id, cur.updatedAt);
      }
      const next = {
        ...cur,
        ...patch,
        id: cur.id,
        tenantId: cur.tenantId,
        updatedAt: nextUpdatedAt(cur.updatedAt),
      };
      const result = await this.query(
        tenantId,
        `UPDATE bell_schedules SET
          code = $3,
          name = $4,
          day_pattern = $5::jsonb,
          status = $6,
          updated_at = $7::timestamptz
         WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL
           AND ($8::timestamptz IS NULL OR updated_at = $8::timestamptz)
         RETURNING *`,
        [
          tenantId,
          id,
          next.code,
          next.name,
          JSON.stringify(dayPatternToJson(next.dayPattern)),
          next.status,
          next.updatedAt,
          opts?.expectedUpdatedAt ?? null,
        ],
      );
      if ((result.rowCount ?? 0) === 0) {
        const again = await this.getBellSchedule(tenantId, id);
        if (!again) return null;
        throw new TimetableVersionConflictError('bell_schedule', id, again.updatedAt);
      }
      return mapBellSchedule(result.rows[0] as Record<string, unknown>);
    });
  }

  async deleteBellSchedule(tenantId: string, id: string) {
    return withSchemaCheck(async () => {
      const result = await this.query(
        tenantId,
        `UPDATE bell_schedules SET deleted_at = NOW(), updated_at = NOW()
         WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL`,
        [tenantId, id],
      );
      const deleted = (result.rowCount ?? 0) > 0;
      if (deleted) {
        // Soft delete is not cascaded by the FK; retire the periods explicitly so
        // listPeriods() on the retired schedule is empty.
        await this.query(
          tenantId,
          `UPDATE bell_periods SET deleted_at = NOW(), updated_at = NOW()
           WHERE tenant_id = $1 AND bell_schedule_id = $2 AND deleted_at IS NULL`,
          [tenantId, id],
        );
      }
      return deleted;
    });
  }

  async listPeriods(tenantId: string, bellScheduleId: string) {
    return withSchemaCheck(async () => {
      const result = await this.query(
        tenantId,
        `SELECT * FROM bell_periods
         WHERE tenant_id = $1 AND bell_schedule_id = $2 AND deleted_at IS NULL
         ORDER BY period_order ASC`,
        [tenantId, bellScheduleId],
      );
      return result.rows.map((row) => mapPeriod(row as Record<string, unknown>));
    });
  }

  async getPeriod(tenantId: string, id: string) {
    return withSchemaCheck(async () => {
      const result = await this.query(
        tenantId,
        `SELECT * FROM bell_periods WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL`,
        [tenantId, id],
      );
      const row = result.rows[0] as Record<string, unknown> | undefined;
      return row ? mapPeriod(row) : null;
    });
  }

  async createPeriod(row: PeriodEntity) {
    return withSchemaCheck(async () => {
      const code = `P${row.periodOrder}`;
      const result = await this.query(
        row.tenantId,
        `INSERT INTO bell_periods (
          id, tenant_id, bell_schedule_id, code, name, period_order,
          start_time, end_time, created_at, updated_at
        ) VALUES (
          $1,$2,$3,$4,$5,$6,$7::time,$8::time,$9::timestamptz,$10::timestamptz
        ) RETURNING *`,
        [
          row.id,
          row.tenantId,
          row.bellScheduleId,
          code,
          row.name,
          row.periodOrder,
          row.startTime,
          row.endTime,
          row.createdAt,
          row.updatedAt,
        ],
      );
      return mapPeriod(result.rows[0] as Record<string, unknown>);
    });
  }

  async updatePeriod(
    tenantId: string,
    id: string,
    patch: Partial<PeriodEntity>,
    opts?: UpdateConcurrencyOpts,
  ) {
    return withSchemaCheck(async () => {
      const cur = await this.getPeriod(tenantId, id);
      if (!cur) return null;
      if (opts?.expectedUpdatedAt && cur.updatedAt !== opts.expectedUpdatedAt) {
        throw new TimetableVersionConflictError('period', id, cur.updatedAt);
      }
      const next = {
        ...cur,
        ...patch,
        id: cur.id,
        tenantId: cur.tenantId,
        updatedAt: nextUpdatedAt(cur.updatedAt),
      };
      const result = await this.query(
        tenantId,
        `UPDATE bell_periods SET
          name = $3,
          period_order = $4,
          start_time = $5::time,
          end_time = $6::time,
          updated_at = $7::timestamptz
         WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL
           AND ($8::timestamptz IS NULL OR updated_at = $8::timestamptz)
         RETURNING *`,
        [
          tenantId,
          id,
          next.name,
          next.periodOrder,
          next.startTime,
          next.endTime,
          next.updatedAt,
          opts?.expectedUpdatedAt ?? null,
        ],
      );
      if ((result.rowCount ?? 0) === 0) {
        const again = await this.getPeriod(tenantId, id);
        if (!again) return null;
        throw new TimetableVersionConflictError('period', id, again.updatedAt);
      }
      return mapPeriod(result.rows[0] as Record<string, unknown>);
    });
  }

  async deletePeriod(tenantId: string, id: string) {
    return withSchemaCheck(async () => {
      const result = await this.query(
        tenantId,
        `UPDATE bell_periods SET deleted_at = NOW(), updated_at = NOW()
         WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL`,
        [tenantId, id],
      );
      return (result.rowCount ?? 0) > 0;
    });
  }

  async listMeetings(tenantId: string, filter?: ListMeetingsFilter) {
    return withSchemaCheck(async () => {
      const clauses = ['sm.tenant_id = $1', 'sm.deleted_at IS NULL'];
      const params: unknown[] = [tenantId];
      if (filter?.institutionId) {
        params.push(filter.institutionId);
        clauses.push(`s.institution_id = $${params.length}`);
      }
      if (filter?.academicPeriodId) {
        params.push(filter.academicPeriodId);
        clauses.push(`s.academic_period_id = $${params.length}`);
      }
      if (filter?.staffId) {
        params.push(filter.staffId);
        clauses.push(`sm.teacher_staff_id = $${params.length}`);
      }
      if (filter?.sectionId) {
        params.push(filter.sectionId);
        clauses.push(`sm.section_id = $${params.length}`);
      }
      if (filter?.dayOfWeek !== undefined) {
        params.push(filter.dayOfWeek);
        clauses.push(`sm.day_of_week = $${params.length}`);
      }
      const result = await this.query(
        tenantId,
        `${MEETING_SELECT}
         WHERE ${clauses.join(' AND ')}
         ORDER BY sm.day_of_week ASC, sm.bell_period_id ASC, sm.id ASC${pageSql(filter, params)}`,
        params,
      );
      return result.rows.map((row) => mapMeeting(row as Record<string, unknown>));
    });
  }

  async getMeeting(tenantId: string, id: string) {
    return withSchemaCheck(async () => {
      const result = await this.query(
        tenantId,
        `${MEETING_SELECT}
         WHERE sm.tenant_id = $1 AND sm.id = $2 AND sm.deleted_at IS NULL`,
        [tenantId, id],
      );
      const row = result.rows[0] as Record<string, unknown> | undefined;
      return row ? mapMeeting(row) : null;
    });
  }

  async createMeeting(row: SectionMeetingEntity) {
    return withSchemaCheck(async () => {
      const result = await withParentFkAs404(meetingParentRefs(row), () =>
        this.query(row.tenantId, MEETING_INSERT_SQL, meetingInsertParams(row)),
      );
      const inserted = result.rows[0] as Record<string, unknown>;
      // Re-read with join for institution/period denorm fields.
      const full = await this.getMeeting(row.tenantId, String(inserted.id));
      return (
        full ??
        mapMeeting({
          ...inserted,
          institution_id: row.institutionId,
          academic_period_id: row.academicPeriodId,
        })
      );
    });
  }

  /**
   * PRC-M396(b)/PRC-M550(b): one `withPgTenant` client holds a transaction-scoped advisory
   * lock keyed on (tenantId, institutionId, dayOfWeek, periodId), re-reads same-slot candidate
   * meetings on that same client/transaction, runs `clashCheck` against that fresh read, and
   * only then inserts — closing the window a separate pre-check + later insert leaves open for
   * two concurrent callers targeting the identical slot.
   */
  async createMeetingAtomic(
    tenantId: string,
    candidate: SectionMeetingEntity,
    clashCheck: (existing: SectionMeetingEntity[]) => void | Promise<void>,
  ): Promise<SectionMeetingEntity> {
    return withSchemaCheck(() =>
      withTimetableTenant(this.pool, tenantId, async (client) => {
        const lockKey = [
          tenantId,
          candidate.institutionId,
          candidate.dayOfWeek,
          candidate.periodId,
        ].join('|');
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [lockKey]);
        // PRC-M407: same narrow, candidate-relevant fetch the old pre-check used
        // (institution + academic period + weekday), now read inside this transaction.
        const existingResult = await client.query(
          `${MEETING_SELECT}
           WHERE sm.tenant_id = $1 AND sm.deleted_at IS NULL
             AND s.institution_id = $2 AND s.academic_period_id = $3 AND sm.day_of_week = $4`,
          [tenantId, candidate.institutionId, candidate.academicPeriodId, candidate.dayOfWeek],
        );
        const existing = (existingResult.rows as Record<string, unknown>[]).map(mapMeeting);
        await clashCheck(existing);
        const inserted = await withParentFkAs404(meetingParentRefs(candidate), () =>
          client.query(MEETING_INSERT_SQL, meetingInsertParams(candidate)),
        );
        const insertedRow = inserted.rows[0] as Record<string, unknown>;
        const fullResult = await client.query(
          `${MEETING_SELECT} WHERE sm.tenant_id = $1 AND sm.id = $2 AND sm.deleted_at IS NULL`,
          [tenantId, String(insertedRow.id)],
        );
        const fullRow = fullResult.rows[0] as Record<string, unknown> | undefined;
        return fullRow
          ? mapMeeting(fullRow)
          : mapMeeting({
              ...insertedRow,
              institution_id: candidate.institutionId,
              academic_period_id: candidate.academicPeriodId,
            });
      }),
    );
  }

  /**
   * PRC-M550(b): one transaction for the whole batch. Every distinct slot lock is taken up
   * front in sorted order (deadlock-free against other batches; single-slot writers hold one
   * lock), then each candidate is clash-checked against same-slot rows read on this client —
   * which include the batch's earlier inserts — and inserted. Any throw rolls everything back.
   */
  async createMeetingsAtomic(
    tenantId: string,
    candidates: SectionMeetingEntity[],
    clashCheck: (
      existing: SectionMeetingEntity[],
      candidate: SectionMeetingEntity,
    ) => void | Promise<void>,
  ): Promise<SectionMeetingEntity[]> {
    if (candidates.length === 0) return [];
    return withSchemaCheck(() =>
      withTimetableTenant(this.pool, tenantId, async (client) => {
        const lockKeys = [
          ...new Set(
            candidates.map((c) => [tenantId, c.institutionId, c.dayOfWeek, c.periodId].join('|')),
          ),
        ].sort();
        for (const lockKey of lockKeys) {
          await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [lockKey]);
        }
        const out: SectionMeetingEntity[] = [];
        for (const candidate of candidates) {
          const existingResult = await client.query(
            `${MEETING_SELECT}
             WHERE sm.tenant_id = $1 AND sm.deleted_at IS NULL
               AND s.institution_id = $2 AND s.academic_period_id = $3 AND sm.day_of_week = $4`,
            [tenantId, candidate.institutionId, candidate.academicPeriodId, candidate.dayOfWeek],
          );
          await clashCheck(
            (existingResult.rows as Record<string, unknown>[]).map(mapMeeting),
            candidate,
          );
          const inserted = await withParentFkAs404(meetingParentRefs(candidate), () =>
            client.query(MEETING_INSERT_SQL, meetingInsertParams(candidate)),
          );
          const insertedRow = inserted.rows[0] as Record<string, unknown>;
          const fullResult = await client.query(
            `${MEETING_SELECT} WHERE sm.tenant_id = $1 AND sm.id = $2 AND sm.deleted_at IS NULL`,
            [tenantId, String(insertedRow.id)],
          );
          const fullRow = fullResult.rows[0] as Record<string, unknown> | undefined;
          out.push(
            fullRow
              ? mapMeeting(fullRow)
              : mapMeeting({
                  ...insertedRow,
                  institution_id: candidate.institutionId,
                  academic_period_id: candidate.academicPeriodId,
                }),
          );
        }
        return out;
      }),
    );
  }

  async updateMeeting(
    tenantId: string,
    id: string,
    patch: Partial<SectionMeetingEntity>,
    opts?: UpdateConcurrencyOpts,
  ) {
    return withSchemaCheck(async () => {
      const cur = await this.getMeeting(tenantId, id);
      if (!cur) return null;
      if (opts?.expectedUpdatedAt && cur.updatedAt !== opts.expectedUpdatedAt) {
        throw new TimetableVersionConflictError('section_meeting', id, cur.updatedAt);
      }
      const next = {
        ...cur,
        ...patch,
        id: cur.id,
        tenantId: cur.tenantId,
        updatedAt: nextUpdatedAt(cur.updatedAt),
      };
      const params: unknown[] = [
        tenantId,
        id,
        next.sectionId,
        next.periodId,
        next.dayOfWeek,
        next.roomId,
        next.staffId || null,
        next.status,
        next.updatedAt,
        // PRC-M400: subject_id is updatable (updateMeeting patch allows it; schema
        // forbids it via UpdateMeetingSchema's omit, but the repository method itself
        // must still round-trip whatever the service passes through).
        next.subjectId,
      ];
      let sql = `UPDATE section_meetings SET
          section_id = $3,
          bell_period_id = $4,
          day_of_week = $5,
          room_id = $6,
          teacher_staff_id = $7,
          status = $8,
          updated_at = $9::timestamptz,
          subject_id = $10
         WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL`;
      if (opts?.expectedUpdatedAt) {
        params.push(opts.expectedUpdatedAt);
        sql += ` AND updated_at = $11::timestamptz`;
      }
      const result = await withParentFkAs404(meetingParentRefs(patch), () =>
        this.query(tenantId, sql, params),
      );
      if ((result.rowCount ?? 0) === 0) {
        const again = await this.getMeeting(tenantId, id);
        if (!again) return null;
        throw new TimetableVersionConflictError('section_meeting', id, again.updatedAt);
      }
      return this.getMeeting(tenantId, id);
    });
  }

  async deleteMeeting(tenantId: string, id: string) {
    return withSchemaCheck(async () => {
      const result = await this.query(
        tenantId,
        `UPDATE section_meetings SET deleted_at = NOW(), updated_at = NOW()
         WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL`,
        [tenantId, id],
      );
      return (result.rowCount ?? 0) > 0;
    });
  }

  async listSubstitutions(tenantId: string, filter?: ListSubstitutionsFilter) {
    return withSchemaCheck(async () => {
      // PRC-M407: hide substitutions of soft-deleted meetings/sections.
      const clauses = ['sub.tenant_id = $1', 'sm.deleted_at IS NULL', 's.deleted_at IS NULL'];
      const params: unknown[] = [tenantId];
      if (filter?.institutionId) {
        params.push(filter.institutionId);
        clauses.push(`s.institution_id = $${params.length}`);
      }
      if (filter?.fromDate) {
        params.push(filter.fromDate);
        clauses.push(`sub.substitution_date >= $${params.length}::date`);
      }
      if (filter?.toDate) {
        params.push(filter.toDate);
        clauses.push(`sub.substitution_date <= $${params.length}::date`);
      }
      if (filter?.status) {
        params.push(filter.status.toUpperCase());
        clauses.push(`sub.status = $${params.length}::substitution_status`);
      }
      const result = await this.query(
        tenantId,
        `SELECT sub.*, s.institution_id
         FROM substitutions sub
         JOIN section_meetings sm ON sm.id = sub.section_meeting_id
         JOIN sections s ON s.id = sm.section_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY sub.substitution_date DESC, sub.created_at DESC, sub.id ASC${pageSql(filter, params)}`,
        params,
      );
      return result.rows.map((row) => mapSubstitution(row as Record<string, unknown>));
    });
  }

  async getSubstitution(tenantId: string, id: string) {
    return withSchemaCheck(async () => {
      const result = await this.query(
        tenantId,
        `SELECT sub.*, s.institution_id
         FROM substitutions sub
         JOIN section_meetings sm ON sm.id = sub.section_meeting_id
         JOIN sections s ON s.id = sm.section_id
         WHERE sub.tenant_id = $1 AND sub.id = $2`,
        [tenantId, id],
      );
      const row = result.rows[0] as Record<string, unknown> | undefined;
      return row ? mapSubstitution(row) : null;
    });
  }

  async createSubstitution(row: SubstitutionEntity) {
    return withSchemaCheck(async () => {
      const status =
        row.status.toUpperCase() === 'SCHEDULED' || row.status === 'scheduled'
          ? 'SCHEDULED'
          : row.status.toUpperCase();
      const result = await this.query(
        row.tenantId,
        `INSERT INTO substitutions (
          id, tenant_id, section_meeting_id, original_staff_id,
          substitute_staff_id, substitution_date, reason, status, created_at, updated_at
        ) VALUES (
          $1,$2,$3,$4,$5,$6::date,$7,$8::substitution_status,$9::timestamptz,$10::timestamptz
        ) RETURNING *`,
        [
          row.id,
          row.tenantId,
          row.sectionMeetingId,
          row.originalStaffId,
          row.substituteStaffId,
          row.substitutionDate,
          row.reason,
          status,
          row.createdAt,
          row.updatedAt,
        ],
      );
      const inserted = result.rows[0] as Record<string, unknown>;
      return mapSubstitution({ ...inserted, institution_id: row.institutionId });
    });
  }

  async listRooms(tenantId: string, filter?: ListRoomsFilter) {
    return withSchemaCheck(async () => {
      const clauses = ['tenant_id = $1', 'deleted_at IS NULL'];
      const params: unknown[] = [tenantId];
      if (filter?.institutionId) {
        params.push(filter.institutionId);
        clauses.push(`institution_id = $${params.length}`);
      }
      if (filter?.status) {
        params.push(filter.status);
        clauses.push(`status = $${params.length}`);
      }
      const result = await this.query(
        tenantId,
        `SELECT * FROM rooms WHERE ${clauses.join(' AND ')} ORDER BY code ASC, id ASC${pageSql(filter, params)}`,
        params,
      );
      return result.rows.map((row) => mapRoom(row as Record<string, unknown>));
    });
  }

  async getRoom(tenantId: string, id: string) {
    return withSchemaCheck(async () => {
      const result = await this.query(
        tenantId,
        `SELECT * FROM rooms WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL`,
        [tenantId, id],
      );
      const row = result.rows[0] as Record<string, unknown> | undefined;
      return row ? mapRoom(row) : null;
    });
  }

  async subjectExists(tenantId: string, id: string) {
    return withSchemaCheck(async () => {
      const result = await this.query(
        tenantId,
        `SELECT 1 FROM subjects WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL`,
        [tenantId, id],
      );
      return result.rows.length > 0;
    });
  }

  async createRoom(row: RoomEntity) {
    return withSchemaCheck(async () => {
      const result = await this.query(
        row.tenantId,
        `INSERT INTO rooms (
          id, tenant_id, institution_id, code, name, capacity, room_type, status,
          created_at, updated_at
        ) VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz,$10::timestamptz
        ) RETURNING *`,
        [
          row.id,
          row.tenantId,
          row.institutionId,
          row.code,
          row.name,
          row.capacity,
          row.roomType,
          row.status,
          row.createdAt,
          row.updatedAt,
        ],
      );
      return mapRoom(result.rows[0] as Record<string, unknown>);
    });
  }

  async listSections(tenantId: string, filter?: ListSectionsFilter) {
    return withSchemaCheck(async () => {
      const clauses = ['tenant_id = $1', 'deleted_at IS NULL'];
      const params: unknown[] = [tenantId];
      if (filter?.institutionId) {
        params.push(filter.institutionId);
        clauses.push(`institution_id = $${params.length}`);
      }
      if (filter?.academicPeriodId) {
        params.push(filter.academicPeriodId);
        clauses.push(`academic_period_id = $${params.length}`);
      }
      if (filter?.status) {
        params.push(filter.status);
        clauses.push(`status = $${params.length}::section_publish_status`);
      }
      const result = await this.query(
        tenantId,
        `SELECT * FROM sections WHERE ${clauses.join(' AND ')} ORDER BY code ASC, id ASC${pageSql(filter, params)}`,
        params,
      );
      return result.rows.map((row) => mapSection(row as Record<string, unknown>));
    });
  }

  async getSection(tenantId: string, id: string) {
    return withSchemaCheck(async () => {
      const result = await this.query(
        tenantId,
        `SELECT * FROM sections WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL`,
        [tenantId, id],
      );
      const row = result.rows[0] as Record<string, unknown> | undefined;
      return row ? mapSection(row) : null;
    });
  }

  async createSection(row: SectionEntity) {
    return withSchemaCheck(async () => {
      const result = await withParentFkAs404(
        { sections_default_room_id: ['Room', row.defaultRoomId] },
        () => this.query(row.tenantId, SECTION_INSERT_SQL, sectionInsertParams(row)),
      );
      return mapSection(result.rows[0] as Record<string, unknown>);
    });
  }

  async updateSection(
    tenantId: string,
    id: string,
    patch: Partial<SectionEntity>,
    opts?: UpdateConcurrencyOpts,
  ) {
    return withSchemaCheck(async () => {
      const cur = await this.getSection(tenantId, id);
      if (!cur) return null;
      if (opts?.expectedUpdatedAt && cur.updatedAt !== opts.expectedUpdatedAt) {
        throw new TimetableVersionConflictError('section', id, cur.updatedAt);
      }
      const next = {
        ...cur,
        ...patch,
        id: cur.id,
        tenantId: cur.tenantId,
        updatedAt: nextUpdatedAt(cur.updatedAt),
      };
      const params: unknown[] = [
        tenantId,
        id,
        next.gradeId,
        next.code,
        next.name,
        next.primaryTeacherId,
        next.defaultRoomId,
        next.capacity,
        next.status,
        next.publishedAt,
        next.updatedAt,
      ];
      let sql = `UPDATE sections SET
          grade_id = $3,
          code = $4,
          name = $5,
          primary_teacher_id = $6,
          default_room_id = $7,
          capacity = $8,
          status = $9::section_publish_status,
          published_at = $10::timestamptz,
          updated_at = $11::timestamptz
         WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL`;
      if (opts?.expectedUpdatedAt) {
        params.push(opts.expectedUpdatedAt);
        sql += ` AND updated_at = $12::timestamptz`;
      }
      sql += ` RETURNING *`;
      const result = await withParentFkAs404(
        { sections_default_room_id: ['Room', patch.defaultRoomId] },
        () => this.query(tenantId, sql, params),
      );
      if ((result.rowCount ?? 0) === 0) {
        const again = await this.getSection(tenantId, id);
        if (!again) return null;
        throw new TimetableVersionConflictError('section', id, again.updatedAt);
      }
      return mapSection(result.rows[0] as Record<string, unknown>);
    });
  }

  async deleteSection(tenantId: string, id: string) {
    return withSchemaCheck(async () => {
      const result = await this.query(
        tenantId,
        `UPDATE sections SET deleted_at = NOW(), updated_at = NOW()
         WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL`,
        [tenantId, id],
      );
      return (result.rowCount ?? 0) > 0;
    });
  }

  async listEnrollments(tenantId: string, sectionId: string) {
    return withSchemaCheck(async () => {
      const result = await this.query(
        tenantId,
        `SELECT * FROM section_enrollments
         WHERE tenant_id = $1 AND section_id = $2
         ORDER BY enrolled_at ASC, created_at ASC`,
        [tenantId, sectionId],
      );
      return result.rows.map((row) => mapEnrollment(row as Record<string, unknown>));
    });
  }

  async getEnrollment(tenantId: string, sectionId: string, studentId: string) {
    return withSchemaCheck(async () => {
      const result = await this.query(
        tenantId,
        `SELECT * FROM section_enrollments
         WHERE tenant_id = $1 AND section_id = $2 AND student_id = $3`,
        [tenantId, sectionId, studentId],
      );
      const row = result.rows[0] as Record<string, unknown> | undefined;
      return row ? mapEnrollment(row) : null;
    });
  }

  async createEnrollment(row: SectionEnrollmentEntity) {
    return withSchemaCheck(async () => {
      const result = await this.query(
        row.tenantId,
        `INSERT INTO section_enrollments (
          id, tenant_id, section_id, student_id, status, enrolled_at, withdrawn_at,
          created_at, updated_at
        ) VALUES (
          $1,$2,$3,$4,$5,$6::date,$7::date,$8::timestamptz,$9::timestamptz
        ) RETURNING *`,
        [
          row.id,
          row.tenantId,
          row.sectionId,
          row.studentId,
          row.status,
          row.enrolledAt,
          row.withdrawnAt,
          row.createdAt,
          row.updatedAt,
        ],
      );
      return mapEnrollment(result.rows[0] as Record<string, unknown>);
    });
  }

  async enrollWithinCapacity(
    input: EnrollWithinCapacityInput,
  ): Promise<EnrollWithinCapacityResult> {
    return withSchemaCheck(async () =>
      withTimetableTenant(this.pool, input.tenantId, async (client) => {
        const q = (text: string, values: unknown[]) =>
          client.query(text, values) as unknown as Promise<pg.QueryResult>;
        // Row lock serialises concurrent enrolls into the same section.
        const sec = await q(
          `SELECT id, code, capacity, status::text AS status FROM sections
            WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL
            FOR UPDATE`,
          [input.tenantId, input.sectionId],
        );
        const section = sec.rows[0] as
          { code: string; capacity: number; status: string } | undefined;
        if (!section) return { outcome: 'section_missing' as const };
        if (String(section.status).toUpperCase() === 'ARCHIVED') {
          return { outcome: 'section_archived' as const };
        }
        // The FK on student_id is not tenant-scoped; verify tenant ownership explicitly.
        const student = await q(
          `SELECT 1 FROM students WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL`,
          [input.tenantId, input.studentId],
        );
        if (student.rows.length === 0) return { outcome: 'student_missing' as const };
        const ex = await q(
          `SELECT * FROM section_enrollments
            WHERE tenant_id = $1 AND section_id = $2 AND student_id = $3`,
          [input.tenantId, input.sectionId, input.studentId],
        );
        const existingRow = ex.rows[0] as Record<string, unknown> | undefined;
        const existing = existingRow ? mapEnrollment(existingRow) : null;
        if (existing?.status === 'ENROLLED') {
          return { outcome: 'already_enrolled' as const, enrollment: existing };
        }
        const cnt = await q(
          `SELECT COUNT(*)::int AS n FROM section_enrollments
            WHERE tenant_id = $1 AND section_id = $2 AND status = 'ENROLLED'`,
          [input.tenantId, input.sectionId],
        );
        const active = Number((cnt.rows[0] as { n: number }).n);
        const capacity = Number(section.capacity);
        if (active >= capacity) {
          return { outcome: 'full' as const, capacity, code: String(section.code) };
        }
        const written = existing
          ? await q(
              `UPDATE section_enrollments SET
                 status = 'ENROLLED', enrolled_at = $3::date, withdrawn_at = NULL,
                 updated_at = $4::timestamptz
               WHERE tenant_id = $1 AND id = $2
               RETURNING *`,
              [input.tenantId, existing.id, input.enrolledAt, input.now],
            )
          : await q(
              `INSERT INTO section_enrollments (
                 id, tenant_id, section_id, student_id, status, enrolled_at, withdrawn_at,
                 created_at, updated_at
               ) VALUES ($1,$2,$3,$4,'ENROLLED',$5::date,NULL,$6::timestamptz,$6::timestamptz)
               RETURNING *`,
              [
                input.newId,
                input.tenantId,
                input.sectionId,
                input.studentId,
                input.enrolledAt,
                input.now,
              ],
            );
        return {
          outcome: 'enrolled' as const,
          enrollment: mapEnrollment(written.rows[0] as Record<string, unknown>),
        };
      }),
    );
  }

  async updateEnrollment(tenantId: string, id: string, patch: Partial<SectionEnrollmentEntity>) {
    return withSchemaCheck(async () => {
      const result = await this.query(
        tenantId,
        `SELECT * FROM section_enrollments WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id],
      );
      const curRow = result.rows[0] as Record<string, unknown> | undefined;
      if (!curRow) return null;
      const cur = mapEnrollment(curRow);
      const next = {
        ...cur,
        ...patch,
        id: cur.id,
        tenantId: cur.tenantId,
        updatedAt: new Date().toISOString(),
      };
      const updated = await this.query(
        tenantId,
        `UPDATE section_enrollments SET
          status = $3,
          withdrawn_at = $4::date,
          updated_at = $5::timestamptz
         WHERE tenant_id = $1 AND id = $2
         RETURNING *`,
        [tenantId, id, next.status, next.withdrawnAt, next.updatedAt],
      );
      return mapEnrollment(updated.rows[0] as Record<string, unknown>);
    });
  }

  async listAttendancePeriods(
    tenantId: string,
    filter: { institutionId: string; dayOfWeek?: number },
  ): Promise<AttendancePeriodSlot[]> {
    return withSchemaCheck(async () => {
      const clauses = [
        'sm.tenant_id = $1',
        'sm.deleted_at IS NULL',
        `s.status = 'PUBLISHED'`,
        's.deleted_at IS NULL',
        's.institution_id = $2',
      ];
      const params: unknown[] = [tenantId, filter.institutionId];
      if (filter.dayOfWeek != null) {
        params.push(filter.dayOfWeek);
        clauses.push(`sm.day_of_week = $${params.length}`);
      }
      const result = await this.query(
        tenantId,
        `SELECT
           sm.id AS meeting_id,
           s.id AS section_id,
           s.code AS section_code,
           s.name AS section_name,
           sm.bell_period_id AS period_id,
           COALESCE(bp.name, sm.bell_period_id::text) AS period_name,
           bp.start_time,
           bp.end_time,
           sm.day_of_week,
           sm.room_id,
           sm.teacher_staff_id
         FROM section_meetings sm
         JOIN sections s ON s.id = sm.section_id
         LEFT JOIN bell_periods bp ON bp.id = sm.bell_period_id AND bp.deleted_at IS NULL
         WHERE ${clauses.join(' AND ')}
         ORDER BY sm.day_of_week ASC, bp.start_time ASC NULLS LAST`,
        params,
      );
      return result.rows.map((row) => {
        const r = row as Record<string, unknown>;
        return {
          meetingId: String(r.meeting_id),
          sectionId: String(r.section_id),
          sectionCode: String(r.section_code),
          sectionName: String(r.section_name),
          periodId: String(r.period_id),
          periodName: String(r.period_name),
          startTime: timeText(r.start_time ?? ''),
          endTime: timeText(r.end_time ?? ''),
          dayOfWeek: Number(r.day_of_week),
          roomId: r.room_id == null ? null : String(r.room_id),
          teacherStaffId: r.teacher_staff_id == null ? null : String(r.teacher_staff_id),
        };
      });
    });
  }
}

export function createPgTimetableRepository(): PgTimetableRepository | null {
  const pool = getSharedTimetablePool();
  if (!pool) return null;
  return new PgTimetableRepository(pool);
}
