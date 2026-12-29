/**
 * PR-B7 bonus register vectors, derived from the Payment of Bonus Act limits in
 * rules/bonus.json (Rs 21,000 eligibility, 30 days, 8.33%-20%) and a school ceiling of
 * Rs 7,000. Needs CA verification.
 */
import { describe, expect, it } from 'vitest';
import { bonusConfig, computeBonus } from './bonus.js';

const cfg = (rate = 8.33, ceiling = 700_000) =>
  bonusConfig(
    { bonus: { applicable: true, ratePercent: rate, calculationCeilingCents: ceiling } },
    '2027-03-31',
  );
const year = (basic: number | null, days = 30) =>
  Array.from({ length: 12 }, (_, i) => ({
    month: `m${i}`,
    payableDays: days,
    daysInMonth: 30,
    basicDaCents: basic,
  }));

describe('bonus register', () => {
  it('B1: Basic + DA 15,000, 12 months, 8.33% on the 7,000 ceiling -> 6,997', () => {
    const b = computeBonus({ staffId: 's', name: 'A', months: year(1_500_000) }, cfg());
    expect(b).toMatchObject({
      monthsCounted: 12,
      salaryForBonusCents: 8_400_000,
      bonusCents: 699_700,
      eligible: true,
    });
  });

  it('B2: Basic + DA 25,000 is above the Rs 21,000 eligibility ceiling -> no bonus', () => {
    const b = computeBonus({ staffId: 's', name: 'A', months: year(2_500_000) }, cfg());
    expect(b).toMatchObject({ monthsCounted: 0, bonusCents: 0, eligible: false });
    expect(b.notes).toContain('12 month(s) above the eligibility ceiling');
  });

  it('B3: Basic + DA 6,000 below the ceiling at 20% -> 14,400', () => {
    expect(
      computeBonus({ staffId: 's', name: 'A', months: year(600_000) }, cfg(20)).bonusCents,
    ).toBe(1_440_000);
  });

  it('B4: fewer than 30 days worked -> not eligible', () => {
    const b = computeBonus(
      {
        staffId: 's',
        name: 'A',
        months: [{ month: 'm', payableDays: 20, daysInMonth: 30, basicDaCents: 1_000_000 }],
      },
      cfg(),
    );
    expect(b).toMatchObject({ daysWorked: 20, eligible: false, bonusCents: 0 });
  });

  it('B5: half a month at 10,000 earns 5,000 (below the ceiling)', () => {
    const b = computeBonus(
      {
        staffId: 's',
        name: 'A',
        months: [
          { month: 'm', payableDays: 15, daysInMonth: 30, basicDaCents: 1_000_000 },
          ...year(1_000_000).slice(0, 1),
        ],
      },
      cfg(10),
    );
    expect(b.salaryForBonusCents).toBe(500_000 + 700_000);
    expect(b.bonusCents).toBe(120_000);
  });

  it('refuses (422) when bonus is off, the rate is outside 8.33-20 or the ceiling is missing', () => {
    expect(() => bonusConfig(null, '2027-03-31')).toThrow(/Bonus not configured/);
    expect(() =>
      bonusConfig(
        { bonus: { applicable: false, ratePercent: 10, calculationCeilingCents: 1 } },
        '2027-03-31',
      ),
    ).toThrow(/Bonus not configured/);
    expect(() =>
      bonusConfig(
        { bonus: { applicable: true, ratePercent: 25, calculationCeilingCents: 700_000 } },
        '2027-03-31',
      ),
    ).toThrow(/between 8.33 and 20/);
    expect(() =>
      bonusConfig({ bonus: { applicable: true, ratePercent: 10 } }, '2027-03-31'),
    ).toThrow(/Bonus not configured/);
  });

  it('B6 (finance review F1): a ceiling below the s.12 floor of Rs 7,000 is refused (422)', () => {
    // At Rs 5,000 the B1 employee would get Rs 4,998 instead of the statutory Rs 6,997.
    expect(() => cfg(8.33, 500_000)).toThrow(
      'Bonus not configured: the calculation ceiling must be at least Rs 7,000 (or the state minimum wage if higher)',
    );
    expect(() => cfg(8.33, 699_999)).toThrow(/at least Rs 7,000/);
    expect(cfg(8.33, 700_000).calculationCeilingCents).toBe(700_000);
    expect(cfg(8.33, 1_200_000).calculationCeilingCents).toBe(1_200_000);
    expect(cfg().rule.minCalculationCeilingCents).toBe(700_000);
  });
});
