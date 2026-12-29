import { describe, expect, it } from 'vitest';

import {
  boardBand,
  boardReady,
  boardResult,
  dateInZone,
  diffOk,
  diffRows,
  expectedDues,
  expectedMarksheetRow,
  expectedPayroll,
  marksheetHeader,
  nonSchoolDays,
  occurrenceKeyed,
  overdueOf,
  tally,
  type PackSpec,
  type SourceInvoice,
} from './recompute.js';

describe('row diff', () => {
  it('reports missing, extra, duplicate keys and cell mismatches', () => {
    const d = diffRows(
      [
        { k: 'a', v: 1 },
        { k: 'b', v: 2 },
      ],
      [
        { k: 'a', v: 9 },
        { k: 'c', v: 3 },
        { k: 'c', v: 3 },
      ],
      (r) => String(r['k']),
      ['v'],
    );
    expect(d.missing).toEqual(['b']);
    expect(d.extra).toEqual(['c']);
    expect(d.duplicates).toEqual(['c']);
    expect(d.mismatched).toEqual([{ key: 'a', column: 'v', expected: 1, actual: 9 }]);
    expect(diffOk(d)).toBe(false);
  });
  it('pairs repeated natural keys instead of collapsing them', () => {
    const rows = [
      { s: 'x', amt: 5 },
      { s: 'x', amt: 3 },
    ];
    const a = occurrenceKeyed(rows, (r) => String(r['s']), ['amt']);
    expect(a.map((r) => [r['__key'], r['amt']])).toEqual([
      ['x#1', 3],
      ['x#2', 5],
    ]);
  });
});

describe('attendance', () => {
  it('counts LATE as present and EARLY_DEPARTURE as half, EXCUSED out (#852), 2 decimals', () => {
    const t = tally([
      { studentId: 's', status: 'PRESENT', count: 1, date: '2026-06-01' },
      { studentId: 's', status: 'LATE', count: 1, date: '2026-06-02' },
      { studentId: 's', status: 'EARLY_DEPARTURE', count: 1, date: '2026-06-03' },
      { studentId: 's', status: 'ABSENT', count: 1, date: '2026-06-04' },
      { studentId: 's', status: 'ABSENT', count: 1, date: '2026-06-05' },
      { studentId: 's', status: 'EXCUSED', count: 1, date: '2026-06-06' },
    ]);
    expect(t.totalRecords).toBe(6);
    expect(t.attendancePercentage).toBe(50); // (1 + 1 + 0.5) / 5 counted days
    expect(t.absencePercentage).toBe(33.33); // ABSENT marks / all marks
  });
  it('leaves an EXCUSED day out of the denominator (#852)', () => {
    const t = tally([
      { studentId: 's', status: 'PRESENT', count: 1, date: '2026-06-01' },
      { studentId: 's', status: 'EXCUSED', count: 1, date: '2026-06-02' },
      { studentId: 's', status: 'ABSENT', count: 1, date: '2026-06-03' },
    ]);
    expect(t.attendancePercentage).toBe(50);
    expect(
      tally([{ studentId: 's', status: 'EXCUSED', count: 2, date: '2026-06-02' }])
        .attendancePercentage,
    ).toBe(0);
  });
  it('counts a student-day once however many marks it has (#852)', () => {
    const t = tally([
      { studentId: 's', status: 'PRESENT', count: 2, date: '2026-06-01' },
      { studentId: 's', status: 'ABSENT', count: 2, date: '2026-06-01' },
      { studentId: 's', status: 'EXCUSED', count: 1, date: '2026-06-01' },
      { studentId: 's', status: 'LATE', count: 3, date: '2026-06-02' },
    ]);
    expect(t.totalRecords).toBe(8);
    expect(t.attendancePercentage).toBe(75); // (2/4 + 1) / 2 days
  });
  it('expands holiday ranges inside the window only', () => {
    expect([
      ...nonSchoolDays([{ start: '2026-02-27', end: '2026-03-02' }], '2026-02-28', '2026-03-01'),
    ]).toEqual(['2026-02-28', '2026-03-01']);
  });
  it('dates an instant in IST', () => {
    expect(dateInZone(new Date('2026-10-14T18:30:00Z'), 'Asia/Kolkata')).toBe('2026-10-15');
  });
});

