/**
 * PR-B6 TDS-on-salary golden vectors (plan 0.4). Money in paise. Needs CA verification.
 *
 * Provenance (derived): slabs, standard deduction, s.87A rebate and 4% cess from
 * rules/tds.json, i.e. incometax.gov.in "Salaried Individuals for AY 2026-27"
 * (https://www.incometax.gov.in/iec/foportal/help/individual/return-applicable-1,
 * fetched 2026-12-28). No official CBDT worked example could be fetched. Annual tax is
 * rounded to the nearest Rs 10; monthly TDS = (annual tax - TDS so far) / months left,
 * nearest rupee. Surcharge is not computed (flagged above Rs 50 lakh).
 */
import { describe, expect, it } from 'vitest';

import { annualTaxFor, computeMonthlyTds, EMPTY_DECLARATIONS, type TdsInput } from './tds.js';

const L = 10_000_000; // Rs 1 lakh in paise

const base: TdsInput = {
  taxYear: '2025-26',
  regime: 'new',
  monthIndex: 0,
  postedGrossToDateCents: 0,
  tdsToDateCents: 0,
  currentGrossCents: 12_500_000,
  projectedMonthlyGrossCents: 12_500_000,
  declarations: EMPTY_DECLARATIONS,
  ptAnnualCents: 0,
  epfEeAnnualCents: 0,
};

