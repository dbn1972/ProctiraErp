/**
 * PR-B7 annual salary and tax computation for a tax year from posted payroll runs (actual
 * figures, not the PR-B6 monthly projection). Feeds Form 130/16 Part B and the Q4 salary
 * details of Form 138/24Q. Uses the same deductions and tax steps as the PR-B6 engine
 * (tds.ts salaryDeductions / annualTaxBreakdown). Needs CA verification.
 */
import type { PayrollStatutoryBlock } from '../payroll-statutory.js';
import { tdsRuleFor } from '../rule-registry.js';
import type { StaffTaxDeclaration } from '../statutory-store.js';
import {
  annualTaxBreakdown,
  EMPTY_DECLARATIONS,
  salaryDeductions,
  TDS_SURCHARGE_FLAG,
  type AnnualTaxBreakdown,
  type SalaryDeductions,
  type TaxRegime,
} from '../tds.js';

export interface AnnualSalary {
  taxYear: string;
  regime: TaxRegime;
  monthsPosted: number;
  grossSalaryCents: number;
  previousEmployerIncomeCents: number;
  deductions: SalaryDeductions;
  taxableIncomeCents: number;
  /** Null when the case is flagged for manual computation (surcharge). */
  tax: AnnualTaxBreakdown | null;
  taxPayableCents: number | null;
  tdsDeductedCents: number;
  previousEmployerTdsCents: number;
  /** Tax payable - TDS (this and previous employers); negative = excess deducted. */
  balanceCents: number | null;
  flags: string[];
}

export function computeAnnualSalary(input: {
  taxYear: string;
  regime: TaxRegime;
  blocks: readonly PayrollStatutoryBlock[];
  declaration: StaffTaxDeclaration | null;
}): AnnualSalary {
  const rule = tdsRuleFor(input.taxYear);
  const d = input.declaration
    ? {
        ...input.declaration.declared,
        previousEmployerIncomeCents: input.declaration.previousEmployerIncomeCents,
        previousEmployerTdsCents: input.declaration.previousEmployerTdsCents,
      }
    : EMPTY_DECLARATIONS;
  const sum = (k: keyof PayrollStatutoryBlock) =>
    input.blocks.reduce((a, b) => a + Number(b[k] ?? 0), 0);
  const gross = sum('taxableGrossCents');
  const deductions = salaryDeductions(
    input.taxYear,
    input.regime,
    d,
    sum('ptCents'),
    sum('epfEmployeeCents'),
  );
  const step = rule.roundIncomeToCents;
  const taxable =
    Math.round(Math.max(0, d.previousEmployerIncomeCents + gross - deductions.totalCents) / step) *
    step;
  const flags: string[] = [];
  if (input.blocks.length < 12) {
    flags.push(`${input.blocks.length} of 12 months posted: figures to date`);
  }
  const tdsDeducted = sum('tdsCents');
  const base = {
    taxYear: input.taxYear,
    regime: input.regime,
    monthsPosted: input.blocks.length,
    grossSalaryCents: gross,
    previousEmployerIncomeCents: d.previousEmployerIncomeCents,
    deductions,
    taxableIncomeCents: taxable,
    tdsDeductedCents: tdsDeducted,
    previousEmployerTdsCents: d.previousEmployerTdsCents,
  };
  if (taxable > rule.surchargeThresholdCents) {
    return {
      ...base,
      tax: null,
      taxPayableCents: null,
      balanceCents: null,
      flags: [...flags, TDS_SURCHARGE_FLAG],
    };
  }
  const tax = annualTaxBreakdown(input.taxYear, input.regime, taxable);
  return {
    ...base,
    tax,
    taxPayableCents: tax.totalCents,
    balanceCents: tax.totalCents - tdsDeducted - d.previousEmployerTdsCents,
    flags,
  };
}
