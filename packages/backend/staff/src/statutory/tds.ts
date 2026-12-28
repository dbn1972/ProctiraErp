/** PR-B6 TDS-on-salary calculator (stub for the failing-first run). */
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
  monthIndex: number;
  postedGrossToDateCents: number;
  tdsToDateCents: number;
  currentGrossCents: number;
  projectedMonthlyGrossCents: number;
  declarations: TdsDeclarations;
  ptAnnualCents: number;
  epfEeAnnualCents: number;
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
export function annualTaxFor(_taxYear: string, _regime: TaxRegime, _taxableCents: number): number {
  throw new Error('not implemented');
}
export function computeMonthlyTds(_input: TdsInput): TdsResult {
  throw new Error('not implemented');
}
