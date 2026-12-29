/**
 * PR-B7 ESI monthly contribution rows from posted PR-B6 ESI values (vectors S1, S2, S5 of
 * statutory/esi.test.ts). Format unverified against official spec; needs CA verification.
 */
import { describe, expect, it } from 'vitest';
import { block, profile, row } from './test-fixtures.js';
import { buildEsiContribution } from './esi-contribution.js';

const esi = (wages: number, ee: number, er: number) =>
  block({
    esiWagesCents: wages,
    esiEmployeeCents: ee,
    esiEmployerCents: er,
    taxableGrossCents: wages,
    ruleVersions: { epf: null, esi: 'esi-2019-07-01', tds: null, settings: 1 },
  });

describe('ESI contribution rows', () => {
  it('S1/S2/S5 rows carry IP number, name, days and the engine wages; totals add up', () => {
    const r = buildEsiContribution(
      [
        row('a', 'Asha  Rao', 2_000_000, esi(2_000_000, 15_000, 65_000)),
        row('b', 'Ravi', 1_533_300, esi(1_533_300, 11_500, 49_900)),
        row('c', 'Meena', 450_000, esi(450_000, 0, 14_700), { payableDays: 26 }),
        row(
          'd',
          'Not covered',
          3_000_000,
          block({ ruleVersions: { epf: null, esi: 'esi-2019-07-01', tds: null, settings: 1 } }),
        ),
      ],
      new Map([
        ['a', profile('a', { esiIpNumber: '3100000001' })],
        ['b', profile('b', { esiIpNumber: '3100000002' })],
        ['c', profile('c', { esiIpNumber: '3100000003' })],
      ]),
      '2026-10',
      new Map(),
    );
    expect(r.cells).toEqual([
      ['3100000001', 'Asha Rao', '30', '20000', '', ''],
      ['3100000002', 'Ravi', '30', '15333', '', ''],
      ['3100000003', 'Meena', '26', '4500', '', ''],
    ]);
    expect(r.totals).toEqual({
      insuredPersons: 3,
      wages: 39833,
      employeeContribution: 265,
      employerContribution: 1296,
    });
    expect(r.gaps).toEqual([]);
  });

  it('zero paid days and leavers: reason code blank and listed, last working day filled', () => {
    const r = buildEsiContribution(
      [
        row('z', 'Zero', 0, esi(0, 0, 0), { payableDays: 0 }),
        row('l', 'Leaver', 1_000_000, esi(1_000_000, 7_500, 32_500), { payableDays: 15 }),
      ],
      new Map([
        ['z', profile('z', { esiIpNumber: '3100000009' })],
        ['l', profile('l', { esiIpNumber: '3100000008' })],
      ]),
      '2026-10',
      new Map([['l', '2026-10-15']]),
    );
    expect(r.cells[0]).toEqual(['3100000008', 'Leaver', '15', '10000', '', '15/10/2026']);
    expect(r.cells[1]).toEqual(['3100000009', 'Zero', '0', '0', '', '']);
    expect(r.gaps.map((g) => `${g.staffId}:${g.field}`)).toEqual(['l:reasonCode', 'z:reasonCode']);
  });

  it('refuses (422) when an insured person has no IP number', () => {
    expect(() =>
      buildEsiContribution(
        [row('a', 'Asha', 2_000_000, esi(2_000_000, 15_000, 65_000))],
        new Map([['a', profile('a')]]),
        '2026-10',
        new Map(),
      ),
    ).toThrow(/ESI IP number missing/);
  });
});
