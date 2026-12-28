/** PR-B6 EPF calculator (stub for the failing-first run). */
export interface EpfInput {
  month: string;
  basicDaCents: number;
  paidDays: number;
  daysInMonth: number;
  ageYears: number;
  epsEligible: boolean;
  restrictToCeiling: boolean;
}
export interface EpfResult {
  epfWagesCents: number;
  epsWagesCents: number;
  edliWagesCents: number;
  eeCents: number;
  epsCents: number;
  erCents: number;
  ncpDays: number;
  ruleVersions: string[];
}
export function computeEpf(_input: EpfInput): EpfResult {
  throw new Error('not implemented');
}
