/**
 * Live Postgres proof for {@link PrismaAttendanceRepository}'s raw-SQL-backed
 * methods added by this batch:
 *
 *  - PRC-M169: getInstitutionAttendanceConfig / getAbsenceThresholdConfig now
 *    read db/sql/231's new tables instead of hardcoding `null`.
 *  - PRC-L275: getClassRoster's `date` parameter now bounds the roster by
 *    enrollment window instead of being unused.
 *
 * Skipped without DATABASE_URL (no live Postgres reachable in this sandbox).
 */
import { randomUUID } from 'node:crypto';
import { AttendanceStatus } from '@proctira/common';

import { createPrismaClient, getSharedPgPool, withPgTenant } from '@proctira/database';
import type { PrismaClient } from '@proctira/database';
import { ensurePgTestStudent, ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { PrismaAttendanceRepository } from './prisma-attendance-repository.js';

const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'prisma-attendance-repository.live.test' });
const pool = DATABASE_URL ? getSharedPgPool(DATABASE_URL) : null;
const live = Boolean(DATABASE_URL) && pool !== null;

let prisma: PrismaClient | null = null;
function sharedPrisma(): PrismaClient {
  if (!prisma) prisma = createPrismaClient({ datasourceUrl: DATABASE_URL! });
  return prisma;
}

afterAll(async () => {
  await prisma?.$disconnect();
});

interface RosterFixture {
  tenantId: string;
  institutionId: string;
  academicPeriodId: string;
  gradeId: string;
  classId: string;
}

/** tenant -> area -> institution -> academic period -> grade -> class (the FK chain `enrollments` needs). */
async function seedRosterFixture(): Promise<RosterFixture> {
  const tenantId = randomUUID();
  const areaId = randomUUID();
  const institutionId = randomUUID();
  const academicPeriodId = randomUUID();
  const gradeId = randomUUID();
  const classId = randomUUID();
  const suffix = tenantId.slice(0, 8);
  await ensurePgTestTenant(pool!, tenantId);
  await withPgTenant(pool!, tenantId, async (client) => {
    await client.query(
      `INSERT INTO geographic_areas (id, tenant_id, name, code, level, parent_id, path, lft, rgt)
       VALUES ($1, $2, 'Root', 'ROOT', 0, NULL, '/', 1, 2)`,
      [areaId, tenantId],
    );
    await client.query(
      `INSERT INTO institutions (id, tenant_id, name, code, area_id, type, sector, ownership, status)
       VALUES ($1, $2, 'Attendance School', $3, $4, 'SCHOOL', 'PUBLIC', 'GOVERNMENT', 'active')`,
      [institutionId, tenantId, `ATT-${suffix}`, areaId],
    );
    await client.query(
      `INSERT INTO academic_periods (id, tenant_id, name, code, start_date, end_date, status)
       VALUES ($1, $2, 'AY 2026-27', $3, '2026-04-01', '2027-03-31', 'active')`,
      [academicPeriodId, tenantId, `AY-${suffix}`],
    );
    await client.query(
      `INSERT INTO grades (id, tenant_id, name, code, "order")
       VALUES ($1, $2, 'Grade 8', $3, 8)`,
      [gradeId, tenantId, `G8-${suffix}`],
    );
    await client.query(
      `INSERT INTO classes (id, tenant_id, institution_id, grade_id, academic_period_id, name, capacity)
       VALUES ($1, $2, $3, $4, $5, '8-A', 40)`,
      [classId, tenantId, institutionId, gradeId, academicPeriodId],
    );
  });
  return { tenantId, institutionId, academicPeriodId, gradeId, classId };
}

