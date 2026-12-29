/**
 * PR-B6: central statutory rules (EPF, ESI, TDS) as versioned, effective-dated config.
 *
 * The values live in ./rules/*.json, each version with its source. Nothing in the
 * calculators hard-codes a rate, ceiling or slab. The loaders fail closed: a gap or
 * overlap between versions, or a date or tax year with no version, throws.
 *
 * Every value needs CA verification before use.
 */
import bonusJson from './rules/bonus.json';
import epfJson from './rules/epf.json';
import esiJson from './rules/esi.json';
import gratuityJson from './rules/gratuity.json';
import tdsJson from './rules/tds.json';

export const NEEDS_CA_LABEL = 'needs CA verification';

export interface RuleSource {
  title: string;
  url: string;
  retrievedOn: string;
  status: string;
  note: string;
}

interface DatedVersion {
  version: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  source: RuleSource;
}

export interface EpfRule extends DatedVersion {
  wageCeilingCents: number;
  employeeRateBp: number;
  epsRateBp: number;
  edliRateBp: number;
  adminRateBp: number;
  epsMaxAgeYears: number;
  rounding: 'nearest_rupee';
}

export interface EsiRule extends DatedVersion {
  employeeRateBp: number;
  employerRateBp: number;
  wageCeilingCents: number;
  pwdWageCeilingCents: number;
  employeeExemptDailyWageCents: number;
  contributionPeriods: Array<{ startMonth: number; endMonth: number }>;
  rounding: 'ceil_rupee';
}

export interface TaxSlab {
  upToCents: number | null;
  rateBp: number;
}

export interface TdsRegimeRule {
  standardDeductionCents: number;
  slabs: TaxSlab[];
  rebate: { maxTaxableCents: number; maxRebateCents: number; marginalRelief: boolean };
  allowsChapterVIA: boolean;
  allowsProfessionalTax: boolean;
  sec80cCapCents?: number;
}

export interface TdsRule extends DatedVersion {
  taxYear: string;
  act: string;
  salarySection: string;
  quarterlyForm: string;
  certificateForm: string;
  regimes: { new: TdsRegimeRule; old: TdsRegimeRule };
  cessBp: number;
  roundIncomeToCents: number;
  roundTaxToCents: number;
  surchargeThresholdCents: number;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function nextDay(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) + 86_400_000).toISOString().slice(0, 10);
}

/** Validate a version list: sorted, contiguous, no overlap, open-ended last version. */
export function assertContiguousVersions(
  rule: string,
  versions: readonly DatedVersion[],
  { openEnded }: { openEnded: boolean },
): void {
  if (versions.length === 0) throw new Error(`statutory rules ${rule}: no versions`);
  const ids = new Set<string>();
  versions.forEach((v, i) => {
    if (ids.has(v.version)) throw new Error(`statutory rules ${rule}: duplicate ${v.version}`);
    ids.add(v.version);
    if (!DATE_RE.test(v.effectiveFrom)) {
      throw new Error(`statutory rules ${rule}: ${v.version} effectiveFrom invalid`);
    }
    if (
      v.effectiveTo !== null &&
      (!DATE_RE.test(v.effectiveTo) || v.effectiveTo < v.effectiveFrom)
    ) {
      throw new Error(`statutory rules ${rule}: ${v.version} effectiveTo invalid`);
    }
    if (!v.source?.url || !v.source.title || !v.source.retrievedOn) {
      throw new Error(`statutory rules ${rule}: ${v.version} has no source`);
    }
    const next = versions[i + 1];
    if (next) {
      if (v.effectiveTo === null) {
        throw new Error(`statutory rules ${rule}: ${v.version} is open-ended but not last`);
      }
      if (nextDay(v.effectiveTo) !== next.effectiveFrom) {
        throw new Error(
          `statutory rules ${rule}: gap or overlap between ${v.version} and ${next.version}`,
        );
      }
    } else if (openEnded && v.effectiveTo !== null) {
      throw new Error(`statutory rules ${rule}: last version ${v.version} must be open-ended`);
    }
  });
}

