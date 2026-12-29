/**
 * PR-B7 EPF ECR golden lines (failing first). Each vector reuses a PR-B6 EPF vector
 * (statutory/epf.test.ts, provenance there) and checks the exact ECR line: field order,
 * `#~#` separator, whole-rupee amounts. Field order from secondary sources; format
 * unverified against official spec; needs CA verification.
 */
import { describe, expect, it } from 'vitest';
import { computeEpf } from '../epf.js';
import { block, profile, row } from './test-fixtures.js';
import { buildEpfEcr, ecrLineText, ecrMemberName } from './epf-ecr.js';

function epfBlock(
  month: string,
  basic: number,
  paid: number,
  days: number,
  gross: number,
  lop = 0,
) {
  const e = computeEpf({
    month,
    basicDaCents: basic,
    paidDays: paid,
    daysInMonth: days,
    ageYears: 40,
    epsEligible: true,
    restrictToCeiling: true,
  });
  return block({
    epfWagesCents: e.epfWagesCents,
    epsWagesCents: e.epsWagesCents,
    edliWagesCents: e.edliWagesCents,
    epfEmployeeCents: e.eeCents,
    epsCents: e.epsCents,
    epfEmployerCents: e.erCents,
    ncpDays: e.ncpDays,
    taxableGrossCents: gross - lop,
    ruleVersions: { epf: e.ruleVersions, esi: null, tds: null, settings: 1 },
  });
}

const UAN1 = '100200300401';
const UAN2 = '100200300402';
const UAN3 = '100200300403';

describe('EPF ECR lines (golden, derived from PR-B6 vectors)', () => {
  it('E1 (derived): basic+DA 15,000, Oct 2026, full month', () => {
    const r = buildEpfEcr(
      [row('s1', 'Asha Rao', 2_000_000, epfBlock('2026-10', 1_500_000, 31, 31, 2_000_000))],
      new Map([['s1', profile('s1', { uan: UAN1 })]]),
    );
    expect(r.text).toBe(
      `${UAN1}#~#Asha Rao#~#20000#~#15000#~#15000#~#15000#~#1800#~#1250#~#550#~#0#~#0\n`,
    );
  });

  it('E3 (EPFO FAQ split month via secondary sources): basic+DA 20,000, Sep 2026', () => {
    const r = buildEpfEcr(
      [row('s3', 'Ravi Kumar', 2_000_000, epfBlock('2026-09', 2_000_000, 30, 30, 2_000_000))],
      new Map([['s3', profile('s3', { uan: UAN3 })]]),
    );
    expect(r.lines[0]).toMatchObject({
      epfWages: 17333,
      epfContribution: 2080,
      epsContribution: 1444,
      erContribution: 636,
    });
    expect(ecrLineText(r.lines[0]!)).toBe(
      `${UAN3}#~#Ravi Kumar#~#20000#~#17333#~#17333#~#17333#~#2080#~#1444#~#636#~#0#~#0`,
    );
  });

  it('E5 (secondary worked line): basic+DA 12,000, 30-day month, 3 LOP days', () => {
    const r = buildEpfEcr(
      [
        row(
          's5',
          'Meena Iyer',
          1_200_000,
          epfBlock('2026-11', 1_200_000, 27, 30, 1_200_000, 120_000),
        ),
      ],
      new Map([['s5', profile('s5', { uan: UAN2 })]]),
    );
    expect(r.text).toBe(
      `${UAN2}#~#Meena Iyer#~#10800#~#10800#~#10800#~#10800#~#1296#~#900#~#396#~#3#~#0\n`,
    );
    expect(r.totals).toMatchObject({
      members: 1,
      epfContribution: 1296,
      epsContribution: 900,
      erContribution: 396,
    });
  });

  it('lists only PF members, in staff order, and skips rows without a statutory block', () => {
    const r = buildEpfEcr(
      [
        row('b', 'B', 2_000_000, epfBlock('2026-10', 1_500_000, 31, 31, 2_000_000)),
        row('a', 'A', 2_000_000, epfBlock('2026-10', 1_500_000, 31, 31, 2_000_000)),
        row('c', 'C', 2_000_000),
        row('d', 'D', 2_000_000, block({ taxableGrossCents: 2_000_000 })),
      ],
      new Map([
        ['a', profile('a', { uan: UAN1 })],
        ['b', profile('b', { uan: UAN2 })],
        ['d', profile('d', { pfEnrolled: false })],
      ]),
    );
    expect(r.lines.map((l) => l.staffId)).toEqual(['a', 'b']);
    expect(r.text.split('\n')).toHaveLength(3);
  });

  it('refuses (422) when a PF member has no UAN, listing staff ids only', () => {
    let err: unknown;
    try {
      buildEpfEcr(
        [row('s1', 'Asha Rao', 2_000_000, epfBlock('2026-10', 1_500_000, 31, 31, 2_000_000))],
        new Map([['s1', profile('s1', { uan: null })]]),
      );
    } catch (e) {
      err = e;
    }
    expect(err).toMatchObject({ statusCode: 422, code: 'STATUTORY_DATA_MISSING' });
    expect(JSON.stringify(err)).not.toContain('Asha');
    expect((err as { errors: Array<{ message: string }> }).errors.map((x) => x.message)).toEqual([
      's1',
    ]);
  });

  it('member names cannot break the separator or the line model', () => {
    expect(ecrMemberName('  A#~#B\nC\t~D ')).toBe('A B C D');
    expect(ecrMemberName('=cmd|x')).toBe('cmd x');
  });
});
