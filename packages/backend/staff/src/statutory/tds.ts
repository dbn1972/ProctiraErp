/**
 * PR-B6 TDS on salary: annual tax projection and the monthly deduction.
 * Values from rules/tds.json (per tax year). Money in integer paise.
 * Needs CA verification.
 *
 * Projection = previous-employer income + gross posted earlier this tax year + this
 * month's gross + this month's full gross x the months left after it.
 * Deductions: the regime's standard deduction; old regime also professional tax,
 * 80C (declared + employee EPF, capped), 80D, HRA exemption and other declared amounts.
 * Taxable income is rounded to the nearest Rs 10; slab tax less the s.87A rebate (new
 * regime with marginal relief); plus cess; rounded to the nearest Rs 10.
 * Monthly TDS = (annual tax - TDS already deducted, here and by a previous employer)
 * / months left including this one, nearest rupee, never negative. In the final pay
 * month (`finalPayMonth`, e.g. a leaver) no later run exists, so the whole balance is
 * deducted (finance review F1).
 * Surcharge is not computed: above the threshold the row is flagged and no TDS is
 * deducted automatically.
 */
import { tdsRuleFor, type TaxSlab } from './rule-registry.js';

export type TaxRegime = 'new' | 'old';

export interface TdsDeclarations {
  sec80cCents: number;
  sec80dCents: number;
  hraExemptCents: number;
  otherCents: number;
  previousEmployerIncomeCents: number;
  previousEmployerTdsCents: number;
}

export interface TdsInput {
  taxYear: string;
  regime: TaxRegime;
  /** 0 = April ... 11 = March. */
  monthIndex: number;
  postedGrossToDateCents: number;
  tdsToDateCents: number;
  currentGrossCents: number;
  projectedMonthlyGrossCents: number;
  declarations: TdsDeclarations;
  ptAnnualCents: number;
  epfEeAnnualCents: number;
  /**
   * True when this is the employee's last pay month with this employer (offboarded inside
   * the month): the whole remaining balance is deducted instead of being spread over the
   * months left in the tax year.
   */
  finalPayMonth?: boolean;
}

export interface TdsResult {
  projectedGrossCents: number;
  taxableIncomeCents: number;
  annualTaxCents: number;
  monthlyTdsCents: number;
  flags: string[];
  ruleVersion: string;
}

export const EMPTY_DECLARATIONS: TdsDeclarations = {
  sec80cCents: 0,
  sec80dCents: 0,
  hraExemptCents: 0,
  otherCents: 0,
  previousEmployerIncomeCents: 0,
  previousEmployerTdsCents: 0,
};

export const TDS_SURCHARGE_FLAG = 'tds: manual computation required (surcharge not computed)';

function roundNearest(value: number, step: number): number {
  return Math.round(value / step) * step;
}

function slabTax(slabs: readonly TaxSlab[], income: number): number {
  let tax = 0;
  let lower = 0;
  for (const slab of slabs) {
    const upper = slab.upToCents ?? Number.POSITIVE_INFINITY;
    const portion = Math.max(0, Math.min(income, upper) - lower);
    tax += (portion * slab.rateBp) / 10_000;
    if (income <= upper) break;
    lower = upper;
  }
  return tax;
}

/** PR-B7: the parts of the annual tax, for Form 130/16 Part B. Paise, not rounded. */
export interface AnnualTaxBreakdown {
  slabTaxCents: number;
  /** s.87A rebate, including marginal relief on the new regime. */
  rebateCents: number;
  cessCents: number;
  /** Slab tax - rebate + cess, rounded to the rule's step (nearest Rs 10). */
  totalCents: number;
}