async function seedEnrollment(
  fx: RosterFixture,
  studentId: string,
  enrolledAt: string,
  exitedAt: string | null,
): Promise<void> {
  await ensurePgTestStudent(pool!, fx.tenantId, studentId);
  await withPgTenant(pool!, fx.tenantId, async (client) => {
    await client.query(
      `INSERT INTO enrollments
         (id, tenant_id, student_id, institution_id, grade_id, class_id,
          academic_period_id, status, enrolled_at, exited_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'ENROLLED', $8::date, $9::date)`,
      [
        randomUUID(),
        fx.tenantId,
        studentId,
        fx.institutionId,
        fx.gradeId,
        fx.classId,
        fx.academicPeriodId,
        enrolledAt,
        exitedAt,
      ],
    );
  });
}

describe('PrismaAttendanceRepository.getClassRoster (live) — PRC-L275', () => {
  it.skipIf(!live)(
    'excludes a student whose enrollment exited before the queried date',
    async () => {
      const fx = await seedRosterFixture();
      const stayed = randomUUID();
      const exited = randomUUID();
      await seedEnrollment(fx, stayed, '2026-04-01', null);
      await seedEnrollment(fx, exited, '2026-04-01', '2026-05-31');

      const repo = new PrismaAttendanceRepository(sharedPrisma());
      // Failing-first: before this fix `_date` was unused and both students
      // would appear regardless of the queried date.
      const roster = await repo.getClassRoster(
        fx.tenantId,
        fx.classId,
        fx.academicPeriodId,
        '2026-06-15',
      );
      const ids = roster.map((r) => r.studentId);
      expect(ids).toContain(stayed);
      expect(ids).not.toContain(exited);
    },
  );

  it.skipIf(!live)('excludes a student whose enrollment has not started yet', async () => {
    const fx = await seedRosterFixture();
    const current = randomUUID();
    const future = randomUUID();
    await seedEnrollment(fx, current, '2026-04-01', null);
    await seedEnrollment(fx, future, '2026-09-01', null);

    const repo = new PrismaAttendanceRepository(sharedPrisma());
    const roster = await repo.getClassRoster(
      fx.tenantId,
      fx.classId,
      fx.academicPeriodId,
      '2026-06-15',
    );
    const ids = roster.map((r) => r.studentId);
    expect(ids).toContain(current);
    expect(ids).not.toContain(future);
  });

  it.skipIf(!live)(
    'includes a student on and after their exit date (inclusive bound)',
    async () => {
      const fx = await seedRosterFixture();
      const student = randomUUID();
      await seedEnrollment(fx, student, '2026-04-01', '2026-06-15');

      const repo = new PrismaAttendanceRepository(sharedPrisma());
      const onExitDay = await repo.getClassRoster(
        fx.tenantId,
        fx.classId,
        fx.academicPeriodId,
        '2026-06-15',
      );
      expect(onExitDay.map((r) => r.studentId)).toContain(student);

      const afterExit = await repo.getClassRoster(
        fx.tenantId,
        fx.classId,
        fx.academicPeriodId,
        '2026-06-16',
      );
      expect(afterExit.map((r) => r.studentId)).not.toContain(student);
    },
  );
});

describe('PrismaAttendanceRepository.countStudentAttendanceByStatus (live) — PRC-L275', () => {
  it.skipIf(!live)('groups marks per student-day so the service can rate days', async () => {
    const fx = await seedRosterFixture();
    const studentId = randomUUID();
    await seedEnrollment(fx, studentId, '2026-04-01', null);
    const periods = [randomUUID(), randomUUID()];
    const insert = (date: string, status: string, periodId: string | null) =>
      withPgTenant(pool!, fx.tenantId, (client) =>
        client.query(
          `INSERT INTO student_attendance
             (id, tenant_id, student_id, institution_id, class_id, academic_period_id,
              date, period_id, status, recorded_by, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7::date, $8, $9, $10, now(), now())`,
          [
            randomUUID(),
            fx.tenantId,
            studentId,
            fx.institutionId,
            fx.classId,
            fx.academicPeriodId,
            date,
            periodId,
            status,
            randomUUID(),
          ],
        ),
      );
    await insert('2026-06-15', 'PRESENT', periods[0]!);
    await insert('2026-06-15', 'ABSENT', periods[1]!);
    await insert('2026-06-16', 'PRESENT', periods[0]!);

    const repo = new PrismaAttendanceRepository(sharedPrisma());
    const buckets = await repo.countStudentAttendanceByStatus(fx.tenantId, {
      scope: 'class',
      classId: fx.classId,
      startDate: '2026-06-01',
      endDate: '2026-06-30',
    });
    const sorted = buckets
      .map((b) => `${b.date}:${b.status}:${b.count}`)
      .sort((a, b) => a.localeCompare(b));
    expect(sorted).toEqual(['2026-06-15:ABSENT:1', '2026-06-15:PRESENT:1', '2026-06-16:PRESENT:1']);
  });
});

