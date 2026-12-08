import { describe, expect, it } from 'vitest';

import {
  attendanceDayCredit,
  attendanceDayRollupSql,
  attendanceMarkCredit,
  attendanceRateFromMarks,
  attendanceRatePercent,
} from './attendance-rate.js';

describe('topic 12 attendance-rate formula (PRC-M008)', () => {
  it('credits PRESENT and LATE fully, EARLY_DEPARTURE half, ABSENT zero, EXCUSED not at all', () => {
    expect(attendanceMarkCredit('PRESENT')).toBe(1);
    expect(attendanceMarkCredit('late')).toBe(1);
    expect(attendanceMarkCredit('EARLY_DEPARTURE')).toBe(0.5);
    expect(attendanceMarkCredit('ABSENT')).toBe(0);
    expect(attendanceMarkCredit('EXCUSED')).toBeNull();
  });

  it('averages the non-excused marks of one day and drops all-excused days', () => {
    expect(attendanceDayCredit(['PRESENT', 'ABSENT'])).toBe(0.5);
    expect(attendanceDayCredit(['EXCUSED', 'LATE'])).toBe(1);
    expect(attendanceDayCredit(['EXCUSED'])).toBeNull();
    expect(attendanceDayCredit([])).toBeNull();
  });

  it('counts each student-day once and leaves excused days out of the denominator', () => {
    const rate = attendanceRateFromMarks([
      // student a, day 1: three period marks still count as one day
      { studentId: 'a', date: '2026-11-02', status: 'PRESENT' },
      { studentId: 'a', date: '2026-11-02', status: 'PRESENT' },
      { studentId: 'a', date: '2026-11-02', status: 'LATE' },
      // student a, day 2: absent
      { studentId: 'a', date: '2026-11-03', status: 'ABSENT' },
      // student a, day 3: excused, not counted
      { studentId: 'a', date: '2026-11-04', status: 'EXCUSED' },
      // student b, day 1: late = attended
      { studentId: 'b', date: '2026-11-02', status: 'LATE' },
    ]);
    // 2 attended days of 3 counted days.
    expect(rate).toBe(66.67);
  });

  it('returns null when nothing counts', () => {
    expect(attendanceRatePercent({ attendedDays: 0, countedDays: 0 })).toBeNull();
    expect(
      attendanceRateFromMarks([{ studentId: 'a', date: '2026-11-02', status: 'EXCUSED' }]),
    ).toBeNull();
  });

  it('builds the same rule in SQL, grouped by the requested keys', () => {
    const sql = attendanceDayRollupSql('SELECT * FROM student_attendance', ['institution_id']);
    expect(sql).toContain("WHEN 'EXCUSED' THEN NULL");
    expect(sql).toContain('GROUP BY s.institution_id, s.student_id, s.date');
    expect(sql).toContain('GROUP BY d.institution_id');
    expect(sql).toContain('COUNT(d.day_credit)::int AS counted_days');
  });
});
