/**
 * PR-B6 ESI golden vectors (plan 0.4). Money in paise. Needs CA verification.
 *
 * Provenance (derived): rates, limits and the Rs 176 exemption from rules/esi.json,
 * i.e. https://esic.gov.in/contribution and https://esic.gov.in/coverage (fetched
 * 2026-12-28). No official ESIC worked example could be fetched. Each share is
 * rounded up to the next rupee (common practice; needs CA verification).
 */
import { describe, expect, it } from 'vitest';

import { computeEsi, esiContributionPeriodStart, type EsiInput } from './esi.js';

const base: EsiInput = {
  month: '2026-10',
  wagesCents: 2_000_000,
  paidDays: 31,
  isPwd: false,
  periodStartWagesCents: 2_000_000,
  applicable: true,
};

function pick(r: ReturnType<typeof computeEsi>) {
  return [r.covered, r.eeCents, r.erCents];
}

describe('computeEsi golden vectors (needs CA verification)', () => {
  it('S1: wages 20,000 -> EE 150, ER 650', () => {
    expect(pick(computeEsi(base))).toEqual([true, 15_000, 65_000]);
  });

  it('S2: wages 15,333 -> EE 115 (114.9975 up), ER 499 (498.3225 up)', () => {
    const r = computeEsi({ ...base, wagesCents: 1_533_300, periodStartWagesCents: 1_533_300 });
    expect(pick(r)).toEqual([true, 11_500, 49_900]);
  });

  it('S3: 21,001 at the start of the contribution period -> not covered', () => {
    const r = computeEsi({ ...base, wagesCents: 2_100_100, periodStartWagesCents: 2_100_100 });
    expect(pick(r)).toEqual([false, 0, 0]);
  });

  it('S3 (continued): covered at period start stays covered after a mid-period rise', () => {
    const r = computeEsi({
      ...base,
      month: '2026-12',
      wagesCents: 2_200_000,
      periodStartWagesCents: 2_000_000,
    });
    expect(pick(r)).toEqual([true, 16_500, 71_500]);
  });

  it('S4: person with disability, wages 24,000 -> covered, EE 180, ER 780', () => {
    const pwd = { ...base, isPwd: true, wagesCents: 2_400_000, periodStartWagesCents: 2_400_000 };
    expect(pick(computeEsi(pwd))).toEqual([true, 18_000, 78_000]);
    expect(pick(computeEsi({ ...pwd, isPwd: false }))).toEqual([false, 0, 0]);
  });

  it('S5: 4,500 for 26 paid days (173.08 a day <= 176) -> EE 0, ER 147', () => {
    const r = computeEsi({
      ...base,
      wagesCents: 450_000,
      paidDays: 26,
      periodStartWagesCents: 450_000,
    });
    expect(pick(r)).toEqual([true, 0, 14_700]);
    expect(r.employeeExempt).toBe(true);
  });

  it('ESI off for the tenant -> not covered', () => {
    expect(pick(computeEsi({ ...base, applicable: false }))).toEqual([false, 0, 0]);
  });

  it('contribution periods run Apr-Sep and Oct-Mar', () => {
    expect(esiContributionPeriodStart('2026-04')).toBe('2026-04');
    expect(esiContributionPeriodStart('2026-09')).toBe('2026-04');
    expect(esiContributionPeriodStart('2026-10')).toBe('2026-10');
    expect(esiContributionPeriodStart('2027-02')).toBe('2026-10');
    expect(esiContributionPeriodStart('2026-03')).toBe('2025-10');
  });
});
