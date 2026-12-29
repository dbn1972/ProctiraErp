/**
 * PR-B7 Form 138 / 24Q quarterly data: quarter months, deductee rows and Q4 salary details.
 * Format unverified against official spec; needs CA verification.
 */
import { describe, expect, it } from 'vitest';
import { computeAnnualSalary } from './annual-salary.js';
import { block, profile, row } from './test-fixtures.js';
import {
  buildSalaryDetails,
  buildTdsDeductees,
  quarterMonths,
  salaryDetailCells,
  taxYearMonths,
} from './tds-quarterly.js';

describe('TDS quarterly data', () => {
  it('quarters run April-June ... January-March', () => {
    expect(quarterMonths('2026-27', 'Q1')).toEqual(['2026-04', '2026-05', '2026-06']);
    expect(quarterMonths('2026-27', 'Q3')).toEqual(['2026-10', '2026-11', '2026-12']);
    expect(quarterMonths('2026-27', 'Q4')).toEqual(['2027-01', '2027-02', '2027-03']);
  });

  it('one deductee row per staff member per posted month; TDS sums equal the posted rows', () => {
    const b = (g: number, t: number, taxRegime: 'new' | 'old' = 'new') =>
      block({ taxableGrossCents: g, tdsCents: t, taxRegime });
    const r = buildTdsDeductees(
      [
        {
          month: '2026-11',
          runId: 'r2',
          rows: [row('a', 'Asha', 12_500_000, b(12_500_000, 812_500)), row('x', 'No profile', 100)],
        },
        {
          month: '2026-10',
          runId: 'r1',
          rows: [
            row('a', 'Asha', 12_500_000, b(12_500_000, 812_500)),
            row('b', 'Ravi', 5_000_000, b(5_000_000, 0, 'old')),
          ],
        },
      ],
      new Map([
        ['a', profile('a', { pan: 'ABCDE1234F' })],
        ['b', profile('b', { taxRegime: 'old' })],
      ]),
    );
    expect(
      r.rows.map((x) => [x.month, x.staffId, x.pan, x.tdsCents, x.paymentDate, x.regime]),
    ).toEqual([
      ['2026-10', 'a', 'ABCDE1234F', 812_500, '2026-10-31', 'new'],
      ['2026-10', 'b', '', 0, '2026-10-31', 'old'],
      ['2026-11', 'a', 'ABCDE1234F', 812_500, '2026-11-30', 'new'],
    ]);
    expect(r.totals).toEqual({ rows: 3, deductees: 2, amountPaid: 300_000, tds: 16_250 });
    expect(r.gaps).toEqual([
      { staffId: 'b', field: 'pan', reason: 'PAN not on file (higher-rate rule not applied)' },
    ]);
  });

  it('salary details: one annual row per staff member, whole rupees', () => {
    const months = Array.from({ length: 12 }, (_, i) => ({
      month: `m${String(i).padStart(2, '0')}`,
      runId: `r${i}`,
      rows: [
        row(
          'a',
          'Asha',
          12_500_000,
          block({ taxableGrossCents: 12_500_000, tdsCents: 812_500, taxRegime: 'new' }),
        ),
      ],
    }));
    const d = buildSalaryDetails(
      '2025-26',
      months,
      new Map([['a', profile('a', { pan: 'ABCDE1234F' })]]),
      new Map(),
    );
    expect(salaryDetailCells(d.rows[0]!)).toEqual([
      'ABCDE1234F',
      'Asha',
      'new',
      '12',
      '1500000',
      '0',
      '75000',
      '0',
      '0',
      '0',
      '0',
      '0',
      '1425000',
      '93750',
      '0',
      '3750',
      '97500',
      '97500',
      '0',
      '',
    ]);
  });
});

/**
 * Review R-B1: the regime comes from the posted blocks (the regime TDS was deducted under),
 * not from today's profile. The profile is only a flagged fallback for blocks posted
 * before the regime was recorded.
 */
