/**
 * PR-B7 annual salary computation (Form 130 / 24Q Q4 details) from posted months.
 * Vectors mirror PR-B6 T1, T2 and T4 (statutory/tds.test.ts) on actual posted figures,
 * derived from the incometax.gov.in AY 2026-27 slabs. Needs CA verification.
 */
import { describe, expect, it } from 'vitest';
import type { StaffTaxDeclaration } from '../statutory-store.js';
import { block } from './test-fixtures.js';
import { computeAnnualSalary } from './annual-salary.js';

const months = (n: number, gross: number, tds = 0) =>
  Array.from({ length: n }, () => block({ taxableGrossCents: gross, tdsCents: tds }));

function decl(over: Partial<StaffTaxDeclaration> = {}): StaffTaxDeclaration {
  return {
    tenantId: 't',
    staffId: 's',
    taxYear: '2025-26',
    declared: { sec80cCents: 0, sec80dCents: 0, hraExemptCents: 0, otherCents: 0 },
    previousEmployerIncomeCents: 0,
    previousEmployerTdsCents: 0,
    updatedBy: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  };
}

describe('annual salary computation from posted months', () => {
  it('T1 new regime: 12 x 1,25,000 -> taxable 14,25,000, tax 93,750 + cess 3,750 = 97,500', () => {
    const a = computeAnnualSalary({
      taxYear: '2025-26',
      regime: 'new',
      blocks: months(12, 12_500_000, 812_500),
      declaration: null,
    });
    expect(a.grossSalaryCents).toBe(150_000_000);
    expect(a.taxableIncomeCents).toBe(142_500_000);
    expect(a.tax).toEqual({
      slabTaxCents: 9_375_000,
      rebateCents: 0,
      cessCents: 375_000,
      totalCents: 9_750_000,
    });
    expect(a.tdsDeductedCents).toBe(9_750_000);
    expect(a.balanceCents).toBe(0);
    expect(a.flags).toEqual([]);
  });

  it('T2 new regime rebate: taxable 12,00,000 -> slab tax 60,000, rebate 60,000, nil', () => {
    const a = computeAnnualSalary({
      taxYear: '2025-26',
      regime: 'new',
      blocks: months(12, 10_625_000),
      declaration: null,
    });
    expect(a.taxableIncomeCents).toBe(120_000_000);
    expect(a.tax).toMatchObject({ slabTaxCents: 6_000_000, rebateCents: 6_000_000, totalCents: 0 });
  });

  it('T4 old regime with previous employer and 80C: taxable 8,00,000 -> 75,400', () => {
    const a = computeAnnualSalary({
      taxYear: '2025-26',
      regime: 'old',
      blocks: months(12, 8_300_000, 600_000),
      declaration: decl({
        declared: { sec80cCents: 15_000_000, sec80dCents: 0, hraExemptCents: 0, otherCents: 0 },
        previousEmployerIncomeCents: 400_000,
        previousEmployerTdsCents: 340_000,
      }),
    });
    expect(a.grossSalaryCents).toBe(99_600_000);
    expect(a.deductions).toMatchObject({
      standardDeductionCents: 5_000_000,
      sec80cCents: 15_000_000,
    });
    expect(a.taxableIncomeCents).toBe(80_000_000);
    expect(a.taxPayableCents).toBe(7_540_000);
    expect(a.balanceCents).toBe(0);
  });

  it('a part year says so; surcharge cases are not computed', () => {
    expect(
      computeAnnualSalary({
        taxYear: '2025-26',
        regime: 'new',
        blocks: months(3, 1_000_000),
        declaration: null,
      }).flags,
    ).toEqual(['3 of 12 months posted: figures to date']);
    const s = computeAnnualSalary({
      taxYear: '2025-26',
      regime: 'new',
      blocks: months(12, 50_000_000),
      declaration: null,
    });
    expect(s.tax).toBeNull();
    expect(s.flags).toContain('tds: manual computation required (surcharge not computed)');
  });
});
