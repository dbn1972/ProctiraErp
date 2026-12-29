/**
 * PR-B6: statutory deductions for one payroll register row (staff with a statutory
 * profile only). Pure: the caller loads the profile, settings version, declaration and
 * this tax year's earlier posted rows. Money in integer paise. Needs CA verification.
 *
 * - EPF on Basic + DA (contract `basicDaCents`; the contract gross when not entered,
 *   with a note) pro-rated by payable days, only when the profile is PF-enrolled.
 * - ESI on earned gross (gross - LOP) when the tenant switched ESI on.
 * - PT from the tenant's slab table for the profile's state; none -> "PT not configured".
 * - TDS from the tax-year projection over earlier posted runs of the year.
 * Deductions never exceed gross: when they would, TDS, then PT, then ESI, then EPF is
 * reduced and the row says "deductions capped at gross".
 */
import { computeEpf } from './epf.js';
import { computeEsi } from './esi.js';
import { computePt } from './pt.js';
import { taxYearMonthIndex, taxYearOfMonth } from './rule-registry.js';
import type {
  StaffStatutoryProfile,
  StaffTaxDeclaration,
  StatutorySettingsVersion,
} from './statutory-store.js';
import { computeMonthlyTds, EMPTY_DECLARATIONS, type TaxRegime } from './tds.js';

export interface PayrollStatutoryBlock {
  epfWagesCents: number;
  epsWagesCents: number;
  edliWagesCents: number;
  epfEmployeeCents: number;
  epsCents: number;
  epfEmployerCents: number;
  ncpDays: number;
  esiWagesCents: number;
  esiEmployeeCents: number;
  esiEmployerCents: number;
  ptCents: number;
  tdsCents: number;
  /** Salary income counted for TDS this month (gross - LOP). */
  taxableGrossCents: number;
  /**
   * PR-B7 (review R-B1): the profile regime TDS was computed under this month, so returns
   * for a past tax year use it rather than today's profile. Absent on blocks posted
   * before it was recorded; the returns then fall back to the profile and list a gap.
   */
  taxRegime?: TaxRegime;
  notes: string[];
  ruleVersions: {
    epf: string[] | null;
    esi: string | null;
    tds: string | null;
    settings: number | null;
  };
}

/** Earlier posted months of the same tax year, summed per staff member. */
export interface TdsHistory {
  postedGrossCents: number;
  tdsCents: number;
  epfEmployeeCents: number;
  ptCents: number;
}

export const EMPTY_TDS_HISTORY: TdsHistory = {
  postedGrossCents: 0,
  tdsCents: 0,
  epfEmployeeCents: 0,
  ptCents: 0,
};

export interface RowStatutoryInput {
  month: string;
  daysInMonth: number;
  profile: StaffStatutoryProfile;
  settings: StatutorySettingsVersion | null;
  dateOfBirth: string;
  basicDaCents: number | null;
  fullMonthGrossCents: number;
  grossCents: number;
  lopCents: number;
  paidDays: number;
  /**
   * True when the staff member is offboarded inside the month, whatever the proration
   * policy: no projection after it, and TDS deducts the whole remaining balance because
   * no later run includes them (finance review F1).
   */
  leavesThisMonth: boolean;
  esiPeriodStartWagesCents: number;
  declaration: StaffTaxDeclaration | null;
  history: TdsHistory;
}

/** Whole years of age on `onDate` (YYYY-MM-DD). */
export function ageOn(dateOfBirth: string, onDate: string): number {
  const [by, bm, bd] = dateOfBirth.slice(0, 10).split('-').map(Number) as [number, number, number];
  const [y, m, d] = onDate.split('-').map(Number) as [number, number, number];
  return y - by - (m < bm || (m === bm && d < bd) ? 1 : 0);
}

