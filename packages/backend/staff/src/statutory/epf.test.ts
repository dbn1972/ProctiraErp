/**
 * PR-B6 EPF golden vectors (plan 0.4). Money in paise. Needs CA verification.
 *
 * Provenance: no official EPFO worked example could be fetched (epfindia.gov.in
 * returned 404 via epfo.gov.in during planning). Vectors are either
 *   (derived)   computed from the rates and ceilings in rules/epf.json
 *               (12% EE, 8.33% EPS, ER = EE - EPS, nearest rupee; ceiling Rs 15,000
 *               to 16-09-2026 and Rs 25,000 from 17-09-2026, PIB PRID=2313790), or
 *   (secondary) EPFO FAQ illustrations as reproduced in secondary sources
 *               (EY alert Sep 2026, engagehrms 2026-11-11, KPMG).
 */
import { describe, expect, it } from 'vitest';

import { computeEpf, type EpfInput } from './epf.js';

const base: EpfInput = {
  month: '2026-10',
  basicDaCents: 1_500_000,
  paidDays: 31,
  daysInMonth: 31,
  ageYears: 40,
  epsEligible: true,
  restrictToCeiling: true,
};

function pick(r: ReturnType<typeof computeEpf>) {
  return [r.epfWagesCents, r.eeCents, r.epsCents, r.erCents, r.ncpDays];
}

describe('computeEpf golden vectors (needs CA verification)', () => {
  it('E1 (derived): Basic+DA 15,000, Oct 2026, full month', () => {
    const r = computeEpf(base);
    expect(pick(r)).toEqual([1_500_000, 180_000, 125_000, 55_000, 0]);
    expect([r.epsWagesCents, r.edliWagesCents]).toEqual([1_500_000, 1_500_000]);
  });

  it('E2 (derived; EPS max Rs 2,083 per EPFO FAQ via engagehrms/KPMG): 30,000 restricted to the 25,000 ceiling', () => {
    const r = computeEpf({ ...base, basicDaCents: 3_000_000 });
    expect(pick(r)).toEqual([2_500_000, 300_000, 208_300, 91_700, 0]);
  });

  it('E3 (secondary: EPFO FAQ split-month illustration via EY Sep 2026 / engagehrms): Sep 2026, 20,000', () => {
    const r = computeEpf({
      ...base,
      month: '2026-09',
      basicDaCents: 2_000_000,
      paidDays: 30,
      daysInMonth: 30,
    });
    // 15,000 x 16/30 + 20,000 x 14/30 = 17,333.33 -> 17,333; EE 2,080; EPS 1,444; ER 636.
    expect(pick(r)).toEqual([1_733_300, 208_000, 144_400, 63_600, 0]);
    expect(r.ruleVersions).toEqual(['epf-2014-09-01', 'epf-2026-09-17']);
  });

  it('E4 (derived): Aug 2026, 20,000 stays at the 15,000 ceiling', () => {
    const r = computeEpf({ ...base, month: '2026-08', basicDaCents: 2_000_000 });
    expect(pick(r)).toEqual([1_500_000, 180_000, 125_000, 55_000, 0]);
  });

  it('E5 (secondary worked line, engagehrms): 12,000, 30-day month, 3 LOP days', () => {
    const r = computeEpf({
      ...base,
      month: '2026-11',
      basicDaCents: 1_200_000,
      paidDays: 27,
      daysInMonth: 30,
    });
    expect(pick(r)).toEqual([1_080_000, 129_600, 90_000, 39_600, 3]);
  });

  it('E6 (derived): member aged 58 or over -> EPS 0, ER = EE', () => {
    const r = computeEpf({ ...base, ageYears: 58 });
    expect(pick(r)).toEqual([1_500_000, 180_000, 0, 180_000, 0]);
    expect(r.epsWagesCents).toBe(0);
  });

  it('E7 (derived): not EPS-eligible -> EPS wages 0, EPS 0, ER = EE', () => {
    const r = computeEpf({ ...base, epsEligible: false });
    expect(pick(r)).toEqual([1_500_000, 180_000, 0, 180_000, 0]);
    expect(r.epsWagesCents).toBe(0);
  });

  it('(derived) an unpaid half day counts as one NCP day; wages use the paid fraction', () => {
    const r = computeEpf({
      ...base,
      month: '2026-11',
      basicDaCents: 1_200_000,
      paidDays: 29.5,
      daysInMonth: 30,
    });
    // 12,000 x 29.5/30 = 11,800; EE 1,416; EPS 982.94 -> 983; ER 433.
    expect(pick(r)).toEqual([1_180_000, 141_600, 98_300, 43_300, 1]);
  });

  it('(derived) not restricted to the ceiling: EPF on full wages, EPS and EDLI capped', () => {
    const r = computeEpf({ ...base, basicDaCents: 3_000_000, restrictToCeiling: false });
    expect(pick(r)).toEqual([3_000_000, 360_000, 208_300, 151_700, 0]);
    expect([r.epsWagesCents, r.edliWagesCents]).toEqual([2_500_000, 2_500_000]);
  });

  it('zero wages give zero contributions', () => {
    const r = computeEpf({ ...base, paidDays: 0 });
    expect(pick(r)).toEqual([0, 0, 0, 0, 31]);
  });
});
