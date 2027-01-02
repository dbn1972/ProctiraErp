/**
 * Prisma Attendance Repository
 *
 * Production implementation of {@link AttendanceRepository} backed by
 * PostgreSQL via Prisma. Tenant-scoped reads/writes run inside
 * {@link withTenantTransaction} so the `app.current_tenant_id` RLS variable is
 * bound on the same connection that executes the query; `tenantId` is also kept
 * in every `where` clause as defense-in-depth (mirrors PrismaInstitutionRepository).
 *
 * Notes on methods without a dedicated Prisma model:
 *  - `getInstitutionAttendanceConfig` / `getAbsenceThresholdConfig` (PRC-M169)
 *    read `attendance_institution_config` / `attendance_absence_threshold_config`
 *    / `attendance_leave_types` (db/sql/231) via a raw pg pool bound with
 *    `withPgTenant`, since these tables are not Prisma-mapped. They return
 *    `null` when no row exists for the institution; the service then applies
 *    the explicit topic 12 defaults (DEFAULT_ATTENDANCE_RECORDING_MODE, no
 *    alerting) and reports `configured: false` (PRC-M169; no 501).
 *  - `attendance_audit` carries no tenant id; its RLS policy derives tenancy from
 *    the parent attendance row, so callers pass `tenantId` to bind the context.
 */
import { createHash } from 'node:crypto';

import { ConflictError, NotFoundError, type AttendanceStatus } from '@proctira/common';
import { getSharedPgPool, withPgTenant, withTenantTransaction } from '@proctira/database';
import type {
  Prisma,
  PrismaClient,
  PgQueryable,
  TenantTransactionClient,
} from '@proctira/database';

import type {
  AbsenceThresholdConfig,
  AcademicPeriodInfo,
  AttendanceAuditEntry,
  AttendancePercentageQuery,
  AttendanceRepository,
  AttendanceStatusCount,
  AttendanceWriteOp,
  AttendanceWriteResult,
  InstitutionAttendanceConfig,
  RecordingMode,
  StaffAttendanceEntity,
  StudentAttendanceEntity,
  StudentRosterEntry,
} from './attendance-repository.js';

/** `YYYY-MM-DD` string → midnight-UTC Date for a Postgres `DATE` column. */
function toDateOnly(date: string): Date {
  return new Date(`${date}T00:00:00.000Z`);
}

/** Postgres `DATE` value → `YYYY-MM-DD` string. */
function fromDateOnly(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * PRC-H040: detect a unique-constraint violation from either the Prisma client
 * (code 'P2002') or a raw Postgres error (SQLSTATE '23505').
 */
/** PRT-T01-3: savepoint around each op of a bulk write (fixed identifier). */
const EACH_WRITE_SAVEPOINT = 'attendance_each_write';
/** PRT-T01-3: a bulk class write may run past Prisma's 5 s interactive default. */
const EACH_WRITE_TX_TIMEOUT_MS = 30_000;

/** D1-F2: savepoint around the student attendance insert (fixed identifier). */
const CREATE_ATTENDANCE_SAVEPOINT = 'attendance_create';

function isUniqueViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const code = (err as { code?: unknown }).code;
  return code === 'P2002' || code === '23505';
}

interface StudentAttendanceRow {
  id: string;
  tenantId: string;
  studentId: string;
  institutionId: string;
  classId: string;
  academicPeriodId: string;
  date: Date;
  subjectId: string | null;
  periodId: string | null;
  status: string;
  comment: string | null;
  recordedBy: string;
  createdAt: Date;
  updatedAt: Date;
}

interface StaffAttendanceRow {
  id: string;
  tenantId: string;
  staffId: string;
  institutionId: string;
  date: Date;
  status: string;
  leaveTypeId: string | null;
  comment: string | null;
  recordedBy: string;
  createdAt: Date;
  updatedAt: Date;
}

