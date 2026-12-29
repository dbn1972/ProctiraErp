import { describe, expect, it } from 'vitest';

import { repoRootFromHere } from '../../foundation/index.js';

import {
  boardBand,
  boardReady,
  boardResult,
  dateInZone,
  daysInMonth,
  diffOk,
  diffRows,
  expectedDues,
  expectedMarksheetRow,
  expectedPayroll,
  expectedBonus,
  expectedEcrLine,
  expectedGratuity,
  expectedPayrollStatutory,
  formatInr,
  loadStatutoryRules,
  taxYearOf,
  type StatutorySource,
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

describe('payroll statutory columns (PR-B6, needs CA verification)', () => {
  const rules = loadStatutoryRules(repoRootFromHere());
  const base: StatutorySource = {
    month: '2026-10',
    dateOfBirth: '1985-01-01',
    pfEnrolled: true,
    epsEligible: true,
    isPwd: false,
    gender: null,
    ptStateCode: null,
    taxRegime: 'new',
    basicDaCents: 1_500_000,
    fullMonthGrossCents: 2_000_000,
    grossCents: 2_000_000,
    lopCents: 0,
    payableDays: 31,
    esiPeriodStartWagesCents: 2_000_000,
    settings: { esi: { applicable: true } },
    declaration: null,
    history: { postedGrossCents: 0, tdsCents: 0, epfEmployeeCents: 0, ptCents: 0 },
  };
  it('EPF E1 and ESI S1 from the rule files', () => {
    const e = expectedPayrollStatutory(rules, base);
    expect([e.epfWagesCents, e.epfEmployeeCents, e.epsCents, e.epfEmployerCents]).toEqual([
      1_500_000, 180_000, 125_000, 55_000,
    ]);
    expect([e.esiEmployeeCents, e.esiEmployerCents]).toEqual([15_000, 65_000]);
    expect(e.ptNotConfigured).toBe(true);
  });
  it('EPF split month (Sep 2026) and the EPS age limit', () => {
    const sep = expectedPayrollStatutory(rules, {
      ...base,
      month: '2026-09',
      basicDaCents: 2_000_000,
      payableDays: 30,
    });
    expect([sep.epfWagesCents, sep.epfEmployeeCents, sep.epsCents]).toEqual([
      1_733_300, 208_000, 144_400,
    ]);
    const old = expectedPayrollStatutory(rules, { ...base, dateOfBirth: '1968-10-01' });
    expect([old.epsCents, old.epfEmployerCents]).toEqual([0, 180_000]);
  });
  it('TDS T1 (new regime) and a ZZ PT slab with a February override', () => {
    const t1 = expectedPayrollStatutory(rules, {
      ...base,
      month: '2026-04',
      pfEnrolled: false,
      settings: null,
      fullMonthGrossCents: 12_500_000,
      grossCents: 12_500_000,
    });
    expect(t1.tdsCents).toBe(812_500);
    const zz = [
      { fromCents: 0, toCents: 1_499_999, amountCents: 0 },
      {
        fromCents: 1_500_000,
        toCents: null,
        amountCents: 20_000,
        monthOverrides: { '02': 30_000 },
      },
    ];
    const feb = expectedPayrollStatutory(rules, {
      ...base,
      month: '2027-02',
      pfEnrolled: false,
      ptStateCode: 'ZZ',
      settings: { pt: { byState: { ZZ: { slabs: zz } } } },
    });
    expect([feb.ptCents, feb.ptNotConfigured]).toEqual([30_000, false]);
    expect(taxYearOf('2027-02')).toEqual({ taxYear: '2026-27', index: 10 });
  });
});

describe('payroll returns (PR-B7, needs CA verification)', () => {
  const rules = loadStatutoryRules(repoRootFromHere());

  it('ECR line: 11 fields, #~#, whole rupees (E1)', () => {
    expect(
      expectedEcrLine('100200300401', 'Asha  #Rao', {
        taxableGrossCents: 2_000_000,
        epfWagesCents: 1_500_000,
        epsWagesCents: 1_500_000,
        edliWagesCents: 1_500_000,
        epfEmployeeCents: 180_000,
        epsCents: 125_000,
        epfEmployerCents: 55_000,
        ncpDays: 0,
      }),
    ).toBe('100200300401#~#Asha Rao#~#20000#~#15000#~#15000#~#15000#~#1800#~#1250#~#550#~#0#~#0');
  });

  it('gratuity G1: 10 years 7 months at 30,000 -> 1,90,385; under five years not payable', () => {
    expect(
      expectedGratuity(rules, {
        asOf: '2026-12-31',
        start: '2016-06-01',
        contractType: 'permanent',
        wagesCents: 3_000_000,
      }),
    ).toEqual({
      years: 10,
      months: 7,
      days: 0,
      yearsCounted: 11,
      eligible: true,
      accruedCents: 19_038_500,
      payableCents: 19_038_500,
    });
    expect(
      expectedGratuity(rules, {
        asOf: '2026-12-31',
        start: '2023-01-01',
        contractType: 'permanent',
        wagesCents: 2_600_000,
      }),
    ).toMatchObject({ eligible: false, accruedCents: 6_000_000, payableCents: 0 });
  });

  it('bonus B1: 12 months at 15,000, 8.33% on the 7,000 ceiling -> 6,997', () => {
    const months = Array.from({ length: 12 }, (_, i) => ({
      month: `2026-${String((i % 9) + 4).padStart(2, '0')}`,
      payableDays: daysInMonth(`2026-${String((i % 9) + 4).padStart(2, '0')}`),
      basicDaCents: 1_500_000,
    }));
    expect(
      expectedBonus(
        rules,
        '2027-03-31',
        { ratePercent: 8.33, calculationCeilingCents: 700_000 },
        months,
      ),
    ).toMatchObject({
      monthsCounted: 12,
      salaryCents: 8_400_000,
      bonusCents: 699_700,
      eligible: true,
    });
  });

  it('Indian grouping', () => {
    expect(formatInr(150_000_000)).toBe('15,00,000');
    expect(formatInr(9_750_000)).toBe('97,500');
    expect(formatInr(50_000)).toBe('500');
  });
});