describe('TDS returns use the regime recorded on the posted runs', () => {
  type Regime = 'new' | 'old' | undefined;
  const year = (regimes: readonly Regime[]) =>
    taxYearMonths('2025-26').map((month, i) => {
      const r = regimes[i];
      return {
        month,
        runId: `r${i}`,
        rows: [
          row(
            'a',
            'Asha',
            12_500_000,
            block({
              taxableGrossCents: 12_500_000,
              tdsCents: 812_500,
              ...(r ? { taxRegime: r } : {}),
            }),
          ),
        ],
      };
    });
  // The employee chose the old regime for 2025-26 and the new one for the next year.
  const switched = new Map([['a', profile('a', { pan: 'ABCDE1234F', taxRegime: 'new' })]]);

  it('deductee rows show the posted regime after the profile regime changes', () => {
    const r = buildTdsDeductees(year(Array(12).fill('old')).slice(9), switched);
    expect(r.rows.map((x) => [x.month, x.regime])).toEqual([
      ['2026-01', 'old'],
      ['2026-02', 'old'],
      ['2026-03', 'old'],
    ]);
    expect(r.gaps).toEqual([]);
  });

  it('deductee rows of blocks without a recorded regime fall back to the profile, with a gap', () => {
    const r = buildTdsDeductees(year([]).slice(9), switched);
    expect(r.rows.map((x) => x.regime)).toEqual(['new', 'new', 'new']);
    expect(r.gaps).toEqual([
      {
        staffId: 'a',
        field: 'taxRegime',
        reason: 'tax regime not recorded on a posted run; current profile regime shown',
      },
    ]);
  });

  it('salary details compute tax under the posted regime, not the switched profile', () => {
    const d = buildSalaryDetails('2025-26', year(Array(12).fill('old')), switched, new Map());
    const a = d.rows[0]!.annual;
    const blocks = year(Array(12).fill('old')).map((m) => m.rows[0]!.statutory!);
    const old = computeAnnualSalary({
      taxYear: '2025-26',
      regime: 'old',
      blocks,
      declaration: null,
    });
    const neu = computeAnnualSalary({
      taxYear: '2025-26',
      regime: 'new',
      blocks,
      declaration: null,
    });
    expect(old.taxPayableCents).not.toBe(neu.taxPayableCents);
    expect(a.regime).toBe('old');
    expect(a.taxPayableCents).toBe(old.taxPayableCents);
    expect(a.taxableIncomeCents).toBe(old.taxableIncomeCents);
    expect(a.balanceCents).toBe(old.balanceCents);
    expect(salaryDetailCells(d.rows[0]!)[2]).toBe('old');
    expect(a.flags).toEqual([]);
    expect(d.gaps).toEqual([]);
  });

  it('salary details fall back to the profile regime with a flag and a gap when none is recorded', () => {
    const d = buildSalaryDetails('2025-26', year([]), switched, new Map());
    const a = d.rows[0]!.annual;
    expect(a.regime).toBe('new');
    expect(a.flags).toEqual([
      'tax regime not recorded on the posted runs; current profile regime (new) used',
    ]);
    expect(d.gaps).toEqual([
      {
        staffId: 'a',
        field: 'taxRegime',
        reason: 'tax regime not recorded on the posted runs; current profile regime used',
      },
    ]);
  });

  it('salary details use the recorded regime when only some months lack it, with a flag', () => {
    const d = buildSalaryDetails('2025-26', year(Array(6).fill('old')), switched, new Map());
    expect(d.rows[0]!.annual.regime).toBe('old');
    expect(d.rows[0]!.annual.flags).toEqual([
      'tax regime not recorded on 6 of 12 posted months; regime recorded on the other months (old) used',
    ]);
    expect(d.gaps.map((g) => g.field)).toEqual(['taxRegime']);
  });

  it('salary details flag a year whose posted months disagree and use the latest recorded regime', () => {
    const regimes: Regime[] = [...Array(6).fill('old'), ...Array(6).fill('new')];
    const d = buildSalaryDetails('2025-26', year(regimes), switched, new Map());
    expect(d.rows[0]!.annual.regime).toBe('new');
    expect(d.rows[0]!.annual.flags).toEqual([
      'tax regime differs between posted months (old: 6, new: 6); latest recorded regime (new) used; CA to confirm',
    ]);
    expect(d.gaps).toEqual([
      {
        staffId: 'a',
        field: 'taxRegime',
        reason: 'tax regime differs between posted months of the tax year',
      },
    ]);
  });
});
