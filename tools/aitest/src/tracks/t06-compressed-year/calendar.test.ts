import { describe, expect, it } from 'vitest';
import {
  addDays,
  buildYear,
  daysBetween,
  hashSeed,
  isLeapYear,
  isValidCalendarDate,
  istDate,
  istInstant,
  markFor,
  nonSchoolDates,
  parseYearLabel,
  schoolDaysIn,
  weekday,
} from './calendar.js';

describe('calendar helpers', () => {
  it('knows leap years and real dates', () => {
    expect([2028, 2000, 2024].map(isLeapYear)).toEqual([true, true, true]);
    expect([2027, 1900, 2100].map(isLeapYear)).toEqual([false, false, false]);
    expect(isValidCalendarDate('2028-02-29')).toBe(true);
    expect(isValidCalendarDate('2027-02-29')).toBe(false);
    expect(isValidCalendarDate('2028-02-30')).toBe(false);
    expect(isValidCalendarDate('2028-2-3')).toBe(false);
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2027-02-28', 1)).toBe('2027-03-01');
    expect(daysBetween('2027-04-01', '2028-03-31')).toBe(365);
    expect(weekday('2028-02-29')).toBe(2);
  });

  it('converts IST boundaries', () => {
    // 18:45 UTC is 00:15 IST on the next calendar day; 18:15 UTC is still the same IST day.
    expect(istDate(new Date('2027-03-31T18:45:00Z'))).toBe('2027-04-01');
    expect(istDate(new Date('2027-03-31T18:15:00Z'))).toBe('2027-03-31');
    expect(istDate(Date.parse('2028-02-28T18:30:00Z'))).toBe('2028-02-29');
    expect(istInstant('2027-04-01', 0, 15).toISOString()).toBe('2027-03-31T18:45:00.000Z');
    expect(istInstant('2028-02-29', 23, 59).toISOString()).toBe('2028-02-29T18:29:00.000Z');
  });

  it('rejects malformed year labels', () => {
    expect(parseYearLabel('2027-28')).toBe(2027);
    expect(() => parseYearLabel('2027-29')).toThrow();
    expect(() => parseYearLabel('27-28')).toThrow();
  });
});

describe('buildYear 2027-28', () => {
  const plan = buildYear('2027-28');

  it('spans April to March and contains the leap day as a school day', () => {
    expect(plan.startDate).toBe('2027-04-01');
    expect(plan.endDate).toBe('2028-03-31');
    expect(plan.previousEndDate).toBe('2027-03-31');
    expect(plan.next).toMatchObject({
      label: '2028-29',
      startDate: '2028-04-01',
      endDate: '2029-03-31',
    });
    expect(plan.leapDay).toBe('2028-02-29');
    expect(plan.schoolDays).toContain('2028-02-29');
    expect(plan.months.map((m) => m.ym)).toEqual([
      '2027-04',
      '2027-05',
      '2027-06',
      '2027-07',
      '2027-08',
      '2027-09',
      '2027-10',
      '2027-11',
      '2027-12',
      '2028-01',
      '2028-02',
      '2028-03',
    ]);
    expect(plan.months[10]).toEqual({ ym: '2028-02', first: '2028-02-01', last: '2028-02-29' });
    expect(plan.terms.map((t) => [t.startDate, t.endDate])).toEqual([
      ['2027-04-01', '2027-09-30'],
      ['2027-10-01', '2028-03-31'],
    ]);
  });

  it('keeps holidays, breaks and weekends out of the school days', () => {
    const closed = nonSchoolDates(plan.events);
    expect(plan.schoolDays.every((d) => !closed.has(d) && weekday(d) >= 1 && weekday(d) <= 5)).toBe(
      true,
    );
    expect(plan.schoolDays).not.toContain('2028-01-26');
    expect(plan.weekdayNonSchoolDays).toContain('2028-01-26');
    expect(plan.weekdayNonSchoolDays).toContain('2027-05-17');
    expect(plan.weekdayNonSchoolDays.every((d) => closed.has(d))).toBe(true);
    // Exam windows are school days.
    expect(plan.schoolDays).toContain('2027-09-13');
    expect(schoolDaysIn(plan, '2028-02-01', '2028-02-29')).toHaveLength(21);
    expect(schoolDaysIn(plan, '2027-06-01', '2027-06-30')).toHaveLength(0);
  });

  it('puts the last instalment on 29 February', () => {
    expect(plan.instalments.map((i) => i.dueDate)).toEqual([
      '2027-04-10',
      '2027-07-10',
      '2027-10-10',
      '2028-02-29',
    ]);
    expect(plan.instalments.map((i) => i.dueOffsetDays)).toEqual([9, 100, 192, 334]);
    for (const i of plan.instalments)
      expect(addDays(plan.startDate, i.dueOffsetDays)).toBe(i.dueDate);
  });

  it('schedules exams inside their windows, the annual one on the leap day', () => {
    const [half, annual] = plan.exams;
    expect(half!.sessionDates).toEqual(['2027-09-13', '2027-09-14']);
    expect(annual!.sessionDates).toEqual(['2028-02-21', '2028-02-29', '2028-03-03']);
    for (const e of plan.exams) {
      expect(daysBetween(e.createOn, e.startDate)).toBeGreaterThanOrEqual(7);
      expect(e.sessionDates.every((d) => d >= e.startDate && d <= e.endDate)).toBe(true);
      expect(e.publishOn > e.endDate).toBe(true);
    }
  });
});

describe('buildYear without a leap day', () => {
  it('ends February on the 28th', () => {
    const plan = buildYear('2028-29');
    expect(plan.leapDay).toBeNull();
    expect(plan.instalments.at(-1)!.dueDate).toBe('2029-02-28');
    expect(plan.months[10]!.last).toBe('2029-02-28');
    expect(plan.exams[1]!.sessionDates).toHaveLength(2);
  });
});

describe('deterministic marks', () => {
  it('repeats for the same student and day and is mostly present', () => {
    expect(markFor('s1', '2027-04-01')).toBe(markFor('s1', '2027-04-01'));
    expect(hashSeed('a')).not.toBe(hashSeed('b'));
    const plan = buildYear('2027-28');
    const marks = plan.schoolDays.map((d) => markFor('student-x', d));
    const present = marks.filter((m) => m === 'PRESENT').length / marks.length;
    expect(present).toBeGreaterThan(0.75);
    expect(new Set(marks).size).toBeGreaterThanOrEqual(3);
  });
});
