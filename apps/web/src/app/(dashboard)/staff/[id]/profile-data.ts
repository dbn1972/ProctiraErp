/**
 * Pure derivations for the staff profile (PRC-L048).
 *
 * Leave usage comes from the leave records (`/staff/leaves`), not from
 * free-form `customData`. Service history in `customData` is validated with zod
 * so malformed entries are dropped rather than rendered as authoritative.
 */
import { z } from 'zod';
import type { Appraisal, Assignment, Staff, StaffLeave } from '@/lib/api/staff';

export interface LeaveUsage {
  leaveType: string;
  approvedDays: number;
  pendingRequests: number;
}

/** Inclusive day count between two `YYYY-MM-DD` dates (matches the leave service). */
export function inclusiveDays(startDate: string, endDate: string): number {
  const start = Date.parse(`${startDate.slice(0, 10)}T00:00:00Z`);
  const end = Date.parse(`${endDate.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return 0;
  return Math.round((end - start) / 86_400_000) + 1;
}

/** Approved days and pending requests per leave type for `staffId` in `year`. */
export function summariseLeaveUsage(
  leaves: StaffLeave[],
  staffId: string,
  year: number,
): LeaveUsage[] {
  const byType = new Map<string, LeaveUsage>();
  for (const leave of leaves) {
    if (leave.staffId !== staffId) continue;
    if (!leave.startDate.startsWith(String(year))) continue;
    const entry = byType.get(leave.leaveType) ?? {
      leaveType: leave.leaveType,
      approvedDays: 0,
      pendingRequests: 0,
    };
    if (leave.status === 'approved') {
      entry.approvedDays += inclusiveDays(leave.startDate, leave.endDate);
    } else if (leave.status === 'pending') {
      entry.pendingRequests += 1;
    } else {
      continue;
    }
    byType.set(leave.leaveType, entry);
  }
  return [...byType.values()].sort((a, b) => a.leaveType.localeCompare(b.leaveType));
}

/** Newest appraisal first (`appraisalDate`, then `createdAt`). */
export function sortAppraisalsDesc(appraisals: Appraisal[]): Appraisal[] {
  return [...appraisals].sort(
    (a, b) =>
      b.appraisalDate.localeCompare(a.appraisalDate) || b.createdAt.localeCompare(a.createdAt),
  );
}

/** `"7.5 / 10"` using the template scale, or the bare score when the template is unknown. */
export function formatAppraisalScore(
  totalScore: number,
  scoreMax: number | null | undefined,
  digits = 1,
): string {
  const score = totalScore.toFixed(digits);
  return typeof scoreMax === 'number' && scoreMax > 0 ? `${score} / ${scoreMax}` : score;
}

const serviceEventSchema = z.object({
  date: z.string().nullish(),
  title: z.string().min(1),
  detail: z.string().nullish(),
  type: z.string().optional(),
});

export type ServiceEvent = z.infer<typeof serviceEventSchema>;

export interface StaffProfileFacts {
  /** The staff record's validated `position` field. */
  designation: string;
  /** Institution names of the active assignments. */
  schools: string[];
  /** Subject names of the active assignments. */
  subjects: string[];
  /** Earliest assignment start date (`YYYY-MM-DD`), or null without assignments. */
  firstAssignmentDate: string | null;
  /** Whole years since `firstAssignmentDate`, or null. */
  serviceYears: number | null;
  /** Free-form `customData.qualification`; no structured source exists, so it is shown as unverified. */
  unverifiedQualification: string | null;
}

/**
 * PRC-L048: profile facts come from structured records — the staff `position`
 * and the assignment records (institution, subject, start date) — instead of
 * free-form `customData` keys (`designation`, `schoolName`, `subjects`,
 * `joinDate`). Ids without a resolved name are left out rather than shown raw.
 */
export function deriveStaffProfileFacts(
  staff: Pick<Staff, 'position' | 'customData'>,
  assignments: readonly Assignment[],
  labels: { institutionLabels: Map<string, string>; subjectLabels: Map<string, string> },
  now: Date = new Date(),
): StaffProfileFacts {
  const active = assignments.filter((a) => a.status === 'ACTIVE');
  const named = (ids: Array<string | null | undefined>, map: Map<string, string>): string[] => {
    const out: string[] = [];
    for (const id of ids) {
      const label = id ? map.get(id)?.trim() : undefined;
      if (label && !out.includes(label)) out.push(label);
    }
    return out;
  };
  const starts = assignments
    .map((a) => (typeof a.startDate === 'string' ? a.startDate.slice(0, 10) : ''))
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)))
    .sort();
  const firstAssignmentDate = starts[0] ?? null;
  let serviceYears: number | null = null;
  if (firstAssignmentDate) {
    const start = new Date(`${firstAssignmentDate}T00:00:00Z`);
    let years = now.getUTCFullYear() - start.getUTCFullYear();
    const beforeAnniversary =
      now.getUTCMonth() < start.getUTCMonth() ||
      (now.getUTCMonth() === start.getUTCMonth() && now.getUTCDate() < start.getUTCDate());
    if (beforeAnniversary) years -= 1;
    serviceYears = Math.max(0, years);
  }
  const rawQualification = staff.customData?.['qualification'];
  return {
    designation: staff.position?.trim() ?? '',
    schools: named(
      active.map((a) => a.institutionId),
      labels.institutionLabels,
    ),
    subjects: named(
      active.map((a) => a.subjectId),
      labels.subjectLabels,
    ),
    firstAssignmentDate,
    serviceYears,
    unverifiedQualification:
      typeof rawQualification === 'string' && rawQualification.trim()
        ? rawQualification.trim()
        : null,
  };
}

/** Validated service-history entries from `customData.serviceHistory`. */
export function parseServiceHistory(raw: unknown): ServiceEvent[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    const parsed = serviceEventSchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}
