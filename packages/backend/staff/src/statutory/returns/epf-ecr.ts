/**
 * PR-B7 EPF ECR member file from a posted payroll run. Needs CA verification.
 * Format: formats/epf-ecr.ts (format unverified against official spec).
 *
 * One line per PF member with a statutory block on the posted run (PF-enrolled on the
 * profile, or EPF wages on the row): UAN, name, gross wages (gross - LOP), EPF, EPS and
 * EDLI wages, employee EPF, EPS, employer EPF (EE - EPS), NCP days, refund of advances
 * (always 0: not held). Amounts are the PR-B6 engine's values in whole rupees. A member
 * without a UAN refuses the whole file (422), because the portal rejects the line.
 */
import type { PayrollRow } from '../../hr-service.js';
import type { StaffStatutoryProfile } from '../statutory-store.js';

import { EPF_ECR_SEPARATOR } from './formats/epf-ecr.js';
import { rupees, StatutoryDataMissingError, type ReturnGap } from './types.js';

export interface EcrLine {
  staffId: string;
  uan: string;
  name: string;
  grossWages: number;
  epfWages: number;
  epsWages: number;
  edliWages: number;
  epfContribution: number;
  epsContribution: number;
  erContribution: number;
  ncpDays: number;
  refund: number;
}

export interface EcrResult {
  lines: EcrLine[];
  text: string;
  gaps: ReturnGap[];
  totals: Record<string, number>;
}

/** Letters, digits, spaces, dots, apostrophes and hyphens only; separators and controls become spaces. */
export function ecrMemberName(name: string): string {
  return name
    .replace(/[^\p{L}\p{N} .'-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function ecrLineText(line: EcrLine): string {
  return [
    line.uan,
    line.name,
    line.grossWages,
    line.epfWages,
    line.epsWages,
    line.edliWages,
    line.epfContribution,
    line.epsContribution,
    line.erContribution,
    line.ncpDays,
    line.refund,
  ].join(EPF_ECR_SEPARATOR);
}

export function buildEpfEcr(
  rows: readonly PayrollRow[],
  profiles: ReadonlyMap<string, StaffStatutoryProfile>,
): EcrResult {
  const members = rows
    .filter((r) => {
      const s = r.statutory;
      if (!s) return false;
      return profiles.get(r.staffId)?.pfEnrolled === true || s.epfWagesCents > 0;
    })
    .sort((a, b) => a.staffId.localeCompare(b.staffId));
  const missing = members.filter((r) => !profiles.get(r.staffId)?.uan).map((r) => r.staffId);
  if (missing.length > 0) {
    throw new StatutoryDataMissingError(
      `UAN missing for ${missing.length} PF member(s); add it on the staff Statutory tab`,
      missing,
      'uan',
    );
  }
  const gaps: ReturnGap[] = [];
  const lines = members.map((r): EcrLine => {
    const s = r.statutory!;
    const name = ecrMemberName(r.name);
    if (!name)
      gaps.push({ staffId: r.staffId, field: 'name', reason: 'name has no usable letters' });
    return {
      staffId: r.staffId,
      uan: profiles.get(r.staffId)!.uan!,
      name,
      grossWages: rupees(s.taxableGrossCents),
      epfWages: rupees(s.epfWagesCents),
      epsWages: rupees(s.epsWagesCents),
      edliWages: rupees(s.edliWagesCents),
      epfContribution: rupees(s.epfEmployeeCents),
      epsContribution: rupees(s.epsCents),
      erContribution: rupees(s.epfEmployerCents),
      ncpDays: s.ncpDays,
      refund: 0,
    };
  });
  for (const r of members) {
    if (r.statutory!.notes.some((n) => n.startsWith('deductions capped at gross'))) {
      gaps.push({
        staffId: r.staffId,
        field: 'epfContribution',
        reason:
          'deductions were capped at gross on the register; the employee share may be lower than 12%',
      });
    }
  }
  const sum = (k: keyof EcrLine) => lines.reduce((a, l) => a + Number(l[k]), 0);
  return {
    lines,
    text: lines.map((l) => `${ecrLineText(l)}\n`).join(''),
    gaps,
    totals: {
      members: lines.length,
      grossWages: sum('grossWages'),
      epfWages: sum('epfWages'),
      epsWages: sum('epsWages'),
      edliWages: sum('edliWages'),
      epfContribution: sum('epfContribution'),
      epsContribution: sum('epsContribution'),
      erContribution: sum('erContribution'),
    },
  };
}
