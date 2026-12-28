/** PR-B6 ESI calculator (stub for the failing-first run). */
export interface EsiInput {
  month: string;
  wagesCents: number;
  paidDays: number;
  isPwd: boolean;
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
export function computeEsi(_input: EsiInput): EsiResult {
  throw new Error('not implemented');
}
export function esiContributionPeriodStart(_month: string): string {
  throw new Error('not implemented');
}