describe('PrismaAttendanceRepository config (live) — PRC-M169', () => {
  it.skipIf(!live)(
    'getInstitutionAttendanceConfig returns a configured recording_mode instead of null',
    async () => {
      const tenantId = randomUUID();
      const institutionId = randomUUID();
      await ensurePgTestTenant(pool!, tenantId);
      await withPgTenant(pool!, tenantId, async (client) => {
        await client.query(
          `INSERT INTO attendance_institution_config (tenant_id, institution_id, recording_mode)
           VALUES ($1, $2, 'subject')`,
          [tenantId, institutionId],
        );
        await client.query(
          `INSERT INTO attendance_leave_types (id, tenant_id, institution_id, code, name, is_active)
           VALUES ($1, $2, $3, 'SICK', 'Sick Leave', true)`,
          [randomUUID(), tenantId, institutionId],
        );
      });

      const repo = new PrismaAttendanceRepository(sharedPrisma());
      // Failing-first: before this fix this method always returned `null`
      // regardless of any row in the database.
      const config = await repo.getInstitutionAttendanceConfig(tenantId, institutionId);
      expect(config).not.toBeNull();
      expect(config?.recordingMode).toBe('subject');
      expect(config?.leaveTypes).toHaveLength(1);
      expect(config?.leaveTypes[0]?.code).toBe('SICK');
    },
  );

  it.skipIf(!live)(
    'getInstitutionAttendanceConfig returns null for an unconfigured institution',
    async () => {
      const tenantId = randomUUID();
      const institutionId = randomUUID();
      await ensurePgTestTenant(pool!, tenantId);
      const repo = new PrismaAttendanceRepository(sharedPrisma());
      expect(await repo.getInstitutionAttendanceConfig(tenantId, institutionId)).toBeNull();
    },
  );

  it.skipIf(!live)(
    'getAbsenceThresholdConfig returns the configured threshold instead of null',
    async () => {
      const tenantId = randomUUID();
      const institutionId = randomUUID();
      await ensurePgTestTenant(pool!, tenantId);
      await withPgTenant(pool!, tenantId, async (client) => {
        await client.query(
          `INSERT INTO attendance_absence_threshold_config
             (tenant_id, institution_id, threshold, evaluation_period_days, recipient_role_ids)
           VALUES ($1, $2, 5, 30, ARRAY['principal','registrar'])`,
          [tenantId, institutionId],
        );
      });

      const repo = new PrismaAttendanceRepository(sharedPrisma());
      const config = await repo.getAbsenceThresholdConfig(tenantId, institutionId);
      expect(config).not.toBeNull();
      expect(config?.threshold).toBe(5);
      expect(config?.evaluationPeriodDays).toBe(30);
      expect(config?.recipientRoleIds).toEqual(['principal', 'registrar']);
    },
  );

  it.skipIf(!live)('a second tenant cannot see the first tenant config rows (RLS)', async () => {
    const tenantA = randomUUID();
    const tenantB = randomUUID();
    const institutionId = randomUUID();
    await ensurePgTestTenant(pool!, tenantA);
    await ensurePgTestTenant(pool!, tenantB);
    await withPgTenant(pool!, tenantA, async (client) => {
      await client.query(
        `INSERT INTO attendance_institution_config (tenant_id, institution_id, recording_mode)
         VALUES ($1, $2, 'period')`,
        [tenantA, institutionId],
      );
    });

    const repo = new PrismaAttendanceRepository(sharedPrisma());
    expect(await repo.getInstitutionAttendanceConfig(tenantA, institutionId)).not.toBeNull();
    expect(await repo.getInstitutionAttendanceConfig(tenantB, institutionId)).toBeNull();
  });
});

