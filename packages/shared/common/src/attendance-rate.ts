/**
 * Topic 12 (owner decision, Option A, 2026-10-27): the one attendance-rate formula.
 * PRC-M008 / PRC-L275 / PRC-M465 / PRC-M534 use this module; the rule is written up in
 * docs/requirements/ATTENDANCE_CALENDAR_RULES.md.
 *
 * - Day level: a student-day counts once, however many marks (periods, subjects) it has.
 * - Mark credit: PRESENT and LATE count as attended (1), EARLY_DEPARTURE is present-partial
 *   (0.5, G-919), ABSENT and any other recorded status count 0.
 * - EXCUSED is left out of the denominator. A day whose marks are all EXCUSED is not counted.
 * - The day's credit is the mean credit of its non-excused marks.
 * - Rate = sum of day credits / counted days × 100, rounded to two decimals; null when no
 *   day counts.
 *
 * Browser-safe (no Node imports): apps/web uses the same helpers.
 */

/** Credit of one non-excused mark; null for EXCUSED (left out of the denominator). */
export function attendanceMarkCredit(status: string): number | null {
  switch (status.trim().toUpperCase()) {
    case 'EXCUSED':
      return null;
    case 'PRESENT':
    case 'LATE':
      return 1;
    case 'EARLY_DEPARTURE':
      return 0.5;
    default:
      return 0;
  }
}

/** Credit of one student-day from its marks; null when the day does not count. */
export function attendanceDayCredit(statuses: readonly string[]): number | null {
  let sum = 0;
  let counted = 0;
  for (const status of statuses) {
    const credit = attendanceMarkCredit(status);
    if (credit === null) continue;
    sum += credit;
    counted += 1;
  }
  return counted === 0 ? null : sum / counted;
}

export interface AttendanceDayTotals {
  /** Sum of day credits. */
  attendedDays: number;
  /** Student-days that count (at least one non-excused mark). */
  countedDays: number;
}

/** Rate in percent (two decimals) from day totals; null when no day counts. */
export function attendanceRatePercent(totals: AttendanceDayTotals): number | null {
  if (!(totals.countedDays > 0)) return null;
  return Math.round((totals.attendedDays / totals.countedDays) * 10000) / 100;
}

export interface AttendanceMark {
  studentId: string;
  /** Calendar date `YYYY-MM-DD`. */
  date: string;
  status: string;
}

/** Day totals from raw marks (in-memory paths). */
export function attendanceDayTotals(marks: Iterable<AttendanceMark>): AttendanceDayTotals {
  const days = new Map<string, string[]>();
  for (const mark of marks) {
    const key = `${mark.studentId}\u0000${mark.date}`;
    const statuses = days.get(key) ?? [];
    statuses.push(mark.status);
    days.set(key, statuses);
  }
  let attendedDays = 0;
  let countedDays = 0;
  for (const statuses of days.values()) {
    const credit = attendanceDayCredit(statuses);
    if (credit === null) continue;
    attendedDays += credit;
    countedDays += 1;
  }
  return { attendedDays, countedDays };
}

/** Rate in percent from raw marks. */
export function attendanceRateFromMarks(marks: Iterable<AttendanceMark>): number | null {
  return attendanceRatePercent(attendanceDayTotals(marks));
}

/**
 * SQL credit of one mark (`NULL` for EXCUSED), same rule as {@link attendanceMarkCredit}.
 * `statusColumn` must be a trusted column reference, never user input.
 */
export function attendanceMarkCreditSql(statusColumn: string): string {
  return `CASE UPPER(${statusColumn})
            WHEN 'EXCUSED' THEN NULL
            WHEN 'PRESENT' THEN 1.0
            WHEN 'LATE' THEN 1.0
            WHEN 'EARLY_DEPARTURE' THEN 0.5
            ELSE 0.0
          END`;
}

/**
 * Day-level rollup in SQL. `source` is a trusted sub-select (or table) exposing `student_id`,
 * `date`, `status` and every column in `groupBy`; callers bind their own parameters inside it.
 * Returns rows with the `groupBy` columns plus `attended_days` (float) and `counted_days` (int).
 * Feed those to {@link attendanceRatePercent}.
 */
export function attendanceDayRollupSql(source: string, groupBy: readonly string[] = []): string {
  const keys = groupBy.map((column) => `d.${column}`);
  const dayKeys = groupBy.map((column) => `s.${column}`);
  return `SELECT ${[...keys, ''].join(', ')}
         COALESCE(SUM(d.day_credit), 0)::float AS attended_days,
         COUNT(d.day_credit)::int AS counted_days
    FROM (
      SELECT ${[...dayKeys, ''].join(', ')}
             AVG(${attendanceMarkCreditSql('s.status')}) AS day_credit
        FROM (${source}) s
       GROUP BY ${[...dayKeys, 's.student_id', 's.date'].join(', ')}
    ) d
   ${keys.length > 0 ? `GROUP BY ${keys.join(', ')}` : ''}`;
}
