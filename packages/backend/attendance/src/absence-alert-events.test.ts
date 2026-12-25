/**
 * X2 (D-UFG-04): a student saved as ABSENT for the school's current local day publishes one
 * `StudentMarkedAbsent` event per student. Re-saving ABSENT, LATE/EXCUSED/PRESENT marks,
 * back-dated marks and roster-rejected students publish nothing. Publishing runs off the write
 * path: a rejecting or slow publisher never fails or delays the attendance write.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AttendanceService,
  type AttendanceEventPublisher,
  type StudentMarkedAbsentEvent,
} from './attendance-service.js';
import { InMemoryAttendanceRepository } from './in-memory-repository.js';

const TENANT_ID = 'tenant-x2';
const INSTITUTION_ID = '11111111-1111-4111-8111-111111111111';
const CLASS_ID = '22222222-2222-4222-8222-222222222222';
const PERIOD_ID = '55555555-5555-4555-8555-555555555555';
const S1 = '33333333-3333-4333-8333-333333333331';
const S2 = '33333333-3333-4333-8333-333333333332';
const S3 = '33333333-3333-4333-8333-333333333333';
const OUTSIDER = '33333333-3333-4333-8333-333333333339';
// 20:00 UTC on 10 Nov = 01:30 on 11 Nov in India: the tenant's today is 2026-11-11.
const NOW = new Date('2026-11-10T20:00:00Z');
const TODAY = '2026-11-11';
const YESTERDAY = '2026-11-10';

function makeService(publisher?: AttendanceEventPublisher) {
  const repository = new InMemoryAttendanceRepository();
  repository.addAcademicPeriod({
    id: PERIOD_ID,
    tenantId: TENANT_ID,
    name: 'AY 2026-27',
    startDate: new Date('2026-04-01'),
    endDate: new Date('2027-03-31'),
    status: 'active',
  });
  for (const studentId of [S1, S2, S3]) {
    repository.addRosterEntry({
      studentId,
      studentName: 'Student',
      enrollmentId: `enr-${studentId}`,
      classId: CLASS_ID,
      gradeId: 'grade-1',
    });
  }
  const service = new AttendanceService(repository, publisher, {
    timeZone: 'Asia/Kolkata',
    now: () => NOW,
  });
  return { service, repository };
}

function single(studentId: string, status: string, date = TODAY) {
  return {
    studentId,
    institutionId: INSTITUTION_ID,
    classId: CLASS_ID,
    academicPeriodId: PERIOD_ID,
    date,
    status,
  } as Parameters<AttendanceService['recordStudentAttendance']>[1];
}

function bulk(records: Array<{ studentId: string; status: string }>, date = TODAY) {
  return {
    institutionId: INSTITUTION_ID,
    classId: CLASS_ID,
    academicPeriodId: PERIOD_ID,
    date,
    records,
  } as Parameters<AttendanceService['recordBulkStudentAttendance']>[1];
}

/** Lets the fire-and-forget emit settle. */
async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
}

