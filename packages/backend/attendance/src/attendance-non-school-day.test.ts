/**
 * AIT-T06-008 — holidays and breaks of the academic calendar are not school days.
 *
 * Student attendance (single and bulk) for such a day is refused with 422
 * NON_SCHOOL_DAY and nothing is stored; GET /attendance/percentage leaves rows on
 * those days out. The lookup is the gateway's PRC-M173 holiday lookup.
 */
import { AppError } from '@proctira/common';
import { describe, expect, it, vi } from 'vitest';
import type { AttendanceHolidayLookup } from './ops-service.js';
import { AttendanceService } from './attendance-service.js';
import { InMemoryAttendanceRepository } from './in-memory-repository.js';

const TENANT_ID = 'tenant-001';
const INSTITUTION_ID = '11111111-1111-4111-8111-111111111111';
const CLASS_ID = '22222222-2222-4222-8222-222222222222';
const PERIOD_ID = '55555555-5555-4555-8555-555555555555';
const STUDENTS = [
  '33333333-3333-4333-8333-333333333331',
  '33333333-3333-4333-8333-333333333332',
  '33333333-3333-4333-8333-333333333333',
];
const HOLIDAY = '2024-10-31';

function setup() {
  const repository = new InMemoryAttendanceRepository();
  repository.addAcademicPeriod({
    id: PERIOD_ID,
    tenantId: TENANT_ID,
    name: 'AY 2024',
    startDate: new Date('2024-01-01'),
    endDate: new Date('2024-12-31'),
    status: 'active',
  });
  const holidayLookup = vi.fn<AttendanceHolidayLookup>(async (_t, institutionId, from, to) =>
    institutionId === INSTITUTION_ID && from <= HOLIDAY && HOLIDAY <= to
      ? new Set([HOLIDAY])
      : new Set(),
  );
  for (const [i, studentId] of STUDENTS.entries()) {
    repository.addRosterEntry({
      studentId,
      studentName: `Student ${i + 1}`,
      enrollmentId: `enrollment-${i + 1}`,
      classId: CLASS_ID,
      gradeId: 'grade-7',
    });
  }
  const service = new AttendanceService(repository, undefined, { holidayLookup });
  return { repository, service, holidayLookup };
}

function bulk(date: string) {
  return {
    institutionId: INSTITUTION_ID,
    classId: CLASS_ID,
    academicPeriodId: PERIOD_ID,
    date,
    records: STUDENTS.map((studentId) => ({ studentId, status: 'PRESENT' as const })),
  };
}

async function refusal(promise: Promise<unknown>) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AppError);
  expect(error).toMatchObject({ statusCode: 422, code: 'NON_SCHOOL_DAY' });
}

describe('attendance on non-school days (AIT-T06-008)', () => {
  it('refuses bulk attendance on a holiday and stores nothing', async () => {
    const { repository, service } = setup();
    await refusal(service.recordBulkStudentAttendance(TENANT_ID, bulk(HOLIDAY), 'u1'));
    expect(repository.getStudentAttendanceRecords()).toHaveLength(0);
  });

  it('refuses single-student attendance on a holiday', async () => {
    const { repository, service } = setup();
    await refusal(
      service.recordStudentAttendance(
        TENANT_ID,
        {
          studentId: STUDENTS[0]!,
          institutionId: INSTITUTION_ID,
          classId: CLASS_ID,
          academicPeriodId: PERIOD_ID,
          date: HOLIDAY,
          status: 'PRESENT',
        },
        'u1',
      ),
    );
    expect(repository.getStudentAttendanceRecords()).toHaveLength(0);
  });

  it('records a school day as before', async () => {
    const { service } = setup();
    const result = await service.recordBulkStudentAttendance(TENANT_ID, bulk('2024-10-30'), 'u1');
    expect(result.recorded).toHaveLength(3);
  });

  it('leaves rows stored on a holiday out of the percentage', async () => {
    const { repository, service } = setup();
    // Rows stored before the refusal existed: two school days present, the holiday absent.
    for (const [date, status] of [
      ['2024-10-29', 'PRESENT'],
      ['2024-10-30', 'PRESENT'],
      [HOLIDAY, 'ABSENT'],
    ] as const) {
      await repository.createStudentAttendance({
        id: `${date}-row`,
        tenantId: TENANT_ID,
        studentId: STUDENTS[0]!,
        institutionId: INSTITUTION_ID,
        classId: CLASS_ID,
        academicPeriodId: PERIOD_ID,
        date,
        subjectId: null,
        periodId: null,
        status: status as never,
        comment: null,
        recordedBy: 'u1',
      });
    }
    const result = await service.calculateAttendancePercentage(TENANT_ID, {
      scope: 'class',
      classId: CLASS_ID,
      startDate: '2024-10-01',
      endDate: '2024-10-31',
    });
    expect(result.totalRecords).toBe(2);
    expect(result.absentCount).toBe(0);
    expect(result.attendancePercentage).toBe(100);
  });
});
