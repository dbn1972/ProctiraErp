/**
 * PRC-M534 (failing-first): the attendance percentage is computed in SQL over the student's
 * full active academic period, not an app-side slice of the last 30 `student_attendance` rows,
 * and it follows the topic 12 rule (owner decision, 2026-10-27): day level, PRESENT/LATE
 * attended, EARLY_DEPARTURE 0.5, EXCUSED left out of the denominator.
 *
 * History: before topic 12 the formula counted EXCUSED in the denominator but not the
 * numerator (10 present / 5 excused / 5 absent = 50%). That was the open part of this finding.
 */
import { describe, expect, it } from 'vitest';

import { summariseAttendance, type AttendanceDay } from './academic-visibility.js';
import { PgAcademicVisibilityStore } from './pg-academic-visibility-store.js';

const TENANT_A = '00000000-0000-4000-8000-000000000001';
const STUDENT_ID = '00000000-0000-4000-8000-000000000099';

describe('summariseAttendance excused handling (PRC-M534)', () => {
  it('a 10 present / 5 excused / 5 absent mix is 66.67%: excused days leave the denominator', () => {
    const days: AttendanceDay[] = [
      ...Array.from({ length: 10 }, (_, i) => ({
        date: `2026-01-${String(i + 1).padStart(2, '0')}`,
        status: 'PRESENT',
        classId: null,
        comment: null,
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        date: `2026-02-${String(i + 1).padStart(2, '0')}`,
        status: 'EXCUSED',
        classId: null,
        comment: null,
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        date: `2026-03-${String(i + 1).padStart(2, '0')}`,
        status: 'ABSENT',
        classId: null,
        comment: null,
      })),
    ];
    const summary = summariseAttendance(days);
    expect(summary.present).toBe(10);
    expect(summary.excused).toBe(5);
    expect(summary.absent).toBe(5);
    // 10 attended / 15 counted days. The pre-topic-12 rule gave 10 / 20 = 50%.
    expect(summary.percentage).toBe(66.67);
  });

  it('counts a day with two marks once', () => {
    const summary = summariseAttendance([
      { date: '2026-01-05', status: 'PRESENT', classId: 'c1', comment: null },
      { date: '2026-01-05', status: 'ABSENT', classId: 'c2', comment: null },
      { date: '2026-01-06', status: 'LATE', classId: 'c1', comment: null },
    ]);
    // (0.5 + 1) / 2 days; per-row counting gave 2 / 3.
    expect(summary.percentage).toBe(75);
  });
});

describe('PgAcademicVisibilityStore.getAttendance — full-period SQL aggregate (PRC-M534)', () => {
  const PERIOD_START = '2026-01-01';
  const PERIOD_END = '2026-06-30';

  function fakePool() {
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    const pool = {
      query: async (sql: string, values: unknown[] = []) => {
        calls.push({ sql, values });
        if (/FROM enrollments/.test(sql)) {
          return { rows: [{ start_date: PERIOD_START, end_date: PERIOD_END }] };
        }
        if (/day_credit/.test(sql)) {
          // 45 attended days of 55 counted (the 5 excused days are not counted).
          return { rows: [{ attended_days: 45, counted_days: 55 }] };
        }
        if (/COUNT\(\*\) FILTER/.test(sql)) {
          // 40 PRESENT, 10 ABSENT, 5 LATE, 5 EXCUSED spanning the full period — a count a
          // last-30-rows slice could never reproduce (60 total rows > 30).
          return {
            rows: [
              {
                present_count: '40',
                absent_count: '10',
                late_count: '5',
                excused_count: '5',
                early_departure_count: '0',
                total_count: '60',
              },
            ],
          };
        }
        if (/FROM student_attendance/.test(sql)) {
          // The separate bounded display-list query — unrelated to the percentage calculation.
          return {
            rows: [{ date: '2026-06-30', status: 'PRESENT', class_id: null, comment: null }],
          };
        }
        return { rows: [] };
      },
    };
    return { pool, calls };
  }

  it('the count and rate queries cover the full period and are not LIMIT 30-bounded', async () => {
    const { pool, calls } = fakePool();
    const store = new PgAcademicVisibilityStore(pool as never);
    await store.getAttendance(TENANT_A, STUDENT_ID);

    for (const pattern of [/COUNT\(\*\) FILTER/, /day_credit/]) {
      const call = calls.find((c) => pattern.test(c.sql));
      expect(call).toBeDefined();
      expect(call!.sql).not.toMatch(/LIMIT 30/);
      expect(call!.sql).toMatch(/date >= \$3::date/);
      expect(call!.sql).toMatch(/date <= \$4::date/);
      expect(call!.values).toEqual([TENANT_A, STUDENT_ID, PERIOD_START, PERIOD_END]);
    }
  });

  it('takes the percentage from the topic 12 day-level rate, not the raw counts', async () => {
    const { pool, calls } = fakePool();
    const store = new PgAcademicVisibilityStore(pool as never);
    const result = await store.getAttendance(TENANT_A, STUDENT_ID);

    // 45 / 55 counted days. The old counts formula gave (40 + 5) / 60 = 75%.
    expect(result.summary.percentage).toBe(81.82);
    expect(result.summary.present).toBe(40);
    expect(result.summary.absent).toBe(10);
    expect(result.summary.late).toBe(5);
    expect(result.summary.excused).toBe(5);
    const rate = calls.find((c) => /day_credit/.test(c.sql));
    expect(rate!.sql).toContain("WHEN 'EXCUSED' THEN NULL");
    expect(rate!.sql).toMatch(/GROUP BY s\.student_id, s\.date/);
  });

  it('student_attendance.status is compared upper-case, matching the AttendanceStatus enum and the 042 CHECK constraint', async () => {
    const { pool, calls } = fakePool();
    const store = new PgAcademicVisibilityStore(pool as never);
    await store.getAttendance(TENANT_A, STUDENT_ID);

    const aggregateCall = calls.find((c) => /COUNT\(\*\) FILTER/.test(c.sql));
    expect(aggregateCall!.sql).toMatch(/status = 'PRESENT'/);
    expect(aggregateCall!.sql).toMatch(/status = 'EXCUSED'/);
    expect(aggregateCall!.sql).not.toMatch(/status = 'present'/);
  });
});