function toStudentEntity(row: StudentAttendanceRow): StudentAttendanceEntity {
  return {
    id: row.id,
    tenantId: row.tenantId,
    studentId: row.studentId,
    institutionId: row.institutionId,
    classId: row.classId,
    academicPeriodId: row.academicPeriodId,
    date: fromDateOnly(row.date),
    subjectId: row.subjectId,
    periodId: row.periodId,
    status: row.status as AttendanceStatus,
    comment: row.comment,
    recordedBy: row.recordedBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toStaffEntity(row: StaffAttendanceRow): StaffAttendanceEntity {
  return {
    id: row.id,
    tenantId: row.tenantId,
    staffId: row.staffId,
    institutionId: row.institutionId,
    date: fromDateOnly(row.date),
    status: row.status as StaffAttendanceEntity['status'],
    leaveTypeId: row.leaveTypeId,
    comment: row.comment,
    recordedBy: row.recordedBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Fixed namespace for actor subjects (RFC 4122 v5 derivation). */
const ACTOR_NAMESPACE = '4f4b2e2a-6a7c-4c9e-9d0b-2b7f1c9a5e11';

/**
 * `recorded_by` is a NOT NULL UUID column, but the actor is the JWT subject,
 * which is an opaque string for many IdPs (and `'system'` for unauthenticated
 * device ingest). Non-UUID subjects are mapped to a deterministic UUIDv5 so the
 * same subject always yields the same id and the write no longer fails.
 */
export function actorUuid(subject: string): string {
  if (UUID_RE.test(subject)) return subject;
  const ns = Buffer.from(ACTOR_NAMESPACE.replace(/-/g, ''), 'hex');
  const hash = createHash('sha1').update(ns).update(subject).digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export class PrismaAttendanceRepository implements AttendanceRepository {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * PRC-M169: lazily resolves the shared raw pg pool for the three
   * non-Prisma-mapped config tables (db/sql/231). Falls back to
   * `process.env.DATABASE_URL` the same way `getSharedPgPool()` does
   * elsewhere in this repo; throws if no pool can be resolved (the Prisma
   * client itself already required one to be constructed).
   */
  private pgPool(): PgQueryable {
    const pool = getSharedPgPool();
    if (!pool) {
      throw new Error('PrismaAttendanceRepository: no DATABASE_URL available for raw pg queries');
    }
    return pool;
  }

  // --- Student attendance ---

  async createStudentAttendance(
    data: Omit<StudentAttendanceEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<StudentAttendanceEntity> {
    return withTenantTransaction(this.prisma, data.tenantId, async (tx) => {
      // D1-F2: the insert runs under a savepoint. A unique violation aborts the transaction in
      // Postgres, so without ROLLBACK TO SAVEPOINT the lookup below failed with 25P02 (500).
      await tx.$executeRawUnsafe(`SAVEPOINT ${CREATE_ATTENDANCE_SAVEPOINT}`);
      try {
        const row = (await tx.studentAttendance.create({
          data: {
            id: data.id,
            tenantId: data.tenantId,
            studentId: data.studentId,
            institutionId: data.institutionId,
            classId: data.classId,
            academicPeriodId: data.academicPeriodId,
            date: toDateOnly(data.date),
            subjectId: data.subjectId,
            periodId: data.periodId,
            status: data.status,
            comment: data.comment,
            recordedBy: actorUuid(data.recordedBy),
          },
        })) as StudentAttendanceRow;
        await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${CREATE_ATTENDANCE_SAVEPOINT}`);
        return toStudentEntity(row);
      } catch (err) {
        // PRC-H040: a concurrent writer created the row first. The DB unique
        // index (db/sql/123, COALESCE over nullable subject/period) rejects the
        // duplicate; return the existing row instead of a second record.
        if (isUniqueViolation(err)) {
          await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${CREATE_ATTENDANCE_SAVEPOINT}`);
          const existing = (await tx.studentAttendance.findFirst({
            where: {
              tenantId: data.tenantId,
              studentId: data.studentId,
              classId: data.classId,
              date: toDateOnly(data.date),
              subjectId: data.subjectId ?? null,
              periodId: data.periodId ?? null,
            },
          })) as StudentAttendanceRow | null;
          if (existing) return toStudentEntity(existing);
        }
        throw err;
      }
    });
  }

  async updateStudentAttendance(
    id: string,
    tenantId: string,
    data: Partial<StudentAttendanceEntity>,
  ): Promise<StudentAttendanceEntity | null> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const existing = (await tx.studentAttendance.findFirst({
        where: { id, tenantId },
      })) as StudentAttendanceRow | null;
      if (!existing) return null;

      const updateData: Prisma.StudentAttendanceUpdateInput = {};
      if (data.status !== undefined) updateData.status = data.status;
      if (data.comment !== undefined) updateData.comment = data.comment;
      if (data.subjectId !== undefined) updateData.subjectId = data.subjectId;
      if (data.periodId !== undefined) updateData.periodId = data.periodId;
      if (data.recordedBy !== undefined) updateData.recordedBy = actorUuid(data.recordedBy);
      if (data.date !== undefined) updateData.date = toDateOnly(data.date);

      const row = (await tx.studentAttendance.update({
        where: { id },
        data: updateData,
      })) as StudentAttendanceRow;
      return toStudentEntity(row);
    });
  }

  async findStudentAttendance(
    tenantId: string,
    studentId: string,
    classId: string,
    date: string,
    subjectId?: string | null,
    periodId?: string | null,
  ): Promise<StudentAttendanceEntity | null> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const row = (await tx.studentAttendance.findFirst({
        where: {
          tenantId,
          studentId,
          classId,
          date: toDateOnly(date),
          subjectId: subjectId ?? null,
          periodId: periodId ?? null,
        },
      })) as StudentAttendanceRow | null;
      return row ? toStudentEntity(row) : null;
    });
  }

  async listStudentAttendance(
    tenantId: string,
    classId: string,
    date: string,
  ): Promise<StudentAttendanceEntity[]> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const rows = (await tx.studentAttendance.findMany({
        where: { tenantId, classId, date: toDateOnly(date) },
      })) as StudentAttendanceRow[];
      return rows.map(toStudentEntity);
    });
  }

  async findStudentAttendanceById(
    tenantId: string,
    id: string,
  ): Promise<StudentAttendanceEntity | null> {
    if (!UUID_RE.test(id)) return null;
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const row = (await tx.studentAttendance.findFirst({
        where: { id, tenantId },
      })) as StudentAttendanceRow | null;
      return row ? toStudentEntity(row) : null;
    });
  }

  /**
   * PRC-M168 / M170: attendance writes + audit rows in ONE tenant transaction.
   * Update targets are row-locked (SELECT … FOR UPDATE) so the audit
   * previousStatus and the expectedStatus guard read the committed value.
   */
  async applyStudentAttendanceWrites(
    tenantId: string,
    ops: AttendanceWriteOp[],
  ): Promise<StudentAttendanceEntity[]> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const out: StudentAttendanceEntity[] = [];
      for (const op of ops) out.push(await this.applyOp(tx, tenantId, op));
      return out;
    });
  }

  /**
   * PRT-T01-3: bulk class attendance without a lookup transaction and a write
   * transaction per student. Fast path: every op in ONE tenant transaction. If any
   * op fails, that attempt rolls back as a whole and the batch is applied again
   * with a savepoint per op, so a failing op is reported and the others commit.
   */
  async applyStudentAttendanceWritesEach(
    tenantId: string,
    ops: AttendanceWriteOp[],
  ): Promise<AttendanceWriteResult[]> {
    if (ops.length === 0) return [];
    try {
      const rows = await withTenantTransaction(
        this.prisma,
        tenantId,
        async (tx) => {
          const out: StudentAttendanceEntity[] = [];
          for (const op of ops) out.push(await this.applyOp(tx, tenantId, op));
          return out;
        },
        { timeout: EACH_WRITE_TX_TIMEOUT_MS },
      );
      return rows.map((row) => ({ row }));
    } catch {
      return this.applyEachWithSavepoints(tenantId, ops);
    }
  }

  /** PRT-T01-3: one tenant transaction, a savepoint per op (PRC-M168 / PRC-H040). */
  private async applyEachWithSavepoints(
    tenantId: string,
    ops: AttendanceWriteOp[],
  ): Promise<AttendanceWriteResult[]> {
    return withTenantTransaction(
      this.prisma,
      tenantId,
      async (tx) => {
        const out: AttendanceWriteResult[] = [];
        for (const op of ops) {
          await tx.$executeRawUnsafe(`SAVEPOINT ${EACH_WRITE_SAVEPOINT}`);
          try {
            const row = await this.applyOp(tx, tenantId, op);
            await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${EACH_WRITE_SAVEPOINT}`);
            out.push({ row });
          } catch (err) {
            await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${EACH_WRITE_SAVEPOINT}`);
            await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${EACH_WRITE_SAVEPOINT}`);
            if (op.kind === 'create' && isUniqueViolation(err)) {
              // PRC-H040: a concurrent writer created the row first; return it.
              const existing = (await tx.studentAttendance.findFirst({
                where: {
                  tenantId,
                  studentId: op.data.studentId,
                  classId: op.data.classId,
                  date: toDateOnly(op.data.date),
                  subjectId: op.data.subjectId ?? null,
                  periodId: op.data.periodId ?? null,
                },
              })) as StudentAttendanceRow | null;
              if (existing) {
                out.push({ row: toStudentEntity(existing) });
                continue;
              }
            }
            out.push({ error: err instanceof Error ? err : new Error(String(err)) });
          }
        }
        return out;
      },
      { timeout: EACH_WRITE_TX_TIMEOUT_MS },
    );
  }

  /** One write op (+ audit row) on an open tenant transaction (PRC-M168 / M170). */
  private async applyOp(
    tx: TenantTransactionClient,
    tenantId: string,
    op: AttendanceWriteOp,
  ): Promise<StudentAttendanceEntity> {
    if (op.kind === 'create') {
      const row = (await tx.studentAttendance.create({
        data: {
          id: op.data.id,
          tenantId,
          studentId: op.data.studentId,
          institutionId: op.data.institutionId,
          classId: op.data.classId,
          academicPeriodId: op.data.academicPeriodId,
          date: toDateOnly(op.data.date),
          subjectId: op.data.subjectId,
          periodId: op.data.periodId,
          status: op.data.status,
          comment: op.data.comment,
          recordedBy: actorUuid(op.data.recordedBy),
        },
      })) as StudentAttendanceRow;
      if (op.audit) {
        await tx.attendanceAudit.create({
          data: {
            id: op.audit.id,
            attendanceId: row.id,
            previousStatus: null,
            newStatus: op.audit.newStatus,
            changedBy: actorUuid(op.audit.changedBy),
            changedAt: op.audit.changedAt,
          },
        });
      }
      return toStudentEntity(row);
    }
    if (!UUID_RE.test(op.id)) throw new NotFoundError(`Attendance record '${op.id}' not found`);
    const locked = await tx.$queryRaw<Array<{ status: string }>>`
      SELECT status FROM student_attendance
       WHERE id = ${op.id}::uuid AND tenant_id = ${tenantId}::uuid
       FOR UPDATE`;
    const current = locked[0];
    if (!current) throw new NotFoundError(`Attendance record '${op.id}' not found`);
    if (op.expectedStatus !== undefined && current.status !== String(op.expectedStatus)) {
      throw new ConflictError(
        `Attendance record '${op.id}' changed since the request (now ${current.status})`,
      );
    }
    const updateData: Prisma.StudentAttendanceUpdateInput = {};
    if (op.data.status !== undefined) updateData.status = op.data.status;
    if (op.data.comment !== undefined) updateData.comment = op.data.comment;
    if (op.data.subjectId !== undefined) updateData.subjectId = op.data.subjectId;
    if (op.data.periodId !== undefined) updateData.periodId = op.data.periodId;
    if (op.data.recordedBy !== undefined) updateData.recordedBy = actorUuid(op.data.recordedBy);
    const row = (await tx.studentAttendance.update({
      where: { id: op.id },
      data: updateData,
    })) as StudentAttendanceRow;
    const statusChanged = current.status !== row.status;
    if (op.audit && (!op.auditOnlyOnStatusChange || statusChanged)) {
      await tx.attendanceAudit.create({
        data: {
          id: op.audit.id,
          attendanceId: op.id,
          previousStatus: current.status,
          newStatus: op.audit.newStatus,
          changedBy: actorUuid(op.audit.changedBy),
          changedAt: op.audit.changedAt,
        },
      });
    }
    return toStudentEntity(row);
  }

  async listStudentAttendanceByDateRange(
    tenantId: string,
    query: AttendancePercentageQuery,
  ): Promise<StudentAttendanceEntity[]> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const where: Prisma.StudentAttendanceWhereInput = {
        tenantId,
        date: { gte: toDateOnly(query.startDate), lte: toDateOnly(query.endDate) },
      };
      if (query.scope === 'student') {
        where.studentId = query.studentId;
        where.classId = query.classId;
      } else if (query.scope === 'class') {
        where.classId = query.classId;
      } else {
        where.institutionId = query.institutionId;
      }

      const rows = (await tx.studentAttendance.findMany({
        where,
      })) as StudentAttendanceRow[];
      return rows.map(toStudentEntity);
    });
  }

  async countStudentAttendanceByStatus(
    tenantId: string,
    query: AttendancePercentageQuery,
  ): Promise<AttendanceStatusCount[]> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const where: Prisma.StudentAttendanceWhereInput = {
        tenantId,
        date: {
          gte: toDateOnly(query.startDate),
          lte: toDateOnly(query.endDate),
          // AIT-T06-008: holiday/break days of the academic calendar do not count.
          ...(query.excludeDates?.length ? { notIn: query.excludeDates.map(toDateOnly) } : {}),
        },
      };
      if (query.scope === 'student') {
        where.studentId = query.studentId;
        where.classId = query.classId;
      } else if (query.scope === 'class') {
        where.classId = query.classId;
      } else {
        where.institutionId = query.institutionId;
      }
      // PRC-L275: grouped per day too, so the service rates student-days (topic 12).
      const groups = await tx.studentAttendance.groupBy({
        by: ['studentId', 'date', 'status'],
        where,
        _count: { _all: true },
      });
      return groups.map((g) => ({
        studentId: g.studentId,
        date: fromDateOnly(g.date),
        status: g.status as AttendanceStatus,
        count: g._count._all,
      }));
    });
  }

  async findClassInstitutionId(tenantId: string, classId: string): Promise<string | null> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const row = await tx.class.findFirst({
        where: { id: classId, tenantId },
        select: { institutionId: true },
      });
      return row?.institutionId ?? null;
    });
  }

  async listStudentAttendanceByStudentDateRange(
    tenantId: string,
    studentId: string,
    startDate: string,
    endDate: string,
  ): Promise<StudentAttendanceEntity[]> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const rows = (await tx.studentAttendance.findMany({
        where: {
          tenantId,
          studentId,
          date: { gte: toDateOnly(startDate), lte: toDateOnly(endDate) },
        },
      })) as StudentAttendanceRow[];
      return rows.map(toStudentEntity);
    });
  }

  async countStudentAbsences(
    tenantId: string,
    studentId: string,
    institutionId: string,
    startDate: string,
    endDate: string,
  ): Promise<number> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      return tx.studentAttendance.count({
        where: {
          tenantId,
          studentId,
          institutionId,
          status: 'ABSENT',
          date: { gte: toDateOnly(startDate), lte: toDateOnly(endDate) },
        },
      });
    });
  }

  // --- Staff attendance ---

  async createStaffAttendance(
    data: Omit<StaffAttendanceEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<StaffAttendanceEntity> {
    return withTenantTransaction(this.prisma, data.tenantId, async (tx) => {
      const row = (await tx.staffAttendance.create({
        data: {
          id: data.id,
          tenantId: data.tenantId,
          staffId: data.staffId,
          institutionId: data.institutionId,
          date: toDateOnly(data.date),
          status: data.status,
          leaveTypeId: data.leaveTypeId,
          comment: data.comment,
          recordedBy: actorUuid(data.recordedBy),
        },
      })) as StaffAttendanceRow;
      return toStaffEntity(row);
    });
  }

  async updateStaffAttendance(
    id: string,
    tenantId: string,
    data: Partial<StaffAttendanceEntity>,
  ): Promise<StaffAttendanceEntity | null> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const existing = (await tx.staffAttendance.findFirst({
        where: { id, tenantId },
      })) as StaffAttendanceRow | null;
      if (!existing) return null;

      const updateData: Prisma.StaffAttendanceUpdateInput = {};
      if (data.status !== undefined) updateData.status = data.status;
      if (data.comment !== undefined) updateData.comment = data.comment;
      if (data.leaveTypeId !== undefined) updateData.leaveTypeId = data.leaveTypeId;
      if (data.recordedBy !== undefined) updateData.recordedBy = actorUuid(data.recordedBy);
      if (data.date !== undefined) updateData.date = toDateOnly(data.date);

      const row = (await tx.staffAttendance.update({
        where: { id },
        data: updateData,
      })) as StaffAttendanceRow;
      return toStaffEntity(row);
    });
  }

  async findStaffAttendance(
    tenantId: string,
    staffId: string,
    date: string,
  ): Promise<StaffAttendanceEntity | null> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const row = (await tx.staffAttendance.findFirst({
        where: { tenantId, staffId, date: toDateOnly(date) },
      })) as StaffAttendanceRow | null;
      return row ? toStaffEntity(row) : null;
    });
  }

  // --- Roster (reads existing enrollment + student tables) ---

  /**
   * PRC-L275: `date` now bounds the roster by enrollment window
   * (`enrolledAt <= date` and `exitedAt IS NULL OR exitedAt >= date`), so a
   * student who transferred out before this date no longer appears, and one
   * who hasn't enrolled yet doesn't either. Previously the parameter was
   * unused (`_date`) and every ENROLLED row was returned regardless of date.
   */
  async getClassRoster(
    tenantId: string,
    classId: string,
    academicPeriodId: string,
    date: string,
  ): Promise<StudentRosterEntry[]> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const asOf = toDateOnly(date);
      const enrollments = await tx.enrollment.findMany({
        where: {
          tenantId,
          classId,
          academicPeriodId,
          status: 'ENROLLED',
          enrolledAt: { lte: asOf },
          OR: [{ exitedAt: null }, { exitedAt: { gte: asOf } }],
        },
        include: { student: true },
      });
      return enrollments.map((e) => ({
        studentId: e.studentId,
        studentName: `${e.student.firstName} ${e.student.lastName}`,
        enrollmentId: e.id,
        classId: e.classId ?? classId,
        gradeId: e.gradeId,
      }));
    });
  }

  // --- Academic period (reads existing academic_periods table) ---

  async getActivePeriodForInstitution(
    tenantId: string,
    _institutionId: string,
  ): Promise<AcademicPeriodInfo | null> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const asOf = new Date();
      const period = await tx.academicPeriod.findFirst({
        where: {
          tenantId,
          status: 'active',
          deletedAt: null,
          startDate: { lte: asOf },
          endDate: { gte: asOf },
        },
        orderBy: { startDate: 'desc' },
      });
      return period
        ? {
            id: period.id,
            tenantId: period.tenantId,
            name: period.name,
            startDate: period.startDate,
            endDate: period.endDate,
            status: period.status,
          }
        : null;
    });
  }

  async getAcademicPeriodById(
    tenantId: string,
    periodId: string,
  ): Promise<AcademicPeriodInfo | null> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const period = await tx.academicPeriod.findFirst({
        where: { id: periodId, tenantId, deletedAt: null },
      });
      return period
        ? {
            id: period.id,
            tenantId: period.tenantId,
            name: period.name,
            startDate: period.startDate,
            endDate: period.endDate,
            status: period.status,
          }
        : null;
    });
  }

  // --- Config (PRC-M169: db/sql/231 raw-SQL tables, not Prisma-mapped) ---

  /**
   * Returns the configured recording mode + leave types for an institution,
   * or `null` when no row exists. The service then applies the explicit
   * topic 12 defaults and reports `configured: false` (PRC-M169).
   */
  async getInstitutionAttendanceConfig(
    tenantId: string,
    institutionId: string,
  ): Promise<InstitutionAttendanceConfig | null> {
    return withPgTenant(this.pgPool(), tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT recording_mode FROM attendance_institution_config
          WHERE tenant_id = $1 AND institution_id = $2 LIMIT 1`,
        [tenantId, institutionId],
      );
      const row = rows[0] as { recording_mode: string } | undefined;
      if (!row) return null;

      const { rows: leaveTypeRows } = await client.query(
        `SELECT id, code, name, is_active FROM attendance_leave_types
          WHERE tenant_id = $1 AND institution_id = $2
          ORDER BY code ASC`,
        [tenantId, institutionId],
      );
      const leaveTypes = (
        leaveTypeRows as Array<{ id: string; code: string; name: string; is_active: boolean }>
      ).map((lt) => ({
        id: lt.id,
        code: lt.code,
        name: lt.name,
        isActive: lt.is_active,
      }));

      return {
        tenantId,
        institutionId,
        recordingMode: row.recording_mode as RecordingMode,
        leaveTypes,
      };
    });
  }

  /** Returns the configured absence-alert threshold, or `null` when unconfigured (no alerting). */
  async getAbsenceThresholdConfig(
    tenantId: string,
    institutionId: string,
  ): Promise<AbsenceThresholdConfig | null> {
    return withPgTenant(this.pgPool(), tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT threshold, evaluation_period_days, recipient_role_ids
           FROM attendance_absence_threshold_config
          WHERE tenant_id = $1 AND institution_id = $2 LIMIT 1`,
        [tenantId, institutionId],
      );
      const row = rows[0] as
        | { threshold: number; evaluation_period_days: number; recipient_role_ids: string[] }
        | undefined;
      if (!row) return null;
      return {
        tenantId,
        institutionId,
        threshold: row.threshold,
        evaluationPeriodDays: row.evaluation_period_days,
        recipientRoleIds: row.recipient_role_ids ?? [],
      };
    });
  }

  // --- Audit (append-only; RLS derived from the parent attendance row — G-732) ---

  async createAuditEntry(entry: AttendanceAuditEntry): Promise<void> {
    const data = {
      id: entry.id,
      attendanceId: entry.attendanceId,
      previousStatus: entry.previousStatus,
      newStatus: entry.newStatus,
      changedBy: actorUuid(entry.changedBy),
      changedAt: entry.changedAt,
    };
    if (entry.tenantId) {
      await withTenantTransaction(this.prisma, entry.tenantId, async (tx) => {
        await tx.attendanceAudit.create({ data });
      });
      return;
    }
    await this.prisma.attendanceAudit.create({ data });
  }

  async getAuditEntriesForAttendance(
    attendanceId: string,
    tenantId?: string,
  ): Promise<AttendanceAuditEntry[]> {
    const query = { where: { attendanceId }, orderBy: { changedAt: 'asc' as const } };
    const rows = tenantId
      ? await withTenantTransaction(this.prisma, tenantId, (tx) =>
          tx.attendanceAudit.findMany(query),
        )
      : await this.prisma.attendanceAudit.findMany(query);
    return rows.map((r) => ({
      id: r.id,
      attendanceId: r.attendanceId,
      previousStatus: r.previousStatus as AttendanceStatus | null,
      newStatus: r.newStatus as AttendanceStatus,
      changedBy: r.changedBy,
      changedAt: r.changedAt,
    }));
  }
}
