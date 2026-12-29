/**
 * PR-B7 gratuity provision vectors (failing first). Derived from the rule values in
 * rules/gratuity.json (15/26 formula, five years, part year over six months, Rs 20 lakh
 * ceiling, fixed-term one year from 21-11-2025). Needs CA verification.
 */
import { describe, expect, it } from 'vitest';
import { computeGratuity } from './gratuity.js';

describe('gratuity provision (derived vectors)', () => {
  it('G1: 10 years 7 months at Basic + DA 30,000 -> 30,000 x 15/26 x 11 = 1,90,385', () => {
    const g = computeGratuity({
      asOf: '2026-12-31',
      serviceStart: '2016-06-01',
      contractType: 'permanent',
      monthlyWagesCents: 3_000_000,
    });
    expect(g).toMatchObject({ years: 10, months: 7, days: 0, yearsCounted: 11, eligible: true });
    expect(g.accruedCents).toBe(19_038_500);
    expect(g.payableCents).toBe(19_038_500);
    expect(g.ruleVersion).toBe('gratuity-2025-11-21');
  });

  it('G2: exactly six months over a year is not rounded up', () => {
    const g = computeGratuity({
      asOf: '2026-11-30',
      serviceStart: '2020-06-01',
      contractType: 'permanent',
      monthlyWagesCents: 2_600_000,
    });
    expect(g).toMatchObject({ years: 6, months: 6, days: 0, yearsCounted: 6 });
    expect(g.accruedCents).toBe(9_000_000);
  });

  it('G3: under five years accrues but is not payable', () => {
    const g = computeGratuity({
      asOf: '2026-12-31',
      serviceStart: '2023-01-01',
      contractType: 'permanent',
      monthlyWagesCents: 2_600_000,
    });
    expect(g).toMatchObject({ years: 4, months: 0, eligible: false, yearsCounted: 4 });
    expect(g.accruedCents).toBe(6_000_000);
    expect(g.payableCents).toBe(0);
  });

  it('G4: four years and at least 240 days in the fifth year counts as eligible', () => {
    const g = computeGratuity({
      asOf: '2026-12-31',
      serviceStart: '2022-04-01',
      contractType: 'permanent',
      monthlyWagesCents: 2_600_000,
    });
    expect(g).toMatchObject({ years: 4, months: 9, eligible: true, yearsCounted: 5 });
    expect(g.payableCents).toBe(7_500_000);
  });

  it('G5: fixed-term contract eligible after one year from 21-11-2025, not before', () => {
    const after = computeGratuity({
      asOf: '2026-12-31',
      serviceStart: '2025-10-01',
      contractType: 'fixed_term',
      monthlyWagesCents: 2_600_000,
    });
    expect(after).toMatchObject({ years: 1, months: 3, eligible: true, yearsCounted: 1 });
    expect(after.payableCents).toBe(1_500_000);
    const before = computeGratuity({
      asOf: '2025-11-20',
      serviceStart: '2024-01-01',
      contractType: 'fixed_term',
      monthlyWagesCents: 2_600_000,
    });
    expect(before.eligible).toBe(false);
    expect(before.ruleVersion).toBe('gratuity-2018-03-29');
  });

  it('G6: capped at Rs 20,00,000', () => {
    const g = computeGratuity({
      asOf: '2026-12-31',
      serviceStart: '1990-01-01',
      contractType: 'permanent',
      monthlyWagesCents: 50_000_000,
    });
    expect(g.accruedCents).toBe(200_000_000);
    expect(g.notes).toContain('capped at the gratuity ceiling');
  });

  it('G7: no Basic + DA on the contract gives no amount and a note', () => {
    const g = computeGratuity({
      asOf: '2026-12-31',
      serviceStart: '2016-06-01',
      contractType: 'permanent',
      monthlyWagesCents: null,
    });
    expect(g.accruedCents).toBeNull();
    expect(g.payableCents).toBeNull();
    expect(g.notes).toContain('Basic + DA not entered on the contract');
  });
});
