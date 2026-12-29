/** t13 statutory PR-A recompute vectors (decisions h-j), independent of the report package. */
import { describe, expect, it } from 'vitest';

import {
  expectedAttendanceRegister,
  expectedPoshanCounts,
  expectedPoshanRoll,
  expectedTuitionPaid,
  expectedUdiseEnrolment,
  expectedUdiseStaff,
  monthDays,
  poshanStageOf,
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
      CWSN: 0,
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

  it('UDISE CWSN: impairment names count, no-words do not', () => {
    const m = expectedUdiseEnrolment([
      { grade: 'Grade 8', gender: 'f', category: 'OBC', cwsn: 'Locomotor impairment' },
      { grade: 'Grade 8', gender: 'm', category: 'OBC', cwsn: 'no' },
      { grade: 'Grade 8', gender: 'm', category: 'OBC', cwsn: 'true' },
      { grade: 'Grade 8', gender: 'm', category: 'OBC', cwsn: null },
    ]);
    expect(m.get('Grade 8|OBC')).toMatchObject({ CWSN: 2, Total: 4 });
  });

  it('UDISE staff: teaching by position, gender buckets, teacher rows', () => {
    const r = expectedUdiseStaff([
      {
        firstName: 'Priya',
        lastName: ' Sharma',
        dob: '1980-02-01',
        gender: 'female',
        position: 'Class teacher',
        qualification: 'M.Ed',
      },
      {
        firstName: 'Ravi',
        lastName: 'K',
        dob: null,
        gender: 'M',
        position: 'TGT',
        qualification: null,
      },
      {
        firstName: 'Neha',
        lastName: 'V',
        dob: '1990-01-01',
        gender: null,
        position: 'Accounts',
        qualification: null,
      },
    ]);
    expect(r.counts.Teaching).toEqual({
      Male: 1,
      Female: 1,
      Transgender: 0,
      'Not recorded': 0,
      Total: 2,
    });
    expect(r.counts['Non-teaching']).toMatchObject({ 'Not recorded': 1, Total: 1 });
    expect(r.teachers[0]).toEqual({
      name: 'PRIYA SHARMA',
      gender: 'Female',
      dob: '01/02/1980',
      position: 'Class teacher',
      qualification: 'M.Ed',
    });
  });

  it('PM POSHAN stage: pre-primary words before numbers', () => {
    expect(poshanStageOf('BV1', 'Balvatika 1')).toBe('Bal Vatika');
    expect(poshanStageOf('KG1', 'KG 1')).toBe('Bal Vatika');
    expect(poshanStageOf('PP1', 'Pre-Primary I')).toBe('Bal Vatika');
    expect(poshanStageOf('LKG', 'Lower KG')).toBe('Bal Vatika');
    expect(poshanStageOf('1', 'Class 1')).toBe('Primary');
    expect(poshanStageOf('G8', 'Grade 8')).toBe('Upper Primary');
    expect(poshanStageOf('11', 'Class 11')).toBe('Outside scheme coverage');
  });

  it('PM POSHAN roll: on the day and during the month; exits count to the exit date', () => {
    const r = expectedPoshanRoll(
      '2026-11',
      [
        {
          classId: 'c1',
          studentId: 's1',
          enrolledAt: '2026-04-01',
          exitedAt: null,
          status: 'ENROLLED',
        },
        {
          classId: 'c1',
          studentId: 's2',
          enrolledAt: '2026-11-03',
          exitedAt: null,
          status: 'ENROLLED',
        },
        {
          classId: 'c1',
          studentId: 's3',
          enrolledAt: '2026-04-01',
          exitedAt: '2026-11-02',
          status: 'WITHDRAWN',
        },
        {
          classId: 'c1',
          studentId: 's4',
          enrolledAt: '2026-04-01',
          exitedAt: null,
          status: 'WITHDRAWN',
        },
      ],
      ['2026-11-02', '2026-11-04'],
    );
    expect(r.onDay.get('2026-11-02|c1')).toBe(2); // s1, s3
    expect(r.onDay.get('2026-11-04|c1')).toBe(2); // s1, s2
    expect(r.inMonth.get('c1')).toBe(3);
  });
});
