/**
 * PR-B6 EPF calculator (EPF, EPS and EDLI wages; employee, EPS and employer shares).
 *
 * All values come from rules/epf.json (versioned, effective-dated). Money in integer
 * paise. Needs CA verification.
 *
 * - Earned Basic + DA = monthly Basic + DA x paid days / days in month.
 * - The wage ceiling is weighted by calendar days when it changes inside the month
 *   (EPFO FAQ split-month illustration): sum over rule segments of
 *   min(earned, segment ceiling) x segment days / days in month.
 * - EPF wages are the capped wages when the tenant restricts contributions to the
 *   ceiling (default), else the full earned wages. EPS and EDLI wages are always capped.
 * - Wages and each share are rounded to the nearest rupee; ER = EE - EPS.
 * - EPS is 0 (and ER = EE) when the member is not EPS-eligible or has reached the EPS
 *   maximum age on the first of the month.
 * - NCP days = days in month - paid days, an unpaid half day counted as a whole day.
 */
import { epfCeilingSegments } from './rule-registry.js';

export interface EpfInput {
  month: string;
  basicDaCents: number;
  paidDays: number;
  daysInMonth: number;
  ageYears: number;
  epsEligible: boolean;
  restrictToCeiling: boolean;
}

export interface EpfResult {
  epfWagesCents: number;
  epsWagesCents: number;
  edliWagesCents: number;
  eeCents: number;
  epsCents: number;
  erCents: number;
  ncpDays: number;
  ruleVersions: string[];
}

function toRupee(paise: number): number {
  return Math.round(paise / 100) * 100;
}

/** Nearest-rupee share of `wagesCents` at `rateBp` basis points, in paise. */
function share(wagesCents: number, rateBp: number): number {
  return Math.round((wagesCents * rateBp) / 1_000_000) * 100;
}

export function computeEpf(input: EpfInput): EpfResult {
  const segments = epfCeilingSegments(input.month);
  const days = segments.reduce((s, seg) => s + seg.days, 0);
  if (input.daysInMonth !== days) {
    throw new Error(`computeEpf: daysInMonth ${input.daysInMonth} does not match ${input.month}`);
  }
  const rule = segments[segments.length - 1]!.rule;
  for (const seg of segments) {
    if (
      seg.rule.employeeRateBp !== rule.employeeRateBp ||
      seg.rule.epsRateBp !== rule.epsRateBp ||
      seg.rule.epsMaxAgeYears !== rule.epsMaxAgeYears
    ) {
      throw new Error(`computeEpf: EPF rates change inside ${input.month}; not supported`);
    }
  }
  const paid = Math.min(Math.max(input.paidDays, 0), days);
  const basic = Math.max(0, input.basicDaCents);
  const earned = (basic * paid) / days;
  const cappedExact = segments.reduce(
    (s, seg) => s + (Math.min(earned, seg.rule.wageCeilingCents) * seg.days) / days,
    0,
  );
  const cappedWages = toRupee(cappedExact);
  const epfWages = input.restrictToCeiling ? cappedWages : toRupee(earned);
  const capped = Math.min(epfWages, cappedWages);
  const epsApplies = input.epsEligible && input.ageYears < rule.epsMaxAgeYears;
  const ee = share(epfWages, rule.employeeRateBp);
  const epsWages = epsApplies ? capped : 0;
  const eps = epsApplies ? share(epsWages, rule.epsRateBp) : 0;
  return {
    epfWagesCents: epfWages,
    epsWagesCents: epsWages,
    edliWagesCents: capped,
    eeCents: ee,
    epsCents: eps,
    erCents: ee - eps,
    ncpDays: Math.max(0, Math.ceil(days - paid - 1e-9)),
    ruleVersions: segments.map((seg) => seg.rule.version),
  };
}
