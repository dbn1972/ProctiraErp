/**
 * Student profile KPI derivation (PRC-L054).
 *
 * KPIs are computed from system-of-record data only — gradebook entries and
 * fee invoices — never from free-form `student.customData`. Each helper
 * returns `null` when there is no source data so the caller can hide the card.
 */
import type { GradeEntry } from '@/lib/gradebook/workflow-status';
import type { FeeInvoice } from '@/lib/api/fees';
import type { GradingScale } from '@/lib/api/gradebook';

/**
 * Attendance % at or above which the KPI reads "on track" when the tenant has not set one.
 * PRC-L054: the tenant value comes from `GET /attendance/settings` (onTrackAttendancePercent).
 */
export const ATTENDANCE_ON_TRACK_PCT = 90;

/** Letters treated as failing when no grading scale band names the letter. */
const FAILING_LETTER_GRADES = new Set(['F', 'E', 'FAIL', 'FAILED', 'U', 'NG', 'AB']);

export type GradeOutcome = 'pass' | 'fail' | 'unknown';

/** "On track" when the rate reaches the tenant threshold (default {@link ATTENDANCE_ON_TRACK_PCT}). */
export function attendanceOnTrack(pct: number, threshold?: number | null): boolean {
  const limit =
    typeof threshold === 'number' && Number.isFinite(threshold)
      ? threshold
      : ATTENDANCE_ON_TRACK_PCT;
  return pct >= limit;
}

/**
 * PRC-L054: pass/fail of each band label in the tenant's grading scales. A band with 0 grade
 * points is a fail band (the seeded board scales mark E1/E2 that way); a band with points is a
 * pass band. Bands without grade points are left out (the scale does not say).
 */
export function gradingScaleOutcomes(
  scales: readonly Pick<GradingScale, 'bands'>[],
): Map<string, GradeOutcome> {
  const outcomes = new Map<string, GradeOutcome>();
  for (const scale of scales) {
    for (const band of scale.bands) {
      if (typeof band.gradePoints !== 'number') continue;
      const label = band.label.trim().toUpperCase();
      const outcome: GradeOutcome = band.gradePoints > 0 ? 'pass' : 'fail';
      // A label that passes on one scale and fails on another is ambiguous.
      const seen = outcomes.get(label);
      outcomes.set(label, seen && seen !== outcome ? 'unknown' : outcome);
    }
  }
  return outcomes;
}

/**
 * Pass/fail for one grade entry. Explicit `metadata.passed` wins; then the tenant grading
 * scale (PRC-L054); then the built-in failing letters. Anything else is `unknown` (neutral).
 */
export function gradeOutcome(
  entry: Pick<GradeEntry, 'letterGrade' | 'metadata'>,
  scaleOutcomes?: ReadonlyMap<string, GradeOutcome>,
): GradeOutcome {
  const passed = entry.metadata?.['passed'];
  if (passed === true) return 'pass';
  if (passed === false) return 'fail';
  const letter = entry.letterGrade?.trim().toUpperCase();
  if (!letter) return 'unknown';
  const fromScale = scaleOutcomes?.get(letter);
  if (fromScale) return fromScale;
  if (FAILING_LETTER_GRADES.has(letter)) return 'fail';
  return 'pass';
}

export function gradeBadgeVariant(outcome: GradeOutcome): 'success' | 'destructive' | 'outline' {
  if (outcome === 'pass') return 'success';
  if (outcome === 'fail') return 'destructive';
  return 'outline';
}

/** Mean of numeric gradebook scores, or null when none are recorded. */
export function averageScore(entries: readonly Pick<GradeEntry, 'numericScore'>[]): number | null {
  const scores = entries
    .map((e) => e.numericScore)
    .filter((s): s is number => typeof s === 'number' && Number.isFinite(s));
  if (scores.length === 0) return null;
  return scores.reduce((sum, s) => sum + s, 0) / scores.length;
}

/** Most recent first (by enteredAt). */
export function recentGradeEntries<T extends Pick<GradeEntry, 'enteredAt'>>(
  entries: readonly T[],
  limit?: number,
): T[] {
  const sorted = [...entries].sort((a, b) => b.enteredAt.localeCompare(a.enteredAt));
  return limit === undefined ? sorted : sorted.slice(0, limit);
}

export interface FeeStatusSummary {
  label: string;
  tone: 'clear' | 'due' | 'overdue';
}

/**
 * Fee status from the same invoice list as the Fees tab. `void` and
 * `written_off` invoices are ignored. Null when the student has no invoices.
 */
export function summarizeFeeStatus(
  invoices: readonly Pick<FeeInvoice, 'status'>[],
): FeeStatusSummary | null {
  const live = invoices.filter((i) => {
    const s = i.status.toLowerCase();
    return s !== 'void' && s !== 'written_off';
  });
  if (live.length === 0) return null;
  const overdue = live.filter((i) => i.status.toLowerCase() === 'overdue').length;
  const open = live.filter((i) => i.status.toLowerCase() === 'open').length;
  if (overdue > 0) return { label: `${overdue} overdue`, tone: 'overdue' };
  if (open > 0) return { label: `${open} unpaid`, tone: 'due' };
  return { label: 'Clear', tone: 'clear' };
}
