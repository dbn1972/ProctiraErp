/**
 * PR-B6: the versioned rule files load, are contiguous, cite a source, and fail closed.
 */
import { describe, expect, it } from 'vitest';

import {
  assertContiguousVersions,
  EPF_RULES,
  epfCeilingSegments,
  epfRuleFor,
  ESI_RULES,
  esiRuleFor,
  TDS_RULES,
  taxYearMonthIndex,
  taxYearOfMonth,
  tdsRuleFor,
} from './rule-registry.js';

const src = {
  title: 't',
  url: 'https://example.invalid',
  retrievedOn: '2026-12-28',
  status: 's',
  note: '',
};

describe('statutory rule registry (PR-B6)', () => {
  it('every version of every rule cites a source URL', () => {
    for (const v of [...EPF_RULES, ...ESI_RULES, ...TDS_RULES]) {
      expect(v.source.url, v.version).toMatch(/^https:\/\//);
      expect(v.source.retrievedOn, v.version).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it('EPF ceiling is Rs 15,000 to 16-09-2026 and Rs 25,000 from 17-09-2026', () => {
    expect(epfRuleFor('2026-09-16').wageCeilingCents).toBe(1_500_000);
    expect(epfRuleFor('2026-09-17').wageCeilingCents).toBe(2_500_000);
    expect(epfRuleFor('2030-01-01').wageCeilingCents).toBe(2_500_000);
  });

  it('Sep 2026 splits into 16 days at 15,000 and 14 days at 25,000', () => {
    const segs = epfCeilingSegments('2026-09');
    expect(segs.map((s) => [s.from, s.to, s.days, s.rule.wageCeilingCents])).toEqual([
      ['2026-09-01', '2026-09-16', 16, 1_500_000],
      ['2026-09-17', '2026-09-30', 14, 2_500_000],
    ]);
    expect(epfCeilingSegments('2026-10')).toHaveLength(1);
    expect(epfCeilingSegments('2026-08')[0]?.rule.wageCeilingCents).toBe(1_500_000);
  });

  it('ESI rates 0.75% / 3.25% with Rs 21,000 and Rs 25,000 (PwD) limits', () => {
    const r = esiRuleFor('2026-10-01');
    expect([r.employeeRateBp, r.employerRateBp, r.wageCeilingCents, r.pwdWageCeilingCents]).toEqual(
      [75, 325, 2_100_000, 2_500_000],
    );
    expect(r.employeeExemptDailyWageCents).toBe(17_600);
  });

  it('dates before the first version and unknown tax years throw', () => {
    expect(() => epfRuleFor('2014-08-31')).toThrow(/no version/);
    expect(() => esiRuleFor('2019-06-30')).toThrow(/no version/);
    expect(() => tdsRuleFor('2027-28')).toThrow(/no version for tax year 2027-28/);
    expect(tdsRuleFor('2026-27').certificateForm).toBe('Form 130');
    expect(tdsRuleFor('2025-26').quarterlyForm).toBe('24Q');
  });

  it('rejects gaps, overlaps and missing sources', () => {
    const a = { version: 'a', effectiveFrom: '2020-01-01', effectiveTo: '2020-12-31', source: src };
    const gap = { version: 'b', effectiveFrom: '2021-01-02', effectiveTo: null, source: src };
    const overlap = { version: 'b', effectiveFrom: '2020-12-31', effectiveTo: null, source: src };
    const ok = { version: 'b', effectiveFrom: '2021-01-01', effectiveTo: null, source: src };
    expect(() => assertContiguousVersions('x', [a, gap], { openEnded: true })).toThrow(
      /gap or overlap/,
    );
    expect(() => assertContiguousVersions('x', [a, overlap], { openEnded: true })).toThrow(
      /gap or overlap/,
    );
    expect(() => assertContiguousVersions('x', [a, ok], { openEnded: true })).not.toThrow();
    expect(() =>
      assertContiguousVersions('x', [{ ...ok, source: { ...src, url: '' } }], { openEnded: true }),
    ).toThrow(/no source/);
  });

  it('tax year and month index follow April-March', () => {
    expect(taxYearOfMonth('2026-04')).toBe('2026-27');
    expect(taxYearOfMonth('2027-03')).toBe('2026-27');
    expect(taxYearOfMonth('2026-03')).toBe('2025-26');
    expect(taxYearOfMonth('2099-12')).toBe('2099-00');
    expect(taxYearMonthIndex('2026-04')).toBe(0);
    expect(taxYearMonthIndex('2026-10')).toBe(6);
    expect(taxYearMonthIndex('2027-03')).toBe(11);
  });
});
