/**
 * PR-B7 bonus register for an accounting year (April-March), only when the school switches
 * bonus on with a rate and a calculation ceiling. Central limits from rules/bonus.json.
 * Needs CA verification.
 *
 * Per staff member, from the posted runs of the year:
 * - salary for a month = contract Basic + DA x paid days / days in the month;
 * - a month counts only when the full-month Basic + DA is within the eligibility ceiling
 *   (Rs 21,000), and its salary is capped at the school's calculation ceiling, which may
 *   not be below the s.12 floor of Rs 7,000 (minCalculationCeilingCents);
 * - eligible with at least 30 days worked (paid days over all posted months);
 * - bonus = rate x the capped salaries, nearest rupee.
 */
import { bonusRuleFor, type BonusRule } from '../rule-registry.js';
import type { PayrollStatutorySettings } from '../statutory-store.js';

import { formatRupees } from './form130-part-b.js';
import { StatutoryNotConfiguredError } from './types.js';

export interface BonusConfig {
  ratePercent: number;
  calculationCeilingCents: number;
  rule: BonusRule;
}

/** The school's bonus settings, or 422 "Bonus not configured". */
export function bonusConfig(
  settings: PayrollStatutorySettings | null,
  onDate: string,
): BonusConfig {
  const rule = bonusRuleFor(onDate);
  const b = settings?.bonus;
  if (!b?.applicable || b.ratePercent === undefined || b.calculationCeilingCents === undefined) {
    throw new StatutoryNotConfiguredError(
      'Bonus not configured: switch bonus on and set the rate and calculation ceiling in Payroll statutory settings',
    );
  }
  if (b.ratePercent < rule.minRatePercent || b.ratePercent > rule.maxRatePercent) {
    throw new StatutoryNotConfiguredError(
      `Bonus not configured: the rate must be between ${rule.minRatePercent} and ${rule.maxRatePercent} percent`,
    );
  }
  // s.12 floor (finance review F1): a lower ceiling would pay below the statutory minimum.
  if (b.calculationCeilingCents < rule.minCalculationCeilingCents) {
    throw new StatutoryNotConfiguredError(
      `Bonus not configured: the calculation ceiling must be at least Rs ${formatRupees(rule.minCalculationCeilingCents)} (or the state minimum wage if higher)`,
    );
  }
  return { ratePercent: b.ratePercent, calculationCeilingCents: b.calculationCeilingCents, rule };
}

export interface BonusMonthInput {
  month: string;
  payableDays: number;
  daysInMonth: number;
  /** Full-month Basic + DA of the contract in force that month; null = not entered. */
  basicDaCents: number | null;
}

export interface BonusRow {
  staffId: string;
  name: string;
  monthsPosted: number;
  daysWorked: number;
  monthsCounted: number;
  salaryForBonusCents: number;
  ratePercent: number;
  bonusCents: number;
  eligible: boolean;
  notes: string[];
}

export function computeBonus(
  staff: { staffId: string; name: string; months: readonly BonusMonthInput[] },
  config: BonusConfig,
): BonusRow {
  const notes: string[] = [];
  let salary = 0;
  let counted = 0;
  let missing = 0;
  let over = 0;
  for (const m of staff.months) {
    if (m.basicDaCents === null) {
      missing += 1;
      continue;
    }
    if (m.basicDaCents > config.rule.eligibilityWageCeilingCents) {
      over += 1;
      continue;
    }
    const earned = (m.basicDaCents * m.payableDays) / m.daysInMonth;
    salary += Math.min(earned, config.calculationCeilingCents);
    counted += 1;
  }
  if (missing > 0) notes.push(`Basic + DA not entered for ${missing} month(s)`);
  if (over > 0) notes.push(`${over} month(s) above the eligibility ceiling`);
  const days = staff.months.reduce((a, m) => a + m.payableDays, 0);
  if (days < config.rule.minWorkingDays)
    notes.push(`fewer than ${config.rule.minWorkingDays} days worked`);
  const eligible = days >= config.rule.minWorkingDays && counted > 0;
  const salaryCents = Math.round(salary);
  return {
    staffId: staff.staffId,
    name: staff.name.replace(/\s+/g, ' ').trim(),
    monthsPosted: staff.months.length,
    daysWorked: days,
    monthsCounted: counted,
    salaryForBonusCents: salaryCents,
    ratePercent: config.ratePercent,
    bonusCents: eligible ? Math.round((salary * config.ratePercent) / 100 / 100) * 100 : 0,
    eligible,
    notes,
  };
}
