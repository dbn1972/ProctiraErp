/**
 * @vitest-environment node
 *
 * PRC-L260 (topic 12): bell schedule day patterns are ISO weekdays 1-7 (each once), and bell
 * periods need 24-hour HH:MM times with the end after the start. Bad input is refused before
 * the gateway call.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const createBellSchedule = vi.fn();
const createPeriod = vi.fn();
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/api/timetable', () => ({
  createBellSchedule: (...a: unknown[]) => createBellSchedule(...a),
  createPeriod: (...a: unknown[]) => createPeriod(...a),
}));

import { createBellScheduleAction, createPeriodAction } from './timetable-actions';

const INSTITUTION = '11111111-1111-4111-8111-111111111111';
const ACADEMIC_PERIOD = '22222222-2222-4222-8222-222222222222';
const BELL = '33333333-3333-4333-8333-333333333333';

describe('PRC-L260 bell schedule and period validation', () => {
  afterEach(() => {
    createBellSchedule.mockReset();
    createPeriod.mockReset();
  });

  it.each(['1,2,3,4,8', 'mon-fri', '1,1,2', '1,,2', '0'])(
    'refuses day pattern %s',
    async (dayPattern) => {
      const res = await createBellScheduleAction({
        institutionId: INSTITUTION,
        academicPeriodId: ACADEMIC_PERIOD,
        name: 'Regular',
        dayPattern,
      });
      expect(res.ok).toBe(false);
      expect(createBellSchedule).not.toHaveBeenCalled();
    },
  );

  it('accepts a Monday-to-Saturday pattern', async () => {
    createBellSchedule.mockResolvedValue({ id: 'bell-1' });
    const res = await createBellScheduleAction({
      institutionId: INSTITUTION,
      academicPeriodId: ACADEMIC_PERIOD,
      name: 'Saturday school',
      dayPattern: '1,2,3,4,5,6',
    });
    expect(res).toEqual({ ok: true, id: 'bell-1' });
  });

  it.each([
    ['8:00', '08:45', 'Use 24-hour time HH:MM'],
    ['08:00', '24:00', 'Use 24-hour time HH:MM'],
    ['09:00', '08:45', 'End time must be after start time'],
    ['09:00', '09:00', 'End time must be after start time'],
  ])('refuses a period %s-%s', async (startTime, endTime, message) => {
    const res = await createPeriodAction({
      bellScheduleId: BELL,
      academicPeriodId: ACADEMIC_PERIOD,
      name: 'Period 1',
      periodOrder: 1,
      startTime,
      endTime,
    });
    expect(res).toMatchObject({ ok: false, error: message });
    expect(createPeriod).not.toHaveBeenCalled();
  });

  it('creates a valid period', async () => {
    createPeriod.mockResolvedValue({ id: 'p-1' });
    const res = await createPeriodAction({
      bellScheduleId: BELL,
      academicPeriodId: ACADEMIC_PERIOD,
      name: 'Period 1',
      periodOrder: 1,
      startTime: '08:00',
      endTime: '08:45',
    });
    expect(res).toEqual({ ok: true, id: 'p-1' });
    expect(createPeriod).toHaveBeenCalledWith(BELL, {
      name: 'Period 1',
      periodOrder: 1,
      startTime: '08:00',
      endTime: '08:45',
    });
  });
});