function pick<T extends DatedVersion>(rule: string, versions: readonly T[], date: string): T {
  if (!DATE_RE.test(date)) throw new Error(`statutory rules ${rule}: invalid date ${date}`);
  const found = versions.find(
    (v) => v.effectiveFrom <= date && (v.effectiveTo === null || date <= v.effectiveTo),
  );
  if (!found) throw new Error(`statutory rules ${rule}: no version in force on ${date}`);
  return found;
}

export const EPF_RULES: readonly EpfRule[] = epfJson.versions as EpfRule[];
export const ESI_RULES: readonly EsiRule[] = esiJson.versions as EsiRule[];
export const TDS_RULES: readonly TdsRule[] = tdsJson.versions as TdsRule[];

assertContiguousVersions('epf', EPF_RULES, { openEnded: true });
assertContiguousVersions('esi', ESI_RULES, { openEnded: true });
assertContiguousVersions('tds', TDS_RULES, { openEnded: false });

export function epfRuleFor(date: string): EpfRule {
  return pick('epf', EPF_RULES, date);
}

export function esiRuleFor(date: string): EsiRule {
  return pick('esi', ESI_RULES, date);
}

/** TDS rules are keyed by tax year ('YYYY-YY', April to March). Unknown years throw. */
export function tdsRuleFor(taxYear: string): TdsRule {
  const found = TDS_RULES.find((v) => v.taxYear === taxYear);
  if (!found) throw new Error(`statutory rules tds: no version for tax year ${taxYear}`);
  return found;
}

/** Tax year ('2026-27') of a payroll month ('2026-10'); April starts the year. */
export function taxYearOfMonth(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const start = m >= 4 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

/** 0 for April ... 11 for March. */
export function taxYearMonthIndex(month: string): number {
  const m = Number(month.slice(5, 7));
  return (m + 8) % 12;
}

export interface EpfCeilingSegment {
  from: string;
  to: string;
  days: number;
  rule: EpfRule;
}

/**
 * Calendar-day segments of a month by EPF rule version. A month in which the wage
 * ceiling changes (Sep 2026) gives two segments; the EPFO FAQ weights the ceiling by
 * calendar days.
 */
export function epfCeilingSegments(month: string): EpfCeilingSegment[] {
  if (!/^\d{4}-\d{2}$/.test(month)) throw new Error(`statutory rules epf: invalid month ${month}`);
  const [y, m] = month.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const segments: EpfCeilingSegment[] = [];
  for (let d = 1; d <= last; d += 1) {
    const date = `${month}-${String(d).padStart(2, '0')}`;
    const rule = epfRuleFor(date);
    const current = segments.at(-1);
    if (current && current.rule.version === rule.version) {
      current.to = date;
      current.days += 1;
    } else {
      segments.push({ from: date, to: date, days: 1, rule });
    }
  }
  return segments;
}

// ─── PR-B7: gratuity and bonus (returns) ────────────────────────────────────

export interface GratuityRule extends DatedVersion {
  daysWagesPerYear: number;
  monthDivisorDays: number;
  minServiceYears: number;
  minServicePartYearDays: number;
  roundUpPartYearOverMonths: number;
  /** Fixed-term employees qualify after this many years; null = no special rule. */
  fixedTermMinServiceYears: number | null;
  ceilingCents: number;
  rounding: 'nearest_rupee';
}

export interface BonusRule extends DatedVersion {
  eligibilityWageCeilingCents: number;
  minWorkingDays: number;
  minRatePercent: number;
  maxRatePercent: number;
  /** s.12: bonus is calculated on at least this monthly salary (Rs 7,000). */
  minCalculationCeilingCents: number;
  rounding: 'nearest_rupee';
}

export const GRATUITY_RULES: readonly GratuityRule[] = gratuityJson.versions as GratuityRule[];
export const BONUS_RULES: readonly BonusRule[] = bonusJson.versions as BonusRule[];
assertContiguousVersions('gratuity', GRATUITY_RULES, { openEnded: true });
assertContiguousVersions('bonus', BONUS_RULES, { openEnded: true });

export function gratuityRuleFor(date: string): GratuityRule {
  return pick('gratuity', GRATUITY_RULES, date);
}

export function bonusRuleFor(date: string): BonusRule {
  return pick('bonus', BONUS_RULES, date);
}