describe('X2 StudentMarkedAbsent events', () => {
  let publishAbsent: ReturnType<typeof vi.fn>;
  let publisher: AttendanceEventPublisher;

  beforeEach(() => {
    publishAbsent = vi.fn(async (_events: StudentMarkedAbsentEvent[]) => undefined);
    publisher = {
      publishAbsenceThresholdExceeded: vi.fn(async () => undefined),
      publishStudentsMarkedAbsent: publishAbsent,
    };
  });

  it('a single ABSENT mark for tenant-today publishes one event with ids and the date only', async () => {
    const { service } = makeService(publisher);
    const saved = await service.recordStudentAttendance(TENANT_ID, single(S1, 'ABSENT'), 'u1');
    await flush();
    expect(publishAbsent).toHaveBeenCalledTimes(1);
    expect(publishAbsent.mock.calls[0]![0]).toEqual([
      {
        tenantId: TENANT_ID,
        studentId: S1,
        institutionId: INSTITUTION_ID,
        classId: CLASS_ID,
        date: TODAY,
        attendanceId: saved.id,
      },
    ]);
  });

  it('re-saving ABSENT over ABSENT publishes nothing', async () => {
    const { service } = makeService(publisher);
    await service.recordStudentAttendance(TENANT_ID, single(S1, 'ABSENT'), 'u1');
    await flush();
    publishAbsent.mockClear();
    await service.recordStudentAttendance(TENANT_ID, single(S1, 'ABSENT'), 'u1');
    await flush();
    expect(publishAbsent).not.toHaveBeenCalled();
  });

  it('a PRESENT -> ABSENT change publishes one event', async () => {
    const { service } = makeService(publisher);
    await service.recordStudentAttendance(TENANT_ID, single(S1, 'PRESENT'), 'u1');
    await flush();
    expect(publishAbsent).not.toHaveBeenCalled();
    const updated = await service.recordStudentAttendance(TENANT_ID, single(S1, 'ABSENT'), 'u1');
    await flush();
    expect(publishAbsent).toHaveBeenCalledTimes(1);
    expect(publishAbsent.mock.calls[0]![0]).toEqual([
      expect.objectContaining({ studentId: S1, attendanceId: updated.id, date: TODAY }),
    ]);
  });

  it('LATE, EXCUSED and PRESENT marks publish nothing', async () => {
    const { service } = makeService(publisher);
    await service.recordStudentAttendance(TENANT_ID, single(S1, 'LATE'), 'u1');
    await service.recordStudentAttendance(TENANT_ID, single(S2, 'EXCUSED'), 'u1');
    await service.recordStudentAttendance(TENANT_ID, single(S3, 'PRESENT'), 'u1');
    await flush();
    expect(publishAbsent).not.toHaveBeenCalled();
  });

  it('a back-dated ABSENT mark (yesterday) publishes nothing', async () => {
    const { service } = makeService(publisher);
    await service.recordStudentAttendance(TENANT_ID, single(S1, 'ABSENT', YESTERDAY), 'u1');
    await service.recordBulkStudentAttendance(
      TENANT_ID,
      bulk([{ studentId: S2, status: 'ABSENT' }], YESTERDAY),
      'u1',
    );
    await flush();
    expect(publishAbsent).not.toHaveBeenCalled();
  });

  it('bulk: 2 new ABSENT + 1 PRESENT publishes one call with 2 events; outsiders publish nothing', async () => {
    const { service } = makeService(publisher);
    const result = await service.recordBulkStudentAttendance(
      TENANT_ID,
      bulk([
        { studentId: S1, status: 'ABSENT' },
        { studentId: S2, status: 'ABSENT' },
        { studentId: S3, status: 'PRESENT' },
        { studentId: OUTSIDER, status: 'ABSENT' },
      ]),
      'u1',
    );
    await flush();
    expect(result.errors.map((e) => e.studentId)).toEqual([OUTSIDER]);
    expect(publishAbsent).toHaveBeenCalledTimes(1);
    const events = publishAbsent.mock.calls[0]![0] as StudentMarkedAbsentEvent[];
    expect(events.map((e) => e.studentId).sort()).toEqual([S1, S2].sort());
    expect(events.every((e) => e.date === TODAY && e.classId === CLASS_ID)).toBe(true);
  });

  it('bulk: an existing ABSENT re-saved and a PRESENT -> ABSENT change publish only the change', async () => {
    const { service } = makeService(publisher);
    await service.recordBulkStudentAttendance(
      TENANT_ID,
      bulk([
        { studentId: S1, status: 'ABSENT' },
        { studentId: S2, status: 'PRESENT' },
      ]),
      'u1',
    );
    await flush();
    publishAbsent.mockClear();
    await service.recordBulkStudentAttendance(
      TENANT_ID,
      bulk([
        { studentId: S1, status: 'ABSENT' },
        { studentId: S2, status: 'ABSENT' },
      ]),
      'u1',
    );
    await flush();
    expect(publishAbsent).toHaveBeenCalledTimes(1);
    expect(
      (publishAbsent.mock.calls[0]![0] as StudentMarkedAbsentEvent[]).map((e) => e.studentId),
    ).toEqual([S2]);
  });

  it('a rejecting publisher does not fail the write', async () => {
    publishAbsent.mockRejectedValue(new Error('bus down'));
    const { service, repository } = makeService(publisher);
    const saved = await service.recordStudentAttendance(TENANT_ID, single(S1, 'ABSENT'), 'u1');
    await flush();
    expect(saved.status).toBe('ABSENT');
    expect(repository.getStudentAttendanceRecords()).toHaveLength(1);
    expect(publishAbsent).toHaveBeenCalledTimes(1);
  });

  it('period mode: a second ABSENT period for the same student and day publishes nothing', async () => {
    const { service, repository } = makeService(publisher);
    repository.addInstitutionConfig({
      tenantId: TENANT_ID,
      institutionId: INSTITUTION_ID,
      recordingMode: 'period',
      leaveTypes: [],
    });
    const P1 = '66666666-6666-4666-8666-666666666661';
    const P2 = '66666666-6666-4666-8666-666666666662';
    await service.recordStudentAttendance(
      TENANT_ID,
      { ...single(S1, 'ABSENT'), periodId: P1 },
      'u1',
    );
    await flush();
    expect(publishAbsent).toHaveBeenCalledTimes(1);
    await service.recordStudentAttendance(
      TENANT_ID,
      { ...single(S1, 'ABSENT'), periodId: P2 },
      'u1',
    );
    await flush();
    expect(publishAbsent).toHaveBeenCalledTimes(1);
  });

  it('a publisher that throws synchronously does not fail the write', async () => {
    publisher.publishStudentsMarkedAbsent = () => {
      throw new Error('sync failure');
    };
    const { service } = makeService(publisher);
    const result = await service.recordBulkStudentAttendance(
      TENANT_ID,
      bulk([{ studentId: S1, status: 'ABSENT' }]),
      'u1',
    );
    expect(result.recorded).toHaveLength(1);
  });

  it('a publisher that never settles does not delay the write', async () => {
    publishAbsent.mockImplementation(() => new Promise<void>(() => undefined));
    const { service } = makeService(publisher);
    const saved = await service.recordStudentAttendance(TENANT_ID, single(S1, 'ABSENT'), 'u1');
    expect(saved.status).toBe('ABSENT');
  });

  it('without a publisher the write behaves as before', async () => {
    const { service, repository } = makeService(undefined);
    const saved = await service.recordStudentAttendance(TENANT_ID, single(S1, 'ABSENT'), 'u1');
    expect(saved.status).toBe('ABSENT');
    expect(repository.getStudentAttendanceRecords()).toHaveLength(1);
  });

  it('a publisher without publishStudentsMarkedAbsent (threshold only) is accepted', async () => {
    const { service } = makeService({ publishAbsenceThresholdExceeded: vi.fn(async () => {}) });
    const saved = await service.recordStudentAttendance(TENANT_ID, single(S1, 'ABSENT'), 'u1');
    expect(saved.status).toBe('ABSENT');
  });
});
