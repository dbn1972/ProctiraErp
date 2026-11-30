/**
 * AIT-T06-009 — TimetableClashError is an AppError, so a consumer outside the
 * timetable routes (the year-rollover route's sendError) answers 409 with the
 * conflicts instead of rethrowing it as a 500.
 */
import { AppError } from '@proctira/common';
import { describe, expect, it } from 'vitest';
import type { ClashConflict } from './clash-helper.js';
import { isTimetableClashError, TimetableClashError } from './timetable-errors.js';

describe('TimetableClashError (AIT-T06-009)', () => {
  const conflicts = [
    { reason: 'staff', meetingId: 'm1', sectionId: 's1' },
  ] as unknown as ClashConflict[];

  it('is a 409 AppError with code TIMETABLE_CLASH', () => {
    const error = new TimetableClashError(
      'Cloned timetable clash on day 1 period p1 (staff)',
      conflicts,
    );
    expect(error).toBeInstanceOf(AppError);
    expect(error).toBeInstanceOf(TimetableClashError);
    expect(error.statusCode).toBe(409);
    expect(error.code).toBe('TIMETABLE_CLASH');
    expect(isTimetableClashError(error)).toBe(true);
  });

  it('keeps the conflicts and the plain message in toJSON', () => {
    const error = new TimetableClashError(
      'Cloned timetable clash on day 1 period p1 (staff)',
      conflicts,
    );
    expect(error.toJSON()).toEqual({
      code: 'TIMETABLE_CLASH',
      message: 'Cloned timetable clash on day 1 period p1 (staff)',
      statusCode: 409,
      conflicts,
    });
  });
});
