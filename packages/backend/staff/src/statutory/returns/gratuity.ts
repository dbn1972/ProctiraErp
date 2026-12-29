/**
 * PR-B7 gratuity provision: a simple liability estimate per staff member as of a date,
 * not an actuarial valuation. Rules from rules/gratuity.json. Needs CA verification.
 *
 * - Service runs from the earliest contract start to the date (inclusive), in calendar
 *   years, months and days. Breaks in service are not detected.
 * - Years counted = completed years, plus one when the part year exceeds six months.
 * - Eligible (payable on separation) after five years, or four years and at least 240
 *   calendar days in the fifth; a fixed-term contract after one year when the rule
 *   version allows it. Death or disablement is not modelled.
 * - Amount = monthly Basic + DA x 15 / 26 x years counted, nearest rupee, capped at the
 *   ceiling. Accrued is shown for everyone; payable only when eligible.
 */
import type { StaffContractType } from '../../hr-store.js';
import { gratuityRuleFor } from '../rule-registry.js';

export interface GratuityInput {
  asOf: string;
  serviceStart: string;
  contractType: StaffContractType;
  monthlyWagesCents: number | null;
}

export interface GratuityResult {
  years: number;
  months: number;
  days: number;
  yearsCounted: number;
  eligible: boolean;
  accruedCents: number | null;
  payableCents: number | null;
  ruleVersion: string;
  notes: string[];
}

const DAY_MS = 86_400_000;

function utc(date: string): number {
  return Date.parse(`${date}T00:00:00.000Z`);
}

/** `date` plus `months` calendar months, clamped to the month's last day. */
function addMonths(date: string, months: number): number {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  return Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), Math.min(d, last));
}

/** Calendar service from `start` to `asOf` inclusive. */
export function serviceLength(
  start: string,
  asOf: string,
): { years: number; months: number; days: number; daysSinceAnniversary: number } {
  const end = utc(asOf) + DAY_MS;
  if (utc(start) >= end) return { years: 0, months: 0, days: 0, daysSinceAnniversary: 0 };
  let total = 0;
  while (addMonths(start, total + 1) <= end) total += 1;
  const days = Math.round((end - addMonths(start, total)) / DAY_MS);
  const years = Math.floor(total / 12);
  const daysSinceAnniversary = Math.round((end - addMonths(start, years * 12)) / DAY_MS);
  return { years, months: total % 12, days, daysSinceAnniversary };
}

export function computeGratuity(input: GratuityInput): GratuityResult {
  const rule = gratuityRuleFor(input.asOf);
  const s = serviceLength(input.serviceStart, input.asOf);
  const partYearOver =
    s.months > rule.roundUpPartYearOverMonths ||
    (s.months === rule.roundUpPartYearOverMonths && s.days > 0);
  const yearsCounted = s.years + (partYearOver ? 1 : 0);
  const fixedTerm =
    input.contractType === 'fixed_term' &&
    rule.fixedTermMinServiceYears !== null &&
    s.years >= rule.fixedTermMinServiceYears;
  const eligible =
    s.years >= rule.minServiceYears ||
    (s.years === rule.minServiceYears - 1 &&
      s.daysSinceAnniversary >= rule.minServicePartYearDays) ||
    fixedTerm;
  const notes: string[] = [];
  if (input.monthlyWagesCents === null) {
    notes.push('Basic + DA not entered on the contract');
    return {
      ...s,
      yearsCounted,
      eligible,
      accruedCents: null,
      payableCents: null,
      ruleVersion: rule.version,
      notes,
    };
  }
  const exact =
    (input.monthlyWagesCents * rule.daysWagesPerYear * yearsCounted) / rule.monthDivisorDays;
  let accrued = Math.round(exact / 100) * 100;
  if (accrued > rule.ceilingCents) {
    accrued = rule.ceilingCents;
    notes.push('capped at the gratuity ceiling');
  }
  if (fixedTerm && s.years < rule.minServiceYears)
    notes.push('fixed-term: eligible after one year');
  return {
    years: s.years,
    months: s.months,
    days: s.days,
    yearsCounted,
    eligible,
    accruedCents: accrued,
    payableCents: eligible ? accrued : 0,
    ruleVersion: rule.version,
    notes,
  };
}
