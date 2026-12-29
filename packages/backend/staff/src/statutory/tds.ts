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

/** Annual tax (after rebate, with cess, nearest Rs 10) on a taxable income. */
export function annualTaxFor(taxYear: string, regime: TaxRegime, taxableCents: number): number {
  const rule = tdsRuleFor(taxYear);
  const r = rule.regimes[regime];
  let tax = slabTax(r.slabs, taxableCents);
  if (taxableCents <= r.rebate.maxTaxableCents) {
    tax -= Math.min(tax, r.rebate.maxRebateCents);
  } else if (r.rebate.marginalRelief) {
    tax = Math.min(tax, taxableCents - r.rebate.maxTaxableCents);
  }
  const withCess = tax + (tax * rule.cessBp) / 10_000;
  return roundNearest(withCess, rule.roundTaxToCents);
}

export function computeMonthlyTds(input: TdsInput): TdsResult {
  const rule = tdsRuleFor(input.taxYear);
  const r = rule.regimes[input.regime];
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
  let deductions = r.standardDeductionCents;
  if (r.allowsProfessionalTax) deductions += input.ptAnnualCents;
  if (r.allowsChapterVIA) {
    const cap = r.sec80cCapCents ?? 0;
    deductions +=
      Math.min(cap, d.sec80cCents + input.epfEeAnnualCents) +
      d.sec80dCents +
      d.hraExemptCents +
      d.otherCents;
  }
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
