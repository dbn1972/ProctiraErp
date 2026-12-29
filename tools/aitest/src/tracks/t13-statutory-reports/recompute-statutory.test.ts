/** t13 statutory PR-A recompute vectors (decisions h-j), independent of the report package. */
import { describe, expect, it } from 'vitest';

import {
  expectedAttendanceRegister,
  expectedPoshanCounts,
  expectedTuitionPaid,
  expectedUdiseEnrolment,
  monthDays,
} from './recompute.js';

describe('statutory recompute', () => {
  it('register: H on holidays, ED 0.5, % over marked days', () => {
    const r = expectedAttendanceRegister(
      '2026-11',
      [{ id: 's1', name: 'A' }],
      [
        { studentId: 's1', day: '2026-11-02', status: 'PRESENT' },
        { studentId: 's1', day: '2026-11-03', status: 'PRESENT' },
        { studentId: 's1', day: '2026-11-04', status: 'EARLY_DEPARTURE' },
        { studentId: 's1', day: '2026-11-05', status: 'EXCUSED' },
      ],
      new Set(['2026-11-03']),
    );
    expect(monthDays('2026-11')).toHaveLength(30);
    expect(r.cells.get('s1')!.get('2026-11-03')).toBe('H');
    expect(r.cells.get('s1')!.get('2026-11-04')).toBe('ED');
    expect(r.totals.get('s1')).toEqual({ present: 1.5, absent: 0, excused: 1, marked: 3, pct: 50 });
  });

  it('tuition: share, IST FY boundary, refunds, ad-hoc titles', () => {
    const out = expectedTuitionPaid(
      [
        {
          studentId: 's1',
          title: 'Annual',
          structureCents: 1_000_000,
          components: [
            { name: 'Tuition fee', cents: 600_000 },
            { name: 'Transport', cents: 400_000 },
          ],
          payments: [
            { cents: 100_000, status: 'succeeded', paidAt: new Date('2026-03-31T18:00:00Z') },
            { cents: 300_000, status: 'succeeded', paidAt: new Date('2026-03-31T20:00:00Z') },
            { cents: 999_999, status: 'failed', paidAt: new Date('2026-06-01T00:00:00Z') },
          ],
          refunds: [
            { cents: 50_000, status: 'posted', createdAt: new Date('2026-12-01T00:00:00Z') },
          ],
        },
        {
          studentId: 's2',
          title: 'Private tuitions',
          structureCents: null,
          components: [],
          payments: [{ cents: 1, status: 'succeeded', paidAt: new Date('2026-06-01T00:00:00Z') }],
          refunds: [],
        },
      ],
      '2026-27',
      'Asia/Kolkata',
    );
    expect(out.get('s1')).toEqual({ rupees: 1500, receipts: 1 });
    expect(out.has('s2')).toBe(false);
  });

  it('UDISE enrolment: class x category with gender counts', () => {
    const m = expectedUdiseEnrolment([
      { grade: 'Grade 8', gender: 'female', category: 'sc' },
      { grade: 'Grade 8', gender: 'M', category: 'SC' },
      { grade: 'Grade 8', gender: 'other', category: null },
    ]);
    expect(m.get('Grade 8|SC')).toEqual({
      Boys: 1,
      Girls: 1,
      Transgender: 0,
      'Not recorded': 0,
      Total: 2,
    });
    expect(m.get('Grade 8|Not recorded')!['Not recorded']).toBe(1);
  });

  it('PM POSHAN: holidays are not school days; LATE and ED are present', () => {
    const r = expectedPoshanCounts(
      '2026-11',
      ['c1'],
      [
        { classId: 'c1', day: '2026-11-02', status: 'LATE' },
        { classId: 'c1', day: '2026-11-02', status: 'ABSENT' },
        { classId: 'c1', day: '2026-11-03', status: 'PRESENT' },
        { classId: 'c1', day: '2026-11-04', status: 'EARLY_DEPARTURE' },
        { classId: 'c2', day: '2026-11-04', status: 'PRESENT' },
      ],
      new Set(['2026-11-03']),
    );
    expect(r.schoolDays).toEqual(['2026-11-02', '2026-11-04']);
    expect(r.daily.get('2026-11-02|c1')).toEqual({ present: 1, marked: 2 });
    expect(r.monthly.get('c1')).toEqual({ presentDays: 2, daysMarked: 2 });
  });
});