describe('PrismaAttendanceRepository.createStudentAttendance race (live) — D1-F2 / PRC-H040', () => {
  it.skipIf(!live)(
    'returns the row a concurrent writer created instead of failing on the aborted transaction',
    async () => {
      const fx = await seedRosterFixture();
      const studentId = randomUUID();
      await seedEnrollment(fx, studentId, '2026-04-01', null);
      const existingId = randomUUID();
      // The "concurrent writer": same identity (tenant, student, class, date, no subject/period).
      await withPgTenant(pool!, fx.tenantId, async (client) => {
        await client.query(
          `INSERT INTO student_attendance
             (id, tenant_id, student_id, institution_id, class_id, academic_period_id,
              date, status, recorded_by, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, '2026-06-15'::date, 'PRESENT', $7, now(), now())`,
          [
            existingId,
            fx.tenantId,
            studentId,
            fx.institutionId,
            fx.classId,
            fx.academicPeriodId,
            randomUUID(),
          ],
        );
      });
      const repo = new PrismaAttendanceRepository(sharedPrisma());
      // Failing-first: before the savepoint the duplicate insert aborted the transaction and
      // the follow-up findFirst failed with 25P02, so this call threw (gateway 500).
      const created = await repo.createStudentAttendance({
        id: randomUUID(),
        tenantId: fx.tenantId,
        studentId,
        institutionId: fx.institutionId,
        classId: fx.classId,
        academicPeriodId: fx.academicPeriodId,
        date: '2026-06-15',
        subjectId: null,
        periodId: null,
        status: AttendanceStatus.ABSENT,
        comment: null,
        recordedBy: randomUUID(),
      });
      expect(created.id).toBe(existingId);
      expect(created.status).toBe('PRESENT');
      const rows = await withPgTenant(pool!, fx.tenantId, (client) =>
        client.query(`SELECT id FROM student_attendance WHERE tenant_id = $1 AND student_id = $2`, [
          fx.tenantId,
          studentId,
        ]),
      );
      expect(rows.rows).toHaveLength(1);
    },
  );
});

