/**
 * PR-B7 TDS on salary, quarterly data (Form 138 from tax year 2026-27, Form 24Q before)
 * from posted payroll runs. Data for the Return Preparation Utility, not an FVU file.
 * Needs CA verification. Format: formats/tds-quarterly.ts (unverified).
 *
 * - Deductee rows: one per staff member with a statutory block per posted month of the
 *   quarter: PAN, name, month, amount paid (salary counted for TDS, gross - LOP), TDS,
 *   date of payment (last day of the month; actual payment dates are not held), regime.
 * - Salary details (Q4 only): the annual computation per staff member (annual-salary.ts).
 * The regime is the one recorded on each posted block (the regime TDS was deducted under),
 * not today's profile (review R-B1). Blocks posted before it was recorded fall back to
 * the profile with a gap; a year whose months disagree is flagged.
 * A missing PAN does not block the file: the cell is blank and the gap is listed.
 */
import type { PayrollRow } from '../../hr-service.js';
import type { StaffStatutoryProfile, StaffTaxDeclaration } from '../statutory-store.js';
import type { TaxRegime } from '../tds.js';

import { computeAnnualSalary, type AnnualSalary } from './annual-salary.js';
import { rupees, type ReturnGap } from './types.js';

export type TdsQuarter = 'Q1' | 'Q2' | 'Q3' | 'Q4';

export interface PostedMonth {
  month: string;
  runId: string;
  rows: readonly PayrollRow[];
}

/** The three months ('YYYY-MM') of a quarter of tax year 'YYYY-YY' (April start). */
export function quarterMonths(taxYear: string, quarter: TdsQuarter): string[] {
  const start = Number(taxYear.slice(0, 4));
  const q = Number(quarter.slice(1)) - 1;
  return [0, 1, 2].map((i) => {
    const idx = q * 3 + i; // 0 = April
    const y = start + Math.floor((3 + idx) / 12);
    const m = ((3 + idx) % 12) + 1;
    return `${y}-${String(m).padStart(2, '0')}`;
  });
}

/** The twelve months of a tax year. */
export function taxYearMonths(taxYear: string): string[] {
  return (['Q1', 'Q2', 'Q3', 'Q4'] as const).flatMap((q) => quarterMonths(taxYear, q));
}

export function lastDayOf(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
}

export interface TdsDeducteeRow {
  staffId: string;
  pan: string;
  name: string;
  month: string;
  amountPaidCents: number;
  tdsCents: number;
  paymentDate: string;
  regime: string;
}

export function buildTdsDeductees(
  months: readonly PostedMonth[],
  profiles: ReadonlyMap<string, StaffStatutoryProfile>,
): { rows: TdsDeducteeRow[]; gaps: ReturnGap[]; totals: Record<string, number> } {
  const rows: TdsDeducteeRow[] = [];
  const noPan = new Set<string>();
  const noRegime = new Set<string>();
  for (const pm of [...months].sort((a, b) => a.month.localeCompare(b.month))) {
    for (const r of [...pm.rows].sort((a, b) => a.staffId.localeCompare(b.staffId))) {
      const s = r.statutory;
      if (!s) continue;
      const p = profiles.get(r.staffId);
      if (!p?.pan) noPan.add(r.staffId);
      if (!s.taxRegime) noRegime.add(r.staffId);
      rows.push({
        staffId: r.staffId,
        pan: p?.pan ?? '',
        name: r.name.replace(/\s+/g, ' ').trim(),
        month: pm.month,
        amountPaidCents: s.taxableGrossCents,
        tdsCents: s.tdsCents,
        paymentDate: lastDayOf(pm.month),
        regime: s.taxRegime ?? p?.taxRegime ?? 'new',
      });
    }
  }
  return {
    rows,
    gaps: [
      ...[...noPan].sort().map((staffId) => ({
        staffId,
        field: 'pan',
        reason: 'PAN not on file (higher-rate rule not applied)',
      })),
      ...[...noRegime].sort().map((staffId) => ({
        staffId,
        field: 'taxRegime',
        reason: 'tax regime not recorded on a posted run; current profile regime shown',
      })),
    ],
    totals: {
      rows: rows.length,
      deductees: new Set(rows.map((r) => r.staffId)).size,
      amountPaid: rupees(rows.reduce((a, r) => a + r.amountPaidCents, 0)),
      tds: rupees(rows.reduce((a, r) => a + r.tdsCents, 0)),
    },
  };
}

