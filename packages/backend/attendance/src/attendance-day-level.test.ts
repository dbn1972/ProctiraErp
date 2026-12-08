/**
 * PRC-L275: the attendance percentage follows the topic 12 rule (day level, LATE attended,
 * EXCUSED out of the denominator), and a period/subject roster merges only that slot's marks.
 */
import { AttendanceStatus } from '@proctira/common';
import { beforeEach, describe, expect, it } from 'vitest';

import { AttendanceService } from './attendance-service.js';
import { InMemoryAttendanceRepository } from './in-memory-repository.js';

const TENANT = 'tenant-l275';
const INSTITUTION = '11111111-1111-4111-8111-111111111111';
const CLASS = '22222222-2222-4222-8222-222222222222';
const STUDENT = '33333333-3333-4333-8333-333333333333';
const ACADEMIC_PERIOD = '44444444-4444-4444-8444-444444444444';
const PERIOD_1 = '55555555-5555-4555-8555-555555555551';
const PERIOD_2 = '55555555-5555-4555-8555-555555555552';

describe('PRC-L275 day-level attendance percentage', () => {
  let repository: InMemoryAttendanceRepository;
  let service: AttendanceService;
  let seq = 0;

  const mark = (date: string, status: AttendanceStatus, periodId: string | null = null) =>
    repository.createStudentAttendance({
      id: `l275-${(seq += 1)}`,
      tenantId: TENANT,
      studentId: STUDENT,
      institutionId: INSTITUTION,
      classId: CLASS,
      academicPeriodId: ACADEMIC_PERIOD,
      date,
      subjectId: null,
      periodId,
      status,
      comment: null,
      recordedBy: 'teacher',
    });

  const percentage = () =>
    service.calculateAttendancePercentage(TENANT, {
      scope: 'student',
      studentId: STUDENT,
      classId: CLASS,
      startDate: '2026-11-01',
      endDate: '2026-11-30',
    });

  beforeEach(() => {
    repository = new InMemoryAttendanceRepository();
    service = new AttendanceService(repository);
  });

  it('counts a day with several period marks once (mean of its marks)', async () => {
    await mark('2026-11-02', AttendanceStatus.PRESENT, PERIOD_1);
    await mark('2026-11-02', AttendanceStatus.ABSENT, PERIOD_2);
    await mark('2026-11-03', AttendanceStatus.PRESENT, PERIOD_1);
    const result = await percentage();
    // (0.5 + 1) / 2 days; per-record counting gave 2 of 3 = 66.67.
    expect(result.attendancePercentage).toBe(75);
    expect(result.totalRecords).toBe(3);
    expect(result.studentRows[0]?.attendancePercentage).toBe(75);
  });

  it('leaves EXCUSED days out of the denominator and counts LATE as attended', async () => {
    await mark('2026-11-02', AttendanceStatus.PRESENT);
    await mark('2026-11-03', AttendanceStatus.EXCUSED);
    await mark('2026-11-04', AttendanceStatus.LATE);
    await mark('2026-11-05', AttendanceStatus.ABSENT);
    const result = await percentage();
    // 2 attended of 3 counted days; EXCUSED in the denominator gave 50.
    expect(result.attendancePercentage).toBe(66.67);
    expect(result.excusedCount).toBe(1);
  });

  it('merges only the requested period into a period-level roster', async () => {
    repository.addRosterEntry({
      studentId: STUDENT,
      studentName: 'Asha Rao',
      enrollmentId: 'enr-l275',
      classId: CLASS,
      gradeId: 'grade-5',
    });
    // Period 2 is recorded first, so an unfiltered merge keeps the period 1 mark for both.
    await mark('2026-11-02', AttendanceStatus.PRESENT, PERIOD_2);
    await mark('2026-11-02', AttendanceStatus.ABSENT, PERIOD_1);
    const rosterFor = async (periodId: string) =>
      (
        await service.getClassRoster(TENANT, CLASS, ACADEMIC_PERIOD, '2026-11-02', {
          subjectId: null,
          periodId,
        })
      ).find((e) => e.studentId === STUDENT)?.attendance?.status;
    expect(await rosterFor(PERIOD_2)).toBe(AttendanceStatus.PRESENT);
    expect(await rosterFor(PERIOD_1)).toBe(AttendanceStatus.ABSENT);
    const unseen = await service.getClassRoster(TENANT, CLASS, ACADEMIC_PERIOD, '2026-11-02', {
      subjectId: null,
      periodId: '55555555-5555-4555-8555-555555555559',
    });
    expect(unseen[0]?.attendance).toBeUndefined();
  });
});
