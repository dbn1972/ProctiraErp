/** PR-B6 Professional Tax from a tenant slab table (stub for the failing-first run). */
export type PtGender = 'female' | 'male' | 'other';
export interface PtSlab {
  fromCents: number;
  toCents: number | null;
  amountCents: number;
  gender?: PtGender;
  monthOverrides?: Record<string, number>;
}
export const PT_NOT_CONFIGURED = 'PT not configured';
export interface PtResult {
  ptCents: number;
  configured: boolean;
  note: string | null;
}
export function computePt(_input: {
  slabs: readonly PtSlab[] | null | undefined;
  monthlyGrossCents: number;
  month: string;
  gender: PtGender | null;
}): PtResult {
  throw new Error('not implemented');
}
export function ptSlabProblems(_slabs: readonly PtSlab[]): string[] {
  throw new Error('not implemented');
}
