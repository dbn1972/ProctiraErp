/**
 * PR-B6 ESI calculator. Values from rules/esi.json. Money in integer paise.
 * Needs CA verification.
 *
 * - Off unless the tenant switches ESI on (coverage of schools depends on the state).
 * - Coverage is decided by the wages at the start of the contribution period
 *   (1 Apr-30 Sep, 1 Oct-31 Mar): above the limit (Rs 21,000; Rs 25,000 for a person
 *   with disability) the employee is not covered for that period; covered at the start
 *   stays covered for the rest of the period even if wages rise.
 * - The employee share is exempt when the average daily wage (wages / paid days) is at
 *   or below Rs 176; the employer share is still due.
 * - Each share is rounded up to the next rupee.
 */
import { esiRuleFor } from './rule-registry.js';

export interface EsiInput {
  month: string;
  wagesCents: number;
  paidDays: number;
  isPwd: boolean;
  /** Monthly wages at the start of the contribution period (or at joining inside it). */
  periodStartWagesCents: number;
  applicable: boolean;
}

export interface EsiResult {
  covered: boolean;
  esiWagesCents: number;
  eeCents: number;
  erCents: number;
  employeeExempt: boolean;
  ruleVersion: string | null;
}

/** First month ('YYYY-MM') of the ESI contribution period containing `month`. */
export function esiContributionPeriodStart(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  if (m >= 4 && m <= 9) return `${y}-04`;
  if (m >= 10) return `${y}-10`;
  return `${y - 1}-10`;
}

function ceilShare(wagesCents: number, rateBp: number): number {
  return Math.ceil((wagesCents * rateBp) / 1_000_000) * 100;
}

export function computeEsi(input: EsiInput): EsiResult {
  const none: EsiResult = {
    covered: false,
    esiWagesCents: 0,
    eeCents: 0,
    erCents: 0,
    employeeExempt: false,
    ruleVersion: null,
  };
  if (!input.applicable) return none;
  const rule = esiRuleFor(`${input.month}-01`);
  const limit = input.isPwd ? rule.pwdWageCeilingCents : rule.wageCeilingCents;
  if (input.periodStartWagesCents > limit) return { ...none, ruleVersion: rule.version };
  const wages = Math.max(0, Math.round(input.wagesCents));
  const exempt =
    wages > 0 && input.paidDays > 0 && wages / input.paidDays <= rule.employeeExemptDailyWageCents;
  return {
    covered: true,
    esiWagesCents: wages,
    eeCents: exempt ? 0 : ceilShare(wages, rule.employeeRateBp),
    erCents: ceilShare(wages, rule.employerRateBp),
    employeeExempt: exempt,
    ruleVersion: rule.version,
  };
}