describe('fee dues', () => {
  const inv = (o: Partial<SourceInvoice>): SourceInvoice => ({
    id: 'i',
    invoiceNumber: null,
    studentId: 's',
    classId: 'c',
    status: 'open',
    amountCents: 10_000,
    dueDate: '2026-11-01',
    paidCents: 0,
    ...o,
  });
  it('uses outstanding (face − paid), skips paid and void invoices, and is payable on the due day', () => {
    const d = expectedDues(
      [
        inv({ id: 'a', paidCents: 4_000 }),
        inv({ id: 'b', dueDate: '2026-11-10' }),
        inv({ id: 'c', status: 'paid', paidCents: 10_000 }),
        inv({ id: 'd', status: 'void' }),
      ],
      '2026-11-10',
    );
    expect(d.byClass).toEqual([
      { classId: 'c', openCount: 2, overdueCount: 1, openCents: 16_000, overdueCents: 6_000 },
    ]);
    expect(d.overdue).toEqual([
      expect.objectContaining({
        invoiceId: 'a',
        amountCents: 6_000,
        overdueCents: 6_000,
        overdueDays: 9,
      }),
    ]);
    expect(d.byStatus.map((s) => s.status).sort()).toEqual(['open', 'paid', 'void']);
  });
  it('scales instalments to the face and subtracts what is paid', () => {
    const i = inv({
      amountCents: 9_000,
      paidCents: 2_000,
      schedule: [
        { dueDate: '2026-10-01', amountCents: 5_000 },
        { dueDate: '2026-12-01', amountCents: 5_000 },
      ],
    });
    expect(overdueOf(i, 7_000, '2026-11-01')).toEqual({ overdueCents: 2_500, since: '2026-10-01' });
  });
});

describe('payroll (PRC-M370)', () => {
  it('weights a date once at its highest LOP weight and rounds to the nearest rupee', () => {
    const p = expectedPayroll(
      {
        staffId: 's',
        monthlyGrossCents: 3_100_000,
        attendance: [
          { date: '2026-11-03', status: 'absent' },
          { date: '2026-11-04', status: 'half_day' },
          { date: '2026-11-05', status: 'leave' },
          { date: '2026-12-01', status: 'absent' },
        ],
        unpaidLeaveDates: ['2026-11-03', '2026-11-06'],
      },
      '2026-11',
    );
    // LOP = 1 (03) + 0.5 (04) + 1 (06) = 2.5 days of 30: 3 100 000 × 2.5 / 30 = 258 333.33 → 258 300.
    expect(p).toMatchObject({
      lopDays: 2.5,
      deductionsCents: 258_300,
      netCents: 2_841_700,
      absentDays: 1,
      leaveDays: 1,
    });
    expect(p.payableDays).toBe(27.5);
  });
  it('caps the deduction at gross', () => {
    const days = Array.from({ length: 28 }, (_, i) => ({
      date: `2026-02-${String(i + 1).padStart(2, '0')}`,
      status: 'absent',
    }));
    expect(
      expectedPayroll({ staffId: 's', monthlyGrossCents: 1_000, attendance: days }, '2026-02')
        .netCents,
    ).toBe(0);
  });
});

describe('board packs (PRC-H064)', () => {
  const pack: PackSpec = {
    code: 'ICSE',
    requiredSubjects: ['ENG', 'MATH'],
    optionalSubjects: ['GEO'],
    passMark: 35,
    marksheetFields: [
      { source: 'nationalId', exportKey: 'unique_id' },
      { source: 'studentName', exportKey: 'candidate_name' },
      { source: 'affiliationCode', exportKey: 'school_code' },
      { source: 'centreCode', exportKey: 'centre_code' },
      { source: 'result', exportKey: 'pass_fail' },
    ],
    examResultFields: [],
    securityMark: 'MARK',
  };
  it('uses the board pass mark and the per-subject band, stored letter first', () => {
    const c = {
      studentId: 's',
      name: 'A B',
      nationalId: 'N1',
      grades: { ENG: { marks: 34, grade: null }, MATH: { marks: null, grade: '2' } },
    };
    expect(boardResult(pack, c)).toBe('Fail');
    expect(boardReady(pack, c)).toBe(true);
    expect(marksheetHeader(pack)).toEqual([
      'unique_id',
      'candidate_name',
      'school_code',
      'centre_code',
      'ENG_marks',
      'ENG_grade',
      'MATH_marks',
      'MATH_grade',
      'pass_fail',
      'security_mark',
    ]);
    expect(expectedMarksheetRow(pack, c, 'AFF', 'CTR')).toEqual([
      'N1',
      'A B',
      'AFF',
      'CTR',
      '34',
      'Fail',
      '',
      '2',
      'Fail',
      'MARK',
    ]);
  });
  it('is INCOMPLETE and not ready without a required subject; bands per board', () => {
    const c = {
      studentId: 's',
      name: 'A',
      nationalId: null,
      grades: { ENG: { marks: 90, grade: null } },
    };
    expect(boardResult(pack, c)).toBe('INCOMPLETE');
    expect(boardReady(pack, c)).toBe(false);
    expect([
      boardBand('CBSE', 33),
      boardBand('CBSE', 32),
      boardBand('MH-STATE', 75),
      boardBand('ICSE', 35),
    ]).toEqual(['D', 'E', 'Distinction', '7']);
  });
});
