/**
 * PR-B7 test fixtures: payroll rows with a statutory block built by the PR-B6 engine.
 * Test-only (imported by *.test.ts files).
 */
import { inflateRawSync } from 'node:zlib';

import type { PayrollRow } from '../../hr-service.js';
import type { PayrollStatutoryBlock } from '../payroll-statutory.js';
import type { StaffStatutoryProfile } from '../statutory-store.js';

export function block(overrides: Partial<PayrollStatutoryBlock> = {}): PayrollStatutoryBlock {
  return {
    epfWagesCents: 0,
    epsWagesCents: 0,
    edliWagesCents: 0,
    epfEmployeeCents: 0,
    epsCents: 0,
    epfEmployerCents: 0,
    ncpDays: 0,
    esiWagesCents: 0,
    esiEmployeeCents: 0,
    esiEmployerCents: 0,
    ptCents: 0,
    tdsCents: 0,
    taxableGrossCents: 0,
    notes: [],
    ruleVersions: { epf: null, esi: null, tds: null, settings: null },
    ...overrides,
  };
}

export function row(
  staffId: string,
  name: string,
  grossCents: number,
  statutory?: PayrollStatutoryBlock,
  extra: Partial<PayrollRow> = {},
): PayrollRow {
  const ded = statutory
    ? grossCents - statutory.taxableGrossCents + statutory.epfEmployeeCents + statutory.tdsCents
    : 0;
  return {
    staffId,
    name,
    salaryBand: 'B1',
    daysPresent: 0,
    leaveDays: 0,
    absentDays: 0,
    deductionsPlaceholder: ded,
    deductionsCents: ded,
    grossCents,
    netCents: grossCents - ded,
    payableDays: 30,
    ...(statutory ? { statutory } : {}),
    ...extra,
  };
}

export function profile(
  staffId: string,
  overrides: Partial<StaffStatutoryProfile> = {},
): StaffStatutoryProfile {
  return {
    tenantId: 't1',
    staffId,
    uan: null,
    esiIpNumber: null,
    pan: null,
    pfEnrolled: true,
    epsEligible: true,
    isPwd: false,
    gender: null,
    ptStateCode: null,
    taxRegime: 'new',
    updatedBy: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

/** The worksheet XML of a single-sheet XLSX written by backend-report's buildXlsx. */
export function sheetXml(zip: Buffer): string {
  let offset = 0;
  while (zip.readUInt32LE(offset) === 0x04034b50) {
    const size = zip.readUInt32LE(offset + 18);
    const nameLength = zip.readUInt16LE(offset + 26);
    const extraLength = zip.readUInt16LE(offset + 28);
    const name = zip.toString('utf8', offset + 30, offset + 30 + nameLength);
    const start = offset + 30 + nameLength + extraLength;
    if (name === 'xl/worksheets/sheet1.xml') {
      return inflateRawSync(zip.subarray(start, start + size)).toString('utf8');
    }
    offset = start + size;
  }
  throw new Error('sheet1.xml not found');
}
