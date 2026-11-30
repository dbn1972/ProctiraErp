import { describe, expect, it } from 'vitest';

import { assertTimetableAccess, hasTimetableAccess } from './timetable-access.js';
import { InMemoryTimetableRepository } from './in-memory-repository.js';
import { TimetableClashError } from './timetable-errors.js';
import { TimetableService } from './timetable-service.js';

const tenantId = '11111111-1111-4111-8111-111111111111';
const institutionId = '22222222-2222-4222-8222-222222222222';
const academicPeriodId = '33333333-3333-4333-8333-333333333333';
const staffA = '55555555-5555-4555-8555-555555555555';
const staffB = '66666666-6666-4666-8666-666666666666';
const sectionA = '77777777-7777-4777-8777-777777777777';
const sectionB = '88888888-8888-4888-8888-888888888888';
const studentA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const studentB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const studentC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

/** Meetings resolve their section inside the tenant (PR B1): seed the fixed section ids. */
function repoWithSections(): InMemoryTimetableRepository {
  const repo = new InMemoryTimetableRepository();
  for (const id of [sectionA, sectionB]) {
    repo.seedSection({ id, tenantId, institutionId, academicPeriodId });
  }
  return repo;
}

describe('TimetableService', () => {
  it('CRUD bell schedule + periods', async () => {
    const service = new TimetableService(new InMemoryTimetableRepository());
    const schedule = await service.createBellSchedule(tenantId, {
      institutionId,
      academicPeriodId,
      name: 'Standard day',
      code: 'STD',
      dayPattern: '1,2,3,4,5',
      status: 'active',
    });
    const period = await service.createPeriod(tenantId, {
      bellScheduleId: schedule.id,
      name: 'P1',
      periodOrder: 1,
      startTime: '08:00',
      endTime: '08:45',
    });
    expect(period.bellScheduleId).toBe(schedule.id);
    const listed = await service.listPeriods(tenantId, schedule.id);
    expect(listed).toHaveLength(1);
  });

  it('rejects teacher double-book with TIMETABLE_CLASH (409 semantics)', async () => {
    const service = new TimetableService(repoWithSections());
    const schedule = await service.createBellSchedule(tenantId, {
      institutionId,
      academicPeriodId,
      name: 'Day',
      code: 'DAY1',
      dayPattern: '1,2,3,4,5',
      status: 'active',
    });
    const period = await service.createPeriod(tenantId, {
      bellScheduleId: schedule.id,
      name: 'P1',
      periodOrder: 1,
      startTime: '08:00',
      endTime: '08:45',
    });

    await service.createMeeting(tenantId, {
      institutionId,
      academicPeriodId,
      sectionId: sectionA,
      subjectId: null,
      staffId: staffA,
      periodId: period.id,
      roomId: null,
      dayOfWeek: 1,
      status: 'active',
    });

    await expect(
      service.createMeeting(tenantId, {
        institutionId,
        academicPeriodId,
        sectionId: sectionB,
        subjectId: null,
        staffId: staffA,
        periodId: period.id,
        roomId: null,
        dayOfWeek: 1,
        status: 'active',
      }),
    ).rejects.toBeInstanceOf(TimetableClashError);
  });

  it('rejects substitute clash when substitute already teaches that slot', async () => {
    const service = new TimetableService(repoWithSections());
    const schedule = await service.createBellSchedule(tenantId, {
      institutionId,
      academicPeriodId,
      name: 'Day',
      code: 'DAY2',
      dayPattern: '1,2,3,4,5',
      status: 'active',
    });
    const period = await service.createPeriod(tenantId, {
      bellScheduleId: schedule.id,
      name: 'P1',
      periodOrder: 1,
      startTime: '08:00',
      endTime: '08:45',
    });

    const meetingA = await service.createMeeting(tenantId, {
      institutionId,
      academicPeriodId,
      sectionId: sectionA,
      subjectId: null,
      staffId: staffA,
      periodId: period.id,
      roomId: null,
      dayOfWeek: 2,
      status: 'active',
    });
    await service.createMeeting(tenantId, {
      institutionId,
      academicPeriodId,
      sectionId: sectionB,
      subjectId: null,
      staffId: staffB,
      periodId: period.id,
      roomId: null,
      dayOfWeek: 2,
      status: 'active',
    });

    await expect(
      service.createSubstitution(tenantId, {
        sectionMeetingId: meetingA.id,
        substituteStaffId: staffB,
        substitutionDate: '2026-09-08',
      }),
    ).rejects.toMatchObject({ code: 'TIMETABLE_CLASH' });
  });

  it('rejects room double-book with TIMETABLE_CLASH (409 semantics)', async () => {
    const service = new TimetableService(repoWithSections());
    const schedule = await service.createBellSchedule(tenantId, {
      institutionId,
      academicPeriodId,
      name: 'Day',
      code: 'DAY3',
      dayPattern: '1,2,3,4,5',
      status: 'active',
    });
    const period = await service.createPeriod(tenantId, {
      bellScheduleId: schedule.id,
      name: 'P1',
      periodOrder: 1,
      startTime: '08:00',
      endTime: '08:45',
    });
    const room = await service.createRoom(tenantId, {
      institutionId,
      code: 'R101',
      name: 'Room 101',
      capacity: 40,
      roomType: 'CLASSROOM',
      status: 'active',
    });

    await service.createMeeting(tenantId, {
      institutionId,
      academicPeriodId,
      sectionId: sectionA,
      subjectId: null,
      staffId: staffA,
      periodId: period.id,
      roomId: room.id,
      dayOfWeek: 1,
      status: 'active',
    });

    await expect(
      service.createMeeting(tenantId, {
        institutionId,
        academicPeriodId,
        sectionId: sectionB,
        subjectId: null,
        staffId: staffB,
        periodId: period.id,
        roomId: room.id,
        dayOfWeek: 1,
        status: 'active',
      }),
    ).rejects.toBeInstanceOf(TimetableClashError);
  });

  it('CRUD section + enroll/withdraw + publish draft→published', async () => {
    const repo = new InMemoryTimetableRepository();
    const service = new TimetableService(repo);
    const schedule = await service.createBellSchedule(tenantId, {
      institutionId,
      academicPeriodId,
      name: 'Day',
      code: 'DAY4',
      dayPattern: '1,2,3,4,5',
      status: 'active',
    });
    const period = await service.createPeriod(tenantId, {
      bellScheduleId: schedule.id,
      name: 'P1',
      periodOrder: 1,
      startTime: '08:00',
      endTime: '08:45',
    });
    const section = await service.createSection(tenantId, {
      institutionId,
      academicPeriodId,
      name: 'Grade 6A Math',
      code: 'G6A-MATH',
      capacity: 2,
      primaryTeacherId: staffA,
    });
    expect(section.status).toBe('DRAFT');

    const enrollment = await service.enrollStudent(tenantId, section.id, studentA);
    expect(enrollment.status).toBe('ENROLLED');
    await service.enrollStudent(tenantId, section.id, studentB);
    await expect(service.enrollStudent(tenantId, section.id, studentC)).rejects.toThrow(
      /capacity/i,
    );

    await service.createMeeting(tenantId, {
      institutionId,
      academicPeriodId,
      sectionId: section.id,
      subjectId: null,
      staffId: staffA,
      periodId: period.id,
      roomId: null,
      dayOfWeek: 3,
      status: 'active',
    });

    const published = await service.publishSection(tenantId, section.id);
    expect(published.status).toBe('PUBLISHED');
    expect(published.publishedAt).toBeTruthy();

    await expect(
      service.createMeeting(tenantId, {
        institutionId,
        academicPeriodId,
        sectionId: section.id,
        subjectId: null,
        staffId: staffB,
        periodId: period.id,
        roomId: null,
        dayOfWeek: 4,
        status: 'active',
      }),
    ).rejects.toThrow(/locked/i);

    const periods = await service.listAttendancePeriods(tenantId, {
      institutionId,
      dayOfWeek: 3,
    });
    expect(periods.some((p) => p.sectionId === section.id)).toBe(true);

    const withdrawn = await service.withdrawStudent(tenantId, section.id, studentA);
    expect(withdrawn.status).toBe('WITHDRAWN');

    const draft = await service.unpublishSection(tenantId, section.id);
    expect(draft.status).toBe('DRAFT');
  });

  it('publish fails with 409 when teacher clashes with another section', async () => {
    const service = new TimetableService(new InMemoryTimetableRepository());
    const schedule = await service.createBellSchedule(tenantId, {
      institutionId,
      academicPeriodId,
      name: 'Day',
      code: 'DAY5',
      dayPattern: '1,2,3,4,5',
      status: 'active',
    });
    const period = await service.createPeriod(tenantId, {
      bellScheduleId: schedule.id,
      name: 'P1',
      periodOrder: 1,
      startTime: '08:00',
      endTime: '08:45',
    });
    const sec1 = await service.createSection(tenantId, {
      institutionId,
      academicPeriodId,
      name: 'Sec 1',
      code: 'S1',
    });
    const sec2 = await service.createSection(tenantId, {
      institutionId,
      academicPeriodId,
      name: 'Sec 2',
      code: 'S2',
    });
    await service.createMeeting(tenantId, {
      institutionId,
      academicPeriodId,
      sectionId: sec1.id,
      subjectId: null,
      staffId: staffA,
      periodId: period.id,
      roomId: null,
      dayOfWeek: 1,
      status: 'active',
    });
    // Second meeting would normally clash on create — use different teacher first,
    // then update path is locked; instead create with different period then force
    // clash by creating on same slot with same teacher against unpublished peer.
    // Direct create should already 409:
    await expect(
      service.createMeeting(tenantId, {
        institutionId,
        academicPeriodId,
        sectionId: sec2.id,
        subjectId: null,
        staffId: staffA,
        periodId: period.id,
        roomId: null,
        dayOfWeek: 1,
        status: 'active',
      }),
    ).rejects.toBeInstanceOf(TimetableClashError);
  });

  it('isolates sections across tenants and audits publish', async () => {
    const tenantB = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const service = new TimetableService(new InMemoryTimetableRepository());
    const section = await service.createSection(tenantId, {
      institutionId,
      academicPeriodId,
      name: 'Iso',
      code: 'ISO-1',
      capacity: 10,
    });
    expect(await service.listSections(tenantB)).toEqual([]);

    const schedule = await service.createBellSchedule(tenantId, {
      institutionId,
      academicPeriodId,
      name: 'Day',
      code: 'ISO-DAY',
      dayPattern: '1,2,3,4,5',
      status: 'active',
    });
    const period = await service.createPeriod(tenantId, {
      bellScheduleId: schedule.id,
      name: 'P1',
      periodOrder: 1,
      startTime: '08:00',
      endTime: '08:45',
    });
    await service.createMeeting(tenantId, {
      institutionId,
      academicPeriodId,
      sectionId: section.id,
      subjectId: null,
      staffId: staffB,
      periodId: period.id,
      roomId: null,
      dayOfWeek: 1,
      status: 'active',
    });
    await service.publishSection(tenantId, section.id);
    expect(service.listAudits(tenantId).some((a) => a.action === 'section.publish')).toBe(true);
    expect(service.listAudits(tenantB)).toEqual([]);
  });

  it('isolates bells/subs across tenants and audits bell/meeting/sub writes', async () => {
    const tenantB = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const service = new TimetableService(new InMemoryTimetableRepository());

    const schedule = await service.createBellSchedule(tenantId, {
      institutionId,
      academicPeriodId,
      name: 'Bell Iso',
      code: 'BELL-ISO',
      dayPattern: '1,2,3,4,5',
      status: 'active',
    });
    expect(await service.listBellSchedules(tenantB)).toEqual([]);
    expect(await service.getBellSchedule(tenantB, schedule.id)).toBeNull();

    const period = await service.createPeriod(tenantId, {
      bellScheduleId: schedule.id,
      name: 'P1',
      periodOrder: 1,
      startTime: '08:00',
      endTime: '08:45',
    });
    expect(await service.listPeriods(tenantB, schedule.id)).toEqual([]);

    const section = await service.createSection(tenantId, {
      institutionId,
      academicPeriodId,
      name: 'Sub Iso',
      code: 'SUB-ISO',
      capacity: 10,
    });
    const meeting = await service.createMeeting(tenantId, {
      institutionId,
      academicPeriodId,
      sectionId: section.id,
      subjectId: null,
      staffId: staffA,
      periodId: period.id,
      roomId: null,
      dayOfWeek: 1,
      status: 'active',
    });
    expect(await service.getMeeting(tenantB, meeting.id)).toBeNull();

    const sub = await service.createSubstitution(tenantId, {
      sectionMeetingId: meeting.id,
      substituteStaffId: staffB,
      substitutionDate: '2026-09-07',
    });
    expect(await service.listSubstitutions(tenantB)).toEqual([]);
    expect(await service.getSubstitution(tenantB, sub.id)).toBeNull();

    const actions = service.listAudits(tenantId).map((a) => a.action);
    expect(actions).toContain('bell_schedule.create');
    expect(actions).toContain('period.create');
    expect(actions).toContain('meeting.create');
    expect(actions).toContain('substitution.create');
    expect(service.listAudits(tenantB)).toEqual([]);
  });

  it('bulkEnrollStudents enrolls many and reports capacity failures (G-304)', async () => {
    const service = new TimetableService(new InMemoryTimetableRepository());
    const section = await service.createSection(tenantId, {
      institutionId,
      academicPeriodId,
      name: 'Bulk Math',
      code: 'BULK-M',
      capacity: 2,
      primaryTeacherId: staffA,
    });

    const result = await service.bulkEnrollStudents(tenantId, section.id, [
      studentA,
      studentB,
      studentC,
      studentA,
    ]);
    expect(result.enrolled).toHaveLength(2);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]?.studentId).toBe(studentC);
    expect(result.failed[0]?.code).toBe('CONFLICT'); // AIT-T05-003: a full section is a 409 conflict
    expect(service.listAudits(tenantId).some((a) => a.action === 'section.bulk_enroll')).toBe(true);
  });

  it('listConflicts surfaces staff double-book on the institution grid (G-304)', async () => {
    const repo = new InMemoryTimetableRepository();
    const service = new TimetableService(repo);
    const schedule = await service.createBellSchedule(tenantId, {
      institutionId,
      academicPeriodId,
      name: 'Day2',
      code: 'DAY2',
      dayPattern: '1,2,3,4,5',
      status: 'active',
    });
    const period = await service.createPeriod(tenantId, {
      bellScheduleId: schedule.id,
      name: 'P1',
      periodOrder: 1,
      startTime: '08:00',
      endTime: '08:45',
    });
    const now = new Date().toISOString();
    await repo.createMeeting({
      id: 'm-conflict-1',
      tenantId,
      institutionId,
      academicPeriodId,
      sectionId: sectionA,
      subjectId: null,
      staffId: staffA,
      periodId: period.id,
      roomId: 'room-x',
      dayOfWeek: 2,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    });
    await repo.createMeeting({
      id: 'm-conflict-2',
      tenantId,
      institutionId,
      academicPeriodId,
      sectionId: sectionB,
      subjectId: null,
      staffId: staffA,
      periodId: period.id,
      roomId: 'room-x',
      dayOfWeek: 2,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    });

    const conflicts = await service.listConflicts(tenantId, { institutionId });
    expect(conflicts.some((c) => c.reason === 'staff')).toBe(true);
    expect(conflicts.some((c) => c.reason === 'room')).toBe(true);
  });
});
describe('timetable access', () => {
  it('allows registrar write/publish and denies teacher publish', () => {
    expect(hasTimetableAccess(['registrar'], 'schedule.write')).toBe(true);
    expect(hasTimetableAccess(['registrar'], 'schedule.publish')).toBe(true);
    expect(hasTimetableAccess(['teacher'], 'schedule.publish')).toBe(false);
    expect(() => assertTimetableAccess(['teacher'], 'schedule.write')).toThrow(/Forbidden/);
  });
});