describe('computeMonthlyTds golden vectors (needs CA verification)', () => {
  it('T1 new: gross 15,00,000 -> taxable 14,25,000 -> 93,750 + 3,750 = 97,500; April TDS 8,125', () => {
    const r = computeMonthlyTds(base);
    expect([
      r.projectedGrossCents,
      r.taxableIncomeCents,
      r.annualTaxCents,
      r.monthlyTdsCents,
    ]).toEqual([15 * L, 142_500_000, 9_750_000, 812_500]);
    // The new regime ignores Chapter VI-A declarations and professional tax.
    const withDecl = computeMonthlyTds({
      ...base,
      declarations: { ...EMPTY_DECLARATIONS, sec80cCents: 15_000_000 },
      ptAnnualCents: 250_000,
    });
    expect(withDecl.annualTaxCents).toBe(9_750_000);
  });

  it('T2 new: gross 12,75,000 -> taxable 12,00,000 -> 60,000 less rebate 60,000 = 0', () => {
    expect(annualTaxFor('2025-26', 'new', 12 * L)).toBe(0);
    const r = computeMonthlyTds({
      ...base,
      currentGrossCents: 10_625_000,
      projectedMonthlyGrossCents: 10_625_000,
    });
    expect([r.taxableIncomeCents, r.annualTaxCents, r.monthlyTdsCents]).toEqual([12 * L, 0, 0]);
  });

  it('T3 new, marginal relief: taxable 12,10,000 -> 61,500 limited to 10,000 + cess 400 = 10,400', () => {
    expect(annualTaxFor('2025-26', 'new', 121_000_000)).toBe(1_040_000);
    // March run: posted Apr-Feb plus March = 12,85,000 gross.
    const r = computeMonthlyTds({
      ...base,
      monthIndex: 11,
      postedGrossToDateCents: 118_500_000,
      currentGrossCents: 1 * L,
      projectedMonthlyGrossCents: 1 * L,
    });
    expect([r.taxableIncomeCents, r.annualTaxCents, r.monthlyTdsCents]).toEqual([
      121_000_000, 1_040_000, 1_040_000,
    ]);
  });

  it('T4 old: gross 10,00,000, 80C 1,50,000, SD 50,000 -> taxable 8,00,000 -> 72,500 + 2,900 = 75,400', () => {
    const r = computeMonthlyTds({
      ...base,
      regime: 'old',
      monthIndex: 11,
      postedGrossToDateCents: 9 * L,
      currentGrossCents: 1 * L,
      projectedMonthlyGrossCents: 1 * L,
      declarations: { ...EMPTY_DECLARATIONS, sec80cCents: 15_000_000 },
    });
    expect([r.taxableIncomeCents, r.annualTaxCents, r.monthlyTdsCents]).toEqual([
      8 * L,
      7_540_000,
      7_540_000,
    ]);
  });

  it('T5 old, rebate: gross 5,50,000 -> taxable 5,00,000 -> 12,500 less rebate 12,500 = 0', () => {
    expect(annualTaxFor('2025-26', 'old', 5 * L)).toBe(0);
    const r = computeMonthlyTds({
      ...base,
      regime: 'old',
      monthIndex: 11,
      postedGrossToDateCents: 5 * L,
      currentGrossCents: 5_000_000,
      projectedMonthlyGrossCents: 5_000_000,
    });
    expect([r.taxableIncomeCents, r.annualTaxCents]).toEqual([5 * L, 0]);
  });

  it('T6 new, mid-year raise: 1,25,000 Apr-Sep, 1,50,000 from Oct -> Oct-Mar TDS 12,025', () => {
    const r = computeMonthlyTds({
      ...base,
      monthIndex: 6,
      postedGrossToDateCents: 75_000_000,
      tdsToDateCents: 6 * 812_500,
      currentGrossCents: 15_000_000,
      projectedMonthlyGrossCents: 15_000_000,
    });
    // Projection 16,50,000 -> taxable 15,75,000 -> 1,16,250 + 4,650 = 1,20,900.
    expect([
      r.projectedGrossCents,
      r.taxableIncomeCents,
      r.annualTaxCents,
      r.monthlyTdsCents,
    ]).toEqual([165_000_000, 157_500_000, 12_090_000, 1_202_500]);
  });

  it('T6 variant: previous-employer income and TDS count like posted months', () => {
    const r = computeMonthlyTds({
      ...base,
      monthIndex: 6,
      currentGrossCents: 15_000_000,
      projectedMonthlyGrossCents: 15_000_000,
      declarations: {
        ...EMPTY_DECLARATIONS,
        previousEmployerIncomeCents: 75_000_000,
        previousEmployerTdsCents: 4_875_000,
      },
    });
    expect([r.annualTaxCents, r.monthlyTdsCents]).toEqual([12_090_000, 1_202_500]);
  });

  it('T7: projected taxable income above 50,00,000 -> no automatic TDS, flagged', () => {
    const r = computeMonthlyTds({
      ...base,
      currentGrossCents: 5 * L,
      projectedMonthlyGrossCents: 5 * L,
    });
    expect(r.monthlyTdsCents).toBe(0);
    expect(r.flags).toContain('tds: manual computation required (surcharge not computed)');
  });

  it('T8 old: the employee EPF share counts towards 80C, capped with declarations at 1,50,000', () => {
    const old = {
      ...base,
      regime: 'old' as const,
      monthIndex: 11,
      postedGrossToDateCents: 9 * L,
      currentGrossCents: 1 * L,
      projectedMonthlyGrossCents: 1 * L,
      epfEeAnnualCents: 2_160_000,
    };
    const capped = computeMonthlyTds({
      ...old,
      declarations: { ...EMPTY_DECLARATIONS, sec80cCents: 14_000_000 },
    });
    expect([capped.taxableIncomeCents, capped.annualTaxCents]).toEqual([8 * L, 7_540_000]);
    // EPF alone: 10,00,000 - 50,000 - 21,600 = 9,28,400 -> 98,180 + 3,927.20 -> 1,02,110.
    const epfOnly = computeMonthlyTds(old);
    expect([epfOnly.taxableIncomeCents, epfOnly.annualTaxCents]).toEqual([92_840_000, 10_211_000]);
  });

  it('TY 2026-27 uses the same slabs (secondary source) and an unknown tax year throws', () => {
    expect(computeMonthlyTds({ ...base, taxYear: '2026-27' }).annualTaxCents).toBe(9_750_000);
    expect(computeMonthlyTds({ ...base, taxYear: '2026-27' }).ruleVersion).toBe('tds-2026-27');
    expect(() => computeMonthlyTds({ ...base, taxYear: '2027-28' })).toThrow(/no version/);
  });

  it('T9 new, final pay month (finance review F1): the whole balance is deducted, 25,503', () => {
    // Worked case from pr-b6/finrev.md (FY 2025-26): Rs 1,00,000 a month Apr-Dec,
    // Rs 3,00,000 from January (January TDS 50,267), leaves 15 Feb: February earns
    // 15/28 x 3,00,000 = 1,60,714. Projection 12,00,000 + 1,60,714 = 13,60,714 ->
    // taxable 12,85,710 -> 20,000 + 40,000 + 12,856.50 = 72,856.50 (above 12 L, so
    // no rebate; marginal relief does not bind) + 4% cess -> 75,770. Balance 25,503.
    const leaver = {
      ...base,
      monthIndex: 10,
      postedGrossToDateCents: 120_000_000,
      tdsToDateCents: 5_026_700,
      currentGrossCents: 16_071_400,
      projectedMonthlyGrossCents: 0,
    };
    const r = computeMonthlyTds({ ...leaver, finalPayMonth: true });
    expect([
      r.projectedGrossCents,
      r.taxableIncomeCents,
      r.annualTaxCents,
      r.monthlyTdsCents,
    ]).toEqual([136_071_400, 128_571_000, 7_577_000, 2_550_300]);
    // Without the flag the balance is spread over the months left (Feb and March).
    expect(computeMonthlyTds(leaver).monthlyTdsCents).toBe(1_275_200);
  });

  it('TDS already deducted above the annual tax never goes negative', () => {
    const r = computeMonthlyTds({
      ...base,
      monthIndex: 6,
      postedGrossToDateCents: 0,
      tdsToDateCents: 99 * L,
    });
    expect(r.monthlyTdsCents).toBe(0);
  });
});
