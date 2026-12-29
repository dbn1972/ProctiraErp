import { describe, expect, it } from 'vitest';
import { istInstant } from './calendar.js';
import { gradeFor, scoreFor } from './phases/exams.js';
import {
  diffAttendance,
  equalParts,
  expectedDues,
  overdueAtIst,
  tallyAttendance,
} from './recompute.js';

const day = (studentId: string, date: string, status: string) => ({ studentId, date, status });
describe('tallyAttendance', () => {
  it('follows the topic 12 rule (#852): late counts, early departure counts half, EXCUSED out', () => {
    const t = tallyAttendance(
      ['PRESENT', 'PRESENT', 'ABSENT', 'LATE', 'EARLY_DEPARTURE', 'EXCUSED'].map((s, i) =>
        day(`s${i}`, '2026-06-01', s),
      ),
    );
    expect(t).toMatchObject({
      total: 6,
      present: 2,
      absent: 1,
      late: 1,
      earlyDeparture: 1,
      excused: 1,
    });
    expect(t.attendancePercentage).toBe(70); // (2 + 1 + 0.5) / 5 counted days
    expect(t.absencePercentage).toBe(16.67); // ABSENT marks / all marks
    expect(tallyAttendance([]).attendancePercentage).toBe(0);
  });
  it('leaves an EXCUSED day out of the denominator (#852)', () => {
    const t = tallyAttendance([
      day('s', '2026-06-01', 'PRESENT'),
      day('s', '2026-06-02', 'EXCUSED'),
      day('s', '2026-06-03', 'ABSENT'),
    ]);
    expect(t.total).toBe(3);
    expect(t.attendancePercentage).toBe(50); // 1 of 2 counted days
    expect(tallyAttendance([day('s', '2026-06-02', 'EXCUSED')]).attendancePercentage).toBe(0);
  });
  it('counts a student-day once however many marks it has (#852)', () => {
    const t = tallyAttendance([
      day('s', '2026-06-01', 'PRESENT'),
      day('s', '2026-06-01', 'ABSENT'),
      day('s', '2026-06-01', 'EXCUSED'),
      day('s', '2026-06-02', 'PRESENT'),
    ]);
    expect(t.total).toBe(4);
    expect(t.attendancePercentage).toBe(75); // (0.5 + 1) / 2 days
  });

  it('diffs a report field by field', () => {
    const want = tallyAttendance([
      day('a', '2026-06-01', 'PRESENT'),
      day('b', '2026-06-01', 'ABSENT'),
    ]);
    const api = {
      totalRecords: 2,
      presentCount: 1,
      absentCount: 1,
      excusedCount: 0,
      lateCount: 0,
      earlyDepartureCount: 0,
      attendancePercentage: 50,
      absencePercentage: 50,
    };
    expect(diffAttendance(api, want)).toBe('');
    expect(diffAttendance({ ...api, totalRecords: 3 }, want)).toBe('totalRecords 3 != 2');
  });
});

describe('fee dues', () => {
  const inst = equalParts(4_800_000, 4).map((amountCents, i) => ({
    amountCents,
    dueDate: ['2027-04-10', '2027-07-10', '2027-10-10', '2028-02-29'][i]!,
  }));
  const inv = (id: string, status = 'open') => ({
    id,
    studentId: id,
    classId: 'c',
    amountCents: 4_800_000,
    status,
  });

  it('treats a due date as payable for the whole IST day', () => {
    expect(overdueAtIst('2027-04-10', istInstant('2027-04-10', 6, 0))).toBe(false);
    expect(overdueAtIst('2027-04-10', istInstant('2027-04-10', 23, 59))).toBe(false);
    expect(overdueAtIst('2027-04-10', istInstant('2027-04-11', 0, 1))).toBe(true);
  });

  it('counts only instalments already past due as overdue', () => {
    const asOf = istInstant('2027-04-30', 23, 55);
    const d = expectedDues(
      [inv('early'), inv('ontime'), inv('none')],
      [
        { invoiceId: 'early', amountCents: 4_800_000, paidAt: istInstant('2027-04-06', 11) },
        { invoiceId: 'ontime', amountCents: 1_200_000, paidAt: istInstant('2027-04-10', 11) },
      ],
      inst,
      asOf,
    );
    expect(d.openCount).toBe(2);
    expect(d.openCents).toBe(3_600_000 + 4_800_000);
    expect(d.overdueCount).toBe(1);
    expect(d.overdueCents).toBe(1_200_000);
  });

  it('ignores payments made after the report instant and leap-day instalments before 1 March', () => {
    const d = expectedDues(
      [inv('a', 'paid')],
      [{ invoiceId: 'a', amountCents: 4_800_000, paidAt: istInstant('2028-03-05', 11) }],
      inst,
      istInstant('2028-02-29', 23, 0),
    );
    expect(d.openCents).toBe(4_800_000);
    expect(d.overdueCents).toBe(3_600_000);
    const after = expectedDues([inv('a')], [], inst, istInstant('2028-03-01', 0, 5));
    expect(after.overdueCents).toBe(4_800_000);
  });

  it('skips void invoices and splits faces exactly', () => {
    expect(expectedDues([inv('v', 'void')], [], inst, new Date('2029-01-01')).openCount).toBe(0);
    expect(equalParts(10, 3)).toEqual([4, 3, 3]);
    expect(equalParts(4_800_000, 4).reduce((a, b) => a + b, 0)).toBe(4_800_000);
  });
});

describe('exam expectations', () => {
  it('grades by the scheme and scores deterministically', () => {
    expect([100, 80, 79, 60, 59, 40, 39, 0].map(gradeFor)).toEqual([
      'A',
      'A',
      'B',
      'B',
      'C',
      'C',
      'F',
      'F',
    ]);
    const s = scoreFor('annual', 'stu', 'M');
    expect(s).toBe(scoreFor('annual', 'stu', 'M'));
    expect(s).toBeGreaterThanOrEqual(20);
    expect(s).toBeLessThan(100);
  });
});