export function computeRowStatutory(input: RowStatutoryInput): PayrollStatutoryBlock {
  const notes: string[] = [];
  const settings = input.settings?.settings ?? {};
  const monthStart = `${input.month}-01`;
  const earned = Math.max(0, input.grossCents - input.lopCents);

  let epf = {
    epfWagesCents: 0,
    epsWagesCents: 0,
    edliWagesCents: 0,
    eeCents: 0,
    epsCents: 0,
    erCents: 0,
    ncpDays: 0,
    ruleVersions: null as string[] | null,
  };
  if (input.profile.pfEnrolled) {
    if (input.basicDaCents === null) notes.push('epf: Basic + DA not entered; contract gross used');
    epf = computeEpf({
      month: input.month,
      basicDaCents: input.basicDaCents ?? input.fullMonthGrossCents,
      paidDays: input.paidDays,
      daysInMonth: input.daysInMonth,
      ageYears: ageOn(input.dateOfBirth, monthStart),
      epsEligible: input.profile.epsEligible,
      restrictToCeiling: settings.epf?.restrictToCeiling ?? true,
    });
  }

  const esi = computeEsi({
    month: input.month,
    wagesCents: earned,
    paidDays: input.paidDays,
    isPwd: input.profile.isPwd,
    periodStartWagesCents: input.esiPeriodStartWagesCents,
    applicable: Boolean(settings.esi?.applicable),
  });

  let ptCents = 0;
  if (input.profile.ptStateCode) {
    const pt = computePt({
      slabs: settings.pt?.byState?.[input.profile.ptStateCode]?.slabs,
      monthlyGrossCents: earned,
      month: input.month,
      gender: input.profile.gender,
    });
    ptCents = pt.ptCents;
    if (pt.note) notes.push(pt.note);
  } else {
    notes.push('PT not configured');
  }

  const taxYear = taxYearOfMonth(input.month);
  let tdsCents = 0;
  let tdsVersion: string | null = null;
  const monthIndex = taxYearMonthIndex(input.month);
  const monthsLeft = 12 - monthIndex;
  try {
    const d = input.declaration;
    const tds = computeMonthlyTds({
      taxYear,
      regime: input.profile.taxRegime,
      monthIndex,
      postedGrossToDateCents: input.history.postedGrossCents,
      tdsToDateCents: input.history.tdsCents,
      currentGrossCents: earned,
      projectedMonthlyGrossCents: input.leavesThisMonth ? 0 : input.fullMonthGrossCents,
      declarations: d
        ? {
            ...d.declared,
            previousEmployerIncomeCents: d.previousEmployerIncomeCents,
            previousEmployerTdsCents: d.previousEmployerTdsCents,
          }
        : EMPTY_DECLARATIONS,
      ptAnnualCents: input.history.ptCents + ptCents * (input.leavesThisMonth ? 1 : monthsLeft),
      epfEeAnnualCents:
        input.history.epfEmployeeCents + epf.eeCents * (input.leavesThisMonth ? 1 : monthsLeft),
      finalPayMonth: input.leavesThisMonth,
    });
    tdsCents = tds.monthlyTdsCents;
    tdsVersion = tds.ruleVersion;
    notes.push(...tds.flags);
  } catch (err) {
    // Fail visibly, not silently: a tax year with no rule file version deducts no TDS and
    // says so on the row. Any other error stops the payroll run.
    if (!(err instanceof Error) || !/no version for tax year/.test(err.message)) throw err;
    notes.push(`tds: no rule for tax year ${taxYear}; not computed`);
  }

  // Cap at gross: reduce TDS, then PT, then ESI, then EPF (employee shares only).
  const parts = { tds: tdsCents, pt: ptCents, esi: esi.eeCents, epf: epf.eeCents };
  let room = Math.max(0, input.grossCents - input.lopCents);
  const capped: string[] = [];
  for (const key of ['epf', 'esi', 'pt', 'tds'] as const) {
    const take = Math.min(parts[key], room);
    if (take < parts[key]) capped.push(key);
    parts[key] = take;
    room -= take;
  }
  if (capped.length > 0)
    notes.push(`deductions capped at gross (${capped.reverse().join(', ')} reduced)`);

  return {
    epfWagesCents: epf.epfWagesCents,
    epsWagesCents: epf.epsWagesCents,
    edliWagesCents: epf.edliWagesCents,
    epfEmployeeCents: parts.epf,
    epsCents: epf.epsCents,
    epfEmployerCents: epf.erCents,
    ncpDays: epf.ncpDays,
    esiWagesCents: esi.esiWagesCents,
    esiEmployeeCents: parts.esi,
    esiEmployerCents: esi.erCents,
    ptCents: parts.pt,
    tdsCents: parts.tds,
    taxableGrossCents: earned,
    taxRegime: input.profile.taxRegime,
    notes,
    ruleVersions: {
      epf: epf.ruleVersions,
      esi: esi.ruleVersion,
      tds: tdsVersion,
      settings: input.settings?.version ?? null,
    },
  };
}

/** Total employee statutory deduction of a block. */
export function statutoryEmployeeTotal(b: PayrollStatutoryBlock): number {
  return b.epfEmployeeCents + b.esiEmployeeCents + b.ptCents + b.tdsCents;
}
