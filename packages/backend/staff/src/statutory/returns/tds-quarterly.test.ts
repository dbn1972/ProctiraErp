/**
 * PR-B7 Form 138 / 24Q quarterly data: quarter months, deductee rows and Q4 salary details.
 * Format unverified against official spec; needs CA verification.
 */
import { describe, expect, it } from 'vitest';
import { block, profile, row } from './test-fixtures.js';
import {
  buildSalaryDetails,
  buildTdsDeductees,
  quarterMonths,
  salaryDetailCells,
} from './tds-quarterly.js';

describe('TDS quarterly data', () => {
  it('quarters run April-June ... January-March', () => {
    expect(quarterMonths('2026-27', 'Q1')).toEqual(['2026-04', '2026-05', '2026-06']);
    expect(quarterMonths('2026-27', 'Q3')).toEqual(['2026-10', '2026-11', '2026-12']);
    expect(quarterMonths('2026-27', 'Q4')).toEqual(['2027-01', '2027-02', '2027-03']);
  });

  it('one deductee row per staff member per posted month; TDS sums equal the posted rows', () => {
    const b = (g: number, t: number) => block({ taxableGrossCents: g, tdsCents: t });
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
            row('b', 'Ravi', 5_000_000, b(5_000_000, 0)),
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
        row('a', 'Asha', 12_500_000, block({ taxableGrossCents: 12_500_000, tdsCents: 812_500 })),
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
