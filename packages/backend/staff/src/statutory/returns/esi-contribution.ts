/**
 * PR-B7 ESI monthly contribution sheet from a posted payroll run. Needs CA verification.
 * Format: formats/esi-contribution.ts (format unverified against official spec).
 *
 * One row per insured person on the run: rows with ESI wages, plus covered staff with
 * an IP number and no paid days. IP number, name, paid days, total monthly wages (the
 * PR-B6 ESI wages), reason code (not held: blank, listed in gaps when days are 0 or the
 * person left), last working day (offboarding date inside the month, DD/MM/YYYY). A row
 * without an IP number refuses the file (422).
 */
import type { PayrollRow } from '../../hr-service.js';
import type { StaffStatutoryProfile } from '../statutory-store.js';

import { ESI_CONTRIBUTION_FORMAT } from './formats/esi-contribution.js';
import { rupeesExact, StatutoryDataMissingError, type ReturnGap } from './types.js';

export interface EsiRow {
  staffId: string;
  ipNumber: string;
  ipName: string;
  days: number;
  wagesCents: number;
  reasonCode: string;
  lastWorkingDay: string;
  employeeCents: number;
  employerCents: number;
}

export interface EsiResult {
  rows: EsiRow[];
  headers: readonly string[];
  cells: string[][];
  numericColumns: boolean[];
  gaps: ReturnGap[];
  totals: Record<string, number>;
}

function ddmmyyyy(date: string): string {
  const [y = '', m = '', d = ''] = date.split('-');
  return `${d}/${m}/${y}`;
}

export function buildEsiContribution(
  rows: readonly PayrollRow[],
  profiles: ReadonlyMap<string, StaffStatutoryProfile>,
  month: string,
  lastWorkingDays: ReadonlyMap<string, string>,
): EsiResult {
  const included = rows
    .filter((r) => {
      const s = r.statutory;
      if (!s) return false;
      if (s.esiWagesCents > 0) return true;
      return (
        s.ruleVersions.esi !== null &&
        r.payableDays === 0 &&
        Boolean(profiles.get(r.staffId)?.esiIpNumber)
      );
    })
    .sort((a, b) => a.staffId.localeCompare(b.staffId));
  const missing = included
    .filter((r) => !profiles.get(r.staffId)?.esiIpNumber)
    .map((r) => r.staffId);
  if (missing.length > 0) {
    throw new StatutoryDataMissingError(
      `ESI IP number missing for ${missing.length} insured person(s); add it on the staff Statutory tab`,
      missing,
      'esiIpNumber',
    );
  }
  const gaps: ReturnGap[] = [];
  const out = included.map((r): EsiRow => {
    const s = r.statutory!;
    const left = lastWorkingDays.get(r.staffId);
    const leftInMonth = left !== undefined && left.slice(0, 7) === month;
    if (r.payableDays === 0) {
      gaps.push({
        staffId: r.staffId,
        field: 'reasonCode',
        reason: 'zero paid days: reason code is not held; enter it before upload',
      });
    } else if (leftInMonth) {
      gaps.push({
        staffId: r.staffId,
        field: 'reasonCode',
        reason: 'left during the month: reason code is not held; enter it before upload',
      });
    }
    if (!Number.isInteger(r.payableDays)) {
      gaps.push({
        staffId: r.staffId,
        field: 'days',
        reason: 'paid days include a half day; check the day count the portal accepts',
      });
    }
    return {
      staffId: r.staffId,
      ipNumber: profiles.get(r.staffId)!.esiIpNumber!,
      ipName: r.name.replace(/\s+/g, ' ').trim(),
      days: r.payableDays,
      wagesCents: s.esiWagesCents,
      reasonCode: '',
      lastWorkingDay: leftInMonth ? ddmmyyyy(left) : '',
      employeeCents: s.esiEmployeeCents,
      employerCents: s.esiEmployerCents,
    };
  });
  const sum = (k: 'wagesCents' | 'employeeCents' | 'employerCents') =>
    out.reduce((a, x) => a + x[k], 0);
  return {
    rows: out,
    headers: ESI_CONTRIBUTION_FORMAT.fields,
    cells: out.map((x) => [
      x.ipNumber,
      x.ipName,
      String(x.days),
      String(rupeesExact(x.wagesCents)),
      x.reasonCode,
      x.lastWorkingDay,
    ]),
    numericColumns: [false, false, true, true, false, false],
    gaps,
    totals: {
      insuredPersons: out.length,
      wages: rupeesExact(sum('wagesCents')),
      employeeContribution: rupeesExact(sum('employeeCents')),
      employerContribution: rupeesExact(sum('employerCents')),
    },
  };
}