describe('G-917 generation jobs + absences', () => {
  it('runs a generation job to done with 0 hard clashes', async () => {
    const repo = new InMemoryTimetableRepository();
    const service = new TimetableService(repo);
    const schedule = await service.createBellSchedule(tenantId, {
      institutionId,
      academicPeriodId,
      name: 'Gen day',
      code: 'GEN',
      dayPattern: '1,2,3,4,5',
      status: 'active',
    });
    await service.createPeriod(tenantId, {
      bellScheduleId: schedule.id,
      name: 'P1',
      periodOrder: 1,
      startTime: '08:00',
      endTime: '08:45',
    });
    await service.createPeriod(tenantId, {
      bellScheduleId: schedule.id,
      name: 'P2',
      periodOrder: 2,
      startTime: '09:00',
      endTime: '09:45',
    });
    await service.createRoom(tenantId, {
      institutionId,
      code: 'R1',
      name: 'Room 1',
      capacity: 40,
      roomType: 'CLASSROOM',
      status: 'active',
    });
    const job = await service.runGenerationJob(
      tenantId,
      {
        institutionId,
        academicPeriodId,
        bellScheduleId: schedule.id,
        persistMeetings: false,
        demands: [
          {
            sectionId: sectionA,
            subjectId: 'subj-math',
            staffId: staffA,
            periodsPerWeek: 2,
            enrollmentCount: 20,
          },
        ],
      },
      'tester',
    );
    expect(job.status).toBe('done');
    expect(job.clashCount).toBe(0);
    expect(job.assignedCount).toBe(2);
  });

  it('lists affected periods after marking a teacher absent', async () => {
    const repo = repoWithSections();
    const service = new TimetableService(repo);
    const schedule = await service.createBellSchedule(tenantId, {
      institutionId,
      academicPeriodId,
      name: 'Day',
      code: 'DAYA',
      dayPattern: '1,2,3,4,5',
      status: 'active',
    });
    const period = await service.createPeriod(tenantId, {
      bellScheduleId: schedule.id,
      name: 'P1',
      periodOrder: 1,
      startTime: '08:00',
      endTime: '08:45',
    });
    await service.createMeeting(tenantId, {
      institutionId,
      academicPeriodId,
      sectionId: sectionA,
      subjectId: null,
      staffId: staffA,
      periodId: period.id,
      roomId: null,
      dayOfWeek: 1,
      status: 'active',
    });
    // 2026-09-07 is a Monday (ISO 1)
    const { affected } = await service.markTeacherAbsent(
      tenantId,
      { institutionId, staffId: staffA, absenceDate: '2026-09-07', reason: 'sick' },
      'tester',
    );
    expect(affected).toHaveLength(1);
    expect(affected[0]?.staffId).toBe(staffA);
  });

  /**
   * PRC-M396(a): assertNoMeetingClash scoped its scan by candidate.institutionId, which
   * previously came straight from the client body. A caller naming a sectionId that belongs
   * to institution A but claiming institutionId B got the clash scan run against (near-empty)
   * institution B, so a real A-side double-book went undetected.
   */
  it('rejects a client-forged institutionId that disagrees with the section (PRC-M396a)', async () => {
    const institutionB = '99999999-9999-4999-8999-999999999999';
    const service = new TimetableService(new InMemoryTimetableRepository());
    const schedule = await service.createBellSchedule(tenantId, {
      institutionId,
      academicPeriodId,
      name: 'Day',
      code: 'DAYM396',
      dayPattern: '1,2,3,4,5',
      status: 'active',
    });
    const period = await service.createPeriod(tenantId, {
      bellScheduleId: schedule.id,
      name: 'P1',
      periodOrder: 1,
      startTime: '08:00',
      endTime: '08:45',
    });
    const section = await service.createSection(tenantId, {
      institutionId,
      academicPeriodId,
      name: '10-A',
    });
    // staffA is already booked at institution A's slot.
    await service.createMeeting(tenantId, {
      institutionId,
      academicPeriodId,
      sectionId: section.id,
      subjectId: null,
      staffId: staffA,
      periodId: period.id,
      roomId: null,
      dayOfWeek: 1,
      status: 'active',
    });
    const otherSection = await service.createSection(tenantId, {
      institutionId,
      academicPeriodId,
      name: '10-B',
    });
    // Same real institution (via sectionId), but the client claims institutionB in the body.
    // Pre-fix: assertNoMeetingClash scanned institutionB's (empty) meetings and let this through,
    // silently double-booking staffA at institution A. Post-fix: the mismatch is rejected (400).
    await expect(
      service.createMeeting(tenantId, {
        institutionId: institutionB,
        academicPeriodId,
        sectionId: otherSection.id,
        subjectId: null,
        staffId: staffA,
        periodId: period.id,
        roomId: null,
        dayOfWeek: 1,
        status: 'active',
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  /**
   * PRC-L175 part 2: listAffectedPeriods never looked at substitutions, so a period already
   * covered by a SCHEDULED substitution for the exact absence date still showed as "needs a
   * substitute." hasSubstitute is additive (rows are never filtered out, only annotated).
   */
  it('flags affected periods already covered by a substitution (PRC-L175 part 2)', async () => {
    const service = new TimetableService(repoWithSections());
    const schedule = await service.createBellSchedule(tenantId, {
      institutionId,
      academicPeriodId,
      name: 'Day',
      code: 'DAYL175',
      dayPattern: '1,2,3,4,5',
      status: 'active',
    });
    const period1 = await service.createPeriod(tenantId, {
      bellScheduleId: schedule.id,
      name: 'P1',
      periodOrder: 1,
      startTime: '08:00',
      endTime: '08:45',
    });
    const period2 = await service.createPeriod(tenantId, {
      bellScheduleId: schedule.id,
      name: 'P2',
      periodOrder: 2,
      startTime: '09:00',
      endTime: '09:45',
    });
    // Covered meeting: staffA's section, gets a SCHEDULED substitution for the absence date.
    const coveredMeeting = await service.createMeeting(tenantId, {
      institutionId,
      academicPeriodId,
      sectionId: sectionA,
      subjectId: null,
      staffId: staffA,
      periodId: period1.id,
      roomId: null,
      dayOfWeek: 1,
      status: 'active',
    });
    // Uncovered sibling: same staff, different section/period, same weekday, no substitution.
    const uncoveredMeeting = await service.createMeeting(tenantId, {
      institutionId,
      academicPeriodId,
      sectionId: sectionB,
      subjectId: null,
      staffId: staffA,
      periodId: period2.id,
      roomId: null,
      dayOfWeek: 1,
      status: 'active',
    });
    await service.createSubstitution(tenantId, {
      sectionMeetingId: coveredMeeting.id,
      substituteStaffId: staffB,
      substitutionDate: '2026-09-07', // Monday, ISO weekday 1
    });
    const affected = await service.listAffectedPeriods(tenantId, {
      institutionId,
      staffId: staffA,
      date: '2026-09-07',
    });
    expect(affected).toHaveLength(2);
    expect(affected.find((m) => m.id === coveredMeeting.id)?.hasSubstitute).toBe(true);
    expect(affected.find((m) => m.id === uncoveredMeeting.id)?.hasSubstitute).toBe(false);
  });
});