export interface SalaryDetailRow {
  staffId: string;
  pan: string;
  name: string;
  annual: AnnualSalary;
}

/** Per staff member with a statutory block in the posted months of the tax year. */
export function buildSalaryDetails(
  taxYear: string,
  months: readonly PostedMonth[],
  profiles: ReadonlyMap<string, StaffStatutoryProfile>,
  declarations: ReadonlyMap<string, StaffTaxDeclaration>,
): { rows: SalaryDetailRow[]; gaps: ReturnGap[] } {
  const byStaff = new Map<
    string,
    { name: string; blocks: NonNullable<PayrollRow['statutory']>[] }
  >();
  for (const pm of [...months].sort((a, b) => a.month.localeCompare(b.month))) {
    for (const r of pm.rows) {
      if (!r.statutory) continue;
      const e = byStaff.get(r.staffId) ?? { name: r.name, blocks: [] };
      e.name = r.name;
      e.blocks.push(r.statutory);
      byStaff.set(r.staffId, e);
    }
  }
  const gaps: ReturnGap[] = [];
  const rows = [...byStaff]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([staffId, e]) => {
      const p = profiles.get(staffId);
      if (!p?.pan)
        gaps.push({
          staffId,
          field: 'pan',
          reason: 'PAN not on file (higher-rate rule not applied)',
        });
      const regime = yearRegime(e.blocks, p?.taxRegime ?? 'new');
      if (regime.gap) gaps.push({ staffId, field: 'taxRegime', reason: regime.gap });
      const annual = computeAnnualSalary({
        taxYear,
        regime: regime.regime,
        blocks: e.blocks,
        declaration: declarations.get(staffId) ?? null,
      });
      if (regime.flag) annual.flags.push(regime.flag);
      return {
        staffId,
        pan: p?.pan ?? '',
        name: e.name.replace(/\s+/g, ' ').trim(),
        annual,
      };
    });
  return { rows, gaps };
}

/**
 * The regime of a tax year from its posted blocks (in month order): the latest recorded
 * regime; today's profile regime only when no block records one. Flags missing or
 * disagreeing records (review R-B1). Needs CA verification.
 */
export function yearRegime(
  blocks: readonly NonNullable<PayrollRow['statutory']>[],
  profileRegime: TaxRegime,
): { regime: TaxRegime; flag: string | null; gap: string | null } {
  const recorded = blocks.map((b) => b.taxRegime).filter((r): r is TaxRegime => Boolean(r));
  const missing = blocks.length - recorded.length;
  if (recorded.length === 0) {
    return {
      regime: profileRegime,
      flag: `tax regime not recorded on the posted runs; current profile regime (${profileRegime}) used`,
      gap: 'tax regime not recorded on the posted runs; current profile regime used',
    };
  }
  const regime = recorded[recorded.length - 1]!;
  const old = recorded.filter((r) => r === 'old').length;
  if (old > 0 && old < recorded.length) {
    return {
      regime,
      flag: `tax regime differs between posted months (old: ${old}, new: ${recorded.length - old}); latest recorded regime (${regime}) used; CA to confirm`,
      gap: 'tax regime differs between posted months of the tax year',
    };
  }
  if (missing > 0) {
    return {
      regime,
      flag: `tax regime not recorded on ${missing} of ${blocks.length} posted months; regime recorded on the other months (${regime}) used`,
      gap: 'tax regime not recorded on a posted run; regime of the other months used',
    };
  }
  return { regime, flag: null, gap: null };
}

/** One spreadsheet row of the salary details (whole rupees). */
export function salaryDetailCells(r: SalaryDetailRow): string[] {
  const a = r.annual;
  const n = (c: number | null | undefined) =>
    c === null || c === undefined ? '' : String(rupees(c));
  return [
    r.pan,
    r.name,
    a.regime,
    String(a.monthsPosted),
    n(a.grossSalaryCents),
    n(a.previousEmployerIncomeCents),
    n(a.deductions.standardDeductionCents),
    n(a.deductions.professionalTaxCents),
    n(a.deductions.sec80cCents),
    n(a.deductions.sec80dCents),
    n(a.deductions.hraExemptCents),
    n(a.deductions.otherCents),
    n(a.taxableIncomeCents),
    n(a.tax?.slabTaxCents),
    n(a.tax?.rebateCents),
    n(a.tax?.cessCents),
    n(a.taxPayableCents),
    n(a.tdsDeductedCents),
    n(a.previousEmployerTdsCents),
    a.flags.join('; '),
  ];
}
