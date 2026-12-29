/**
 * PR-B6 Professional Tax: tenant-supplied slab tables only. Nothing is shipped.
 *
 * Provenance: the `ZZ` table below is a test-only fake state (plan 0.4), not any real
 * state's rates: 0-9,999 -> 0; 10,000-14,999 -> 150; 15,000 and up -> 200, with a
 * February override of 300.
 */
import { describe, expect, it } from 'vitest';

import { computePt, PT_NOT_CONFIGURED, ptSlabProblems, type PtSlab } from './pt.js';

const ZZ: PtSlab[] = [
  { fromCents: 0, toCents: 999_999, amountCents: 0 },
  { fromCents: 1_000_000, toCents: 1_499_999, amountCents: 15_000 },
  { fromCents: 1_500_000, toCents: null, amountCents: 20_000, monthOverrides: { '02': 30_000 } },
];

describe('computePt with a tenant slab table', () => {
  it('picks the slab for the monthly gross', () => {
    expect(
      computePt({ slabs: ZZ, monthlyGrossCents: 900_000, month: '2026-10', gender: null }),
    ).toEqual({
      ptCents: 0,
      configured: true,
      note: null,
    });
    expect(
      computePt({ slabs: ZZ, monthlyGrossCents: 1_200_000, month: '2026-10', gender: null })
        .ptCents,
    ).toBe(15_000);
    expect(
      computePt({ slabs: ZZ, monthlyGrossCents: 999_999, month: '2026-10', gender: null }).ptCents,
    ).toBe(0);
    expect(
      computePt({ slabs: ZZ, monthlyGrossCents: 2_000_000, month: '2026-10', gender: null })
        .ptCents,
    ).toBe(20_000);
  });

  it('applies a month override (February)', () => {
    expect(
      computePt({ slabs: ZZ, monthlyGrossCents: 2_000_000, month: '2027-02', gender: null })
        .ptCents,
    ).toBe(30_000);
  });

  it('no table -> PT 0 and "PT not configured"', () => {
    for (const slabs of [undefined, null, []]) {
      expect(
        computePt({ slabs, monthlyGrossCents: 2_000_000, month: '2026-10', gender: null }),
      ).toEqual({
        ptCents: 0,
        configured: false,
        note: PT_NOT_CONFIGURED,
      });
    }
    expect(PT_NOT_CONFIGURED).toBe('PT not configured');
  });

  it('a gender-specific table wins for that gender; others use the general table', () => {
    const slabs: PtSlab[] = [
      ...ZZ,
      { fromCents: 0, toCents: null, amountCents: 0, gender: 'female' },
    ];
    expect(
      computePt({ slabs, monthlyGrossCents: 2_000_000, month: '2026-10', gender: 'female' })
        .ptCents,
    ).toBe(0);
    expect(
      computePt({ slabs, monthlyGrossCents: 2_000_000, month: '2026-10', gender: 'male' }).ptCents,
    ).toBe(20_000);
    expect(
      computePt({ slabs, monthlyGrossCents: 2_000_000, month: '2026-10', gender: null }).ptCents,
    ).toBe(20_000);
  });

  it('only gender-specific slabs and no match -> 0 with a note', () => {
    const slabs: PtSlab[] = [{ fromCents: 0, toCents: null, amountCents: 20_000, gender: 'male' }];
    const r = computePt({
      slabs,
      monthlyGrossCents: 2_000_000,
      month: '2026-10',
      gender: 'female',
    });
    expect(r).toEqual({ ptCents: 0, configured: true, note: 'PT: no slab for this staff member' });
  });
});

describe('ptSlabProblems (input validation)', () => {
  it('accepts the ZZ table', () => {
    expect(ptSlabProblems(ZZ)).toEqual([]);
  });

  it('rejects overlap, gaps, negatives, inverted ranges and bad month keys', () => {
    expect(ptSlabProblems([ZZ[0]!, { ...ZZ[1]!, fromCents: 999_000 }, ZZ[2]!])).toContain(
      'slabs must be contiguous and must not overlap (general)',
    );
    expect(ptSlabProblems([ZZ[0]!, { ...ZZ[1]!, fromCents: 1_000_100 }, ZZ[2]!])).toContain(
      'slabs must be contiguous and must not overlap (general)',
    );
    expect(ptSlabProblems([{ fromCents: 0, toCents: null, amountCents: -1 }])).toContain(
      'amounts must be non-negative integers',
    );
    expect(
      ptSlabProblems([
        { fromCents: 0, toCents: 10, amountCents: 0 },
        { fromCents: 11, toCents: 5, amountCents: 0 },
      ]),
    ).toContain('toCents must be >= fromCents');
    expect(
      ptSlabProblems([
        { fromCents: 0, toCents: null, amountCents: 0, monthOverrides: { '13': 1 } },
      ]),
    ).toContain('monthOverrides keys must be 01-12');
    expect(ptSlabProblems([{ fromCents: 100, toCents: null, amountCents: 0 }])).toContain(
      'slabs must start at 0 (general)',
    );
    expect(ptSlabProblems([{ fromCents: 0, toCents: 100, amountCents: 0 }])).toContain(
      'the last slab must be open-ended (general)',
    );
  });
});