describe('PrismaAttendanceRepository.applyStudentAttendanceWritesEach (live) — PRT-T01-3', () => {
  it.skipIf(!live)(
    'one transaction, a savepoint per op: a failing op is reported, the others commit',
    async () => {
      const fx = await seedRosterFixture();
      const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
      for (const s of [a, b, c]) await seedEnrollment(fx, s, '2026-04-01', null);
      const date = '2026-06-16';
      const insert = (id: string, studentId: string) =>
        withPgTenant(pool!, fx.tenantId, (client) =>
          client.query(
            `INSERT INTO student_attendance
               (id, tenant_id, student_id, institution_id, class_id, academic_period_id,
                date, status, recorded_by, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7::date, 'PRESENT', $8, now(), now())`,
            [
              id,
              fx.tenantId,
              studentId,
              fx.institutionId,
              fx.classId,
              fx.academicPeriodId,
              date,
              randomUUID(),
            ],
          ),
        );
      const existingA = randomUUID();
      const racedC = randomUUID();
      await insert(existingA, a);
      await insert(racedC, c); // the "concurrent writer" for c's create
      const actor = randomUUID();
      const createData = (studentId: string) => ({
        id: randomUUID(),
        tenantId: fx.tenantId,
        studentId,
        institutionId: fx.institutionId,
        classId: fx.classId,
        academicPeriodId: fx.academicPeriodId,
        date,
        subjectId: null,
        periodId: null,
        status: AttendanceStatus.ABSENT,
        comment: null,
        recordedBy: actor,
      });
      const repo = new PrismaAttendanceRepository(sharedPrisma());
      const fallback = vi.spyOn(
        repo as unknown as { applyEachWithSavepoints: (...a: unknown[]) => Promise<unknown> },
        'applyEachWithSavepoints',
      );
      const results = await repo.applyStudentAttendanceWritesEach(fx.tenantId, [
        {
          kind: 'update',
          id: existingA,
          data: { status: AttendanceStatus.ABSENT, comment: null, recordedBy: actor },
          audit: {
            id: randomUUID(),
            previousStatus: null,
            newStatus: AttendanceStatus.ABSENT,
            changedBy: actor,
            changedAt: new Date(),
          },
          auditOnlyOnStatusChange: true,
        },
        // A missing update target fails inside its savepoint only.
        { kind: 'update', id: randomUUID(), data: { status: AttendanceStatus.LATE } },
        { kind: 'create', data: createData(b), audit: null },
        { kind: 'create', data: createData(c), audit: null },
      ]);
      expect(results.map((r) => ('row' in r ? r.row.status : r.error.name))).toEqual([
        'ABSENT',
        'NotFoundError',
        'ABSENT',
        'PRESENT',
      ]);
      expect('row' in results[3]! && results[3].row.id).toBe(racedC);
      const rows = await withPgTenant(pool!, fx.tenantId, (client) =>
        client.query(
          `SELECT student_id::text AS s, status FROM student_attendance
            WHERE tenant_id = $1 AND date = $2::date ORDER BY student_id`,
          [fx.tenantId, date],
        ),
      );
      const byStudent = new Map(
        (rows.rows as Array<{ s: string; status: string }>).map((r) => [r.s, r.status]),
      );
      expect(byStudent).toEqual(
        new Map([
          [a, 'ABSENT'],
          [b, 'ABSENT'],
          [c, 'PRESENT'],
        ]),
      );
      const audit = await withPgTenant(pool!, fx.tenantId, (client) =>
        client.query(
          `SELECT previous_status, new_status FROM attendance_audit WHERE attendance_id = $1`,
          [existingA],
        ),
      );
      expect(audit.rows).toEqual([{ previous_status: 'PRESENT', new_status: 'ABSENT' }]);
      // The failing op forced the savepoint pass; the fast attempt left nothing behind.
      expect(fallback).toHaveBeenCalledTimes(1);
      // A clean batch commits on the fast path (no savepoint pass).
      fallback.mockClear();
      const clean = await repo.applyStudentAttendanceWritesEach(fx.tenantId, [
        {
          kind: 'update',
          id: existingA,
          data: { status: AttendanceStatus.LATE, comment: null, recordedBy: actor },
          audit: {
            id: randomUUID(),
            previousStatus: null,
            newStatus: AttendanceStatus.LATE,
            changedBy: actor,
            changedAt: new Date(),
          },
          auditOnlyOnStatusChange: true,
        },
      ]);
      expect(clean.map((r) => ('row' in r ? r.row.status : r.error.message))).toEqual(['LATE']);
      expect(fallback).not.toHaveBeenCalled();
      const audit2 = await withPgTenant(pool!, fx.tenantId, (client) =>
        client.query(
          `SELECT previous_status, new_status FROM attendance_audit WHERE attendance_id = $1
            ORDER BY changed_at`,
          [existingA],
        ),
      );
      expect(audit2.rows).toEqual([
        { previous_status: 'PRESENT', new_status: 'ABSENT' },
        { previous_status: 'ABSENT', new_status: 'LATE' },
      ]);
    },
  );
});
