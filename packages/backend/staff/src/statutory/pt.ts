/**
 * PR-B6 Professional Tax from the tenant's own slab table for the staff member's
 * state. No state's rates are shipped (the owner named no state): without a table
 * the deduction is 0 and the row says "PT not configured". Needs CA verification.
 *
 * A table is a list of slabs on monthly gross (paise, both ends inclusive). Slabs
 * without `gender` form the general table; slabs with a gender form that gender's
 * table, which wins for staff of that gender. Each table must start at 0, be
 * contiguous (next from = previous to + 1) and end open-ended. `monthOverrides`
 * replaces the amount in a given month ('02' for February, for example).
 */
export type PtGender = 'female' | 'male' | 'other';

export interface PtSlab {
  fromCents: number;
  toCents: number | null;
  amountCents: number;
  gender?: PtGender;
  monthOverrides?: Record<string, number>;
}

export const PT_NOT_CONFIGURED = 'PT not configured';
export const PT_NO_SLAB = 'PT: no slab for this staff member';

export interface PtResult {
  ptCents: number;
  configured: boolean;
  note: string | null;
}

export function computePt(input: {
  slabs: readonly PtSlab[] | null | undefined;
  monthlyGrossCents: number;
  month: string;
  gender: PtGender | null;
}): PtResult {
  const slabs = input.slabs ?? [];
  if (slabs.length === 0) return { ptCents: 0, configured: false, note: PT_NOT_CONFIGURED };
  const specific = input.gender ? slabs.filter((s) => s.gender === input.gender) : [];
  const table = specific.length > 0 ? specific : slabs.filter((s) => !s.gender);
  const gross = Math.max(0, input.monthlyGrossCents);
  const slab = table.find(
    (s) => gross >= s.fromCents && (s.toCents === null || gross <= s.toCents),
  );
  if (!slab) return { ptCents: 0, configured: true, note: PT_NO_SLAB };
  const override = slab.monthOverrides?.[input.month.slice(5, 7)];
  return { ptCents: override ?? slab.amountCents, configured: true, note: null };
}

const MONTH_KEY = /^(0[1-9]|1[0-2])$/;

function nonNegInt(n: unknown): boolean {
  return typeof n === 'number' && Number.isInteger(n) && n >= 0;
}

/** Validation problems for a slab table (empty = valid). */
export function ptSlabProblems(slabs: readonly PtSlab[]): string[] {
  const problems = new Set<string>();
  const groups = new Map<string, PtSlab[]>();
  for (const s of slabs) {
    if (
      !nonNegInt(s.fromCents) ||
      !nonNegInt(s.amountCents) ||
      (s.toCents !== null && !nonNegInt(s.toCents))
    ) {
      problems.add('amounts must be non-negative integers');
      continue;
    }
    if (s.toCents !== null && s.toCents < s.fromCents) problems.add('toCents must be >= fromCents');
    for (const [k, v] of Object.entries(s.monthOverrides ?? {})) {
      if (!MONTH_KEY.test(k)) problems.add('monthOverrides keys must be 01-12');
      if (!nonNegInt(v)) problems.add('amounts must be non-negative integers');
    }
    const key = s.gender ?? 'general';
    groups.set(key, [...(groups.get(key) ?? []), s]);
  }
  for (const [key, list] of groups) {
    const sorted = [...list].sort((a, b) => a.fromCents - b.fromCents);
    if (sorted[0]!.fromCents !== 0) problems.add(`slabs must start at 0 (${key})`);
    for (let i = 1; i < sorted.length; i += 1) {
      const prev = sorted[i - 1]!;
      if (prev.toCents === null || sorted[i]!.fromCents !== prev.toCents + 1) {
        problems.add(`slabs must be contiguous and must not overlap (${key})`);
      }
    }
    if (sorted[sorted.length - 1]!.toCents !== null) {
      problems.add(`the last slab must be open-ended (${key})`);
    }
  }
  return [...problems];
}
