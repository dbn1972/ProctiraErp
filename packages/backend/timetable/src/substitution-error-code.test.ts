/**
 * #805 M5: a substitution on an inactive or cancelled meeting is refused with
 * the distinct code MEETING_NOT_ACTIVE (still 400, same message), so the web
 * action matches the code rather than the gateway's wording (UATENV-D37).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { AppError } from '@proctira/common';
import { InMemoryTimetableOpsStore } from './generation-store.js';
import { InMemoryTimetableRepository } from './in-memory-repository.js';
import { TimetableService } from './timetable-service.js';

const tenantId = '11111111-1111-4111-8111-111111111111';
const institutionId = '22222222-2222-4222-8222-222222222222';
const academicPeriodId = '33333333-3333-4333-8333-333333333333';
const staffA = '55555555-5555-4555-8555-555555555555';
const staffB = '66666666-6666-4666-8666-666666666666';
const sectionA = '77777777-7777-4777-8777-777777777777';
// 2026-09-07 is a Monday (ISO weekday 1).
const MONDAY = '2026-09-07';

let service: TimetableService;
let periodId: string;

async function meetingWithStatus(status: 'active' | 'inactive' | 'cancelled') {
  const meeting = await service.createMeeting(tenantId, {
    institutionId,
    academicPeriodId,
    sectionId: sectionA,
    subjectId: null,
    staffId: staffA,
    periodId,
    roomId: null,
    dayOfWeek: 1,
    status,
  });
  return meeting.id;
}

beforeEach(async () => {
  const repo = new InMemoryTimetableRepository();
  repo.seedSection({ id: sectionA, tenantId, institutionId, academicPeriodId });
  service = new TimetableService(repo, new InMemoryTimetableOpsStore());
  const schedule = await service.createBellSchedule(tenantId, {
    institutionId,
    academicPeriodId,
    name: 'Day',
    code: 'DAY',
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
  periodId = period.id;
});

describe('substitution refusal code (#805 M5)', () => {
  it.each(['inactive', 'cancelled'] as const)(
    'a %s meeting is refused with MEETING_NOT_ACTIVE (400)',
    async (status) => {
      const sectionMeetingId = await meetingWithStatus(status);
      const error = await service
        .createSubstitution(tenantId, {
          sectionMeetingId,
          substituteStaffId: staffB,
          substitutionDate: MONDAY,
        })
        .then(
          () => null,
          (err: unknown) => err,
        );
      expect(error).toBeInstanceOf(AppError);
      expect(error).toMatchObject({
        code: 'MEETING_NOT_ACTIVE',
        statusCode: 400,
        message: 'Cannot substitute an inactive or cancelled meeting',
      });
      // The route's sendDomainError replies with toJSON(): the body carries the code.
      expect((error as AppError).toJSON()).toEqual({
        code: 'MEETING_NOT_ACTIVE',
        message: 'Cannot substitute an inactive or cancelled meeting',
        statusCode: 400,
      });
    },
  );

  it('an active meeting still takes a substitute', async () => {
    const sectionMeetingId = await meetingWithStatus('active');
    await expect(
      service.createSubstitution(tenantId, {
        sectionMeetingId,
        substituteStaffId: staffB,
        substitutionDate: MONDAY,
      }),
    ).resolves.toMatchObject({ sectionMeetingId });
  });
});