/** Slab tax, rebate and cess on a taxable income (the steps of {@link annualTaxFor}). */
export function annualTaxBreakdown(
  taxYear: string,
  regime: TaxRegime,
  taxableCents: number,
): AnnualTaxBreakdown {
  const rule = tdsRuleFor(taxYear);
  const r = rule.regimes[regime];
  const gross = slabTax(r.slabs, taxableCents);
  let tax = gross;
  if (taxableCents <= r.rebate.maxTaxableCents) {
    tax -= Math.min(tax, r.rebate.maxRebateCents);
  } else if (r.rebate.marginalRelief) {
    tax = Math.min(tax, taxableCents - r.rebate.maxTaxableCents);
  }
  const cess = (tax * rule.cessBp) / 10_000;
  return {
    slabTaxCents: gross,
    rebateCents: gross - tax,
    cessCents: cess,
    totalCents: roundNearest(tax + cess, rule.roundTaxToCents),
  };
}

/** Annual tax (after rebate, with cess, nearest Rs 10) on a taxable income. */
export function annualTaxFor(taxYear: string, regime: TaxRegime, taxableCents: number): number {
  return annualTaxBreakdown(taxYear, regime, taxableCents).totalCents;
}

/** PR-B7: the deductions from salary income, item by item (Form 130/16 Part B). */
export interface SalaryDeductions {
  standardDeductionCents: number;
  /** Professional tax (old regime only). */
  professionalTaxCents: number;
  /** 80C: declared plus employee EPF, capped (old regime only). */
  sec80cCents: number;
  sec80dCents: number;
  hraExemptCents: number;
  otherCents: number;
  totalCents: number;
}

/** The deductions {@link computeMonthlyTds} applies, by regime. */
export function salaryDeductions(
  taxYear: string,
  regime: TaxRegime,
  d: TdsDeclarations,
  ptAnnualCents: number,
  epfEeAnnualCents: number,
): SalaryDeductions {
  const r = tdsRuleFor(taxYear).regimes[regime];
  const out: SalaryDeductions = {
    standardDeductionCents: r.standardDeductionCents,
    professionalTaxCents: r.allowsProfessionalTax ? ptAnnualCents : 0,
    sec80cCents: 0,
    sec80dCents: 0,
    hraExemptCents: 0,
    otherCents: 0,
    totalCents: 0,
  };
  if (r.allowsChapterVIA) {
    out.sec80cCents = Math.min(r.sec80cCapCents ?? 0, d.sec80cCents + epfEeAnnualCents);
    out.sec80dCents = d.sec80dCents;
    out.hraExemptCents = d.hraExemptCents;
    out.otherCents = d.otherCents;
  }
  out.totalCents =
    out.standardDeductionCents +
    out.professionalTaxCents +
    out.sec80cCents +
    out.sec80dCents +
    out.hraExemptCents +
    out.otherCents;
  return out;
}

export function computeMonthlyTds(input: TdsInput): TdsResult {
  const rule = tdsRuleFor(input.taxYear);
  if (!Number.isInteger(input.monthIndex) || input.monthIndex < 0 || input.monthIndex > 11) {
    throw new Error(`computeMonthlyTds: monthIndex ${input.monthIndex} out of range`);
  }
  const d = input.declarations;
  const monthsLeft = 12 - input.monthIndex;
  const projectedGross =
    d.previousEmployerIncomeCents +
    input.postedGrossToDateCents +
    input.currentGrossCents +
    input.projectedMonthlyGrossCents * (monthsLeft - 1);
  const deductions = salaryDeductions(
    input.taxYear,
    input.regime,
    d,
    input.ptAnnualCents,
    input.epfEeAnnualCents,
  ).totalCents;
  const taxable = roundNearest(Math.max(0, projectedGross - deductions), rule.roundIncomeToCents);
  const base = {
    projectedGrossCents: projectedGross,
    taxableIncomeCents: taxable,
    ruleVersion: rule.version,
  };
  if (taxable > rule.surchargeThresholdCents) {
    return { ...base, annualTaxCents: 0, monthlyTdsCents: 0, flags: [TDS_SURCHARGE_FLAG] };
  }
  const annualTax = annualTaxFor(input.taxYear, input.regime, taxable);
  const due = annualTax - input.tdsToDateCents - d.previousEmployerTdsCents;
  const divisor = input.finalPayMonth ? 1 : monthsLeft;
  const monthly = Math.max(0, roundNearest(due / divisor, 100));
  return { ...base, annualTaxCents: annualTax, monthlyTdsCents: monthly, flags: [] };
}
