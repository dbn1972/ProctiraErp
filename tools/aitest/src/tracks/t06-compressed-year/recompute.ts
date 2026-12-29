/**
 * t06 expected figures, recomputed independently of the gateway (pure).
 *
 * Sources:
 * - Attendance percentage (Requirement 9.4, attendance-service.ts
 *   calculateAttendancePercentage, G-919): (present + late + 0.5 x
 *   early departure) / records, rounded to two decimals; absence % =
 *   absent / records.
 * - Fee dues: outstanding = invoice face - succeeded payments made up to the
 *   report instant (PRC-M249). A fee falls overdue on the IST day after its due
 *   date: a parent can pay all of the due day in the school's zone. The
 *   instalment schedule (fees structures, PRC-L471; parent portal "Instalment
 *   schedule": Paid / Part paid / Upcoming) splits the face into parts, so the
 *   overdue amount is the part of the instalments already past due that is
 *   not yet paid.
 */
import { istDate } from './calendar.js';

export interface AttendanceTally {
  total: number;
  present: number;
  absent: number;
  excused: number;
  late: number;
  earlyDeparture: number;
  attendancePercentage: number;
  absencePercentage: number;
}

const round2 = (x: number) => Math.round(x * 10000) / 100;

/** One attendance mark as sent or stored (`date` is `YYYY-MM-DD`). */
export type AttendanceMark = { studentId: string; date: string; status: string };

/**
 * Topic 12 rate (#852, PRC-L275; docs/requirements/ATTENDANCE_CALENDAR_RULES.md
 * "Attendance rate"): day level, PRESENT/LATE 1, EARLY_DEPARTURE 0.5, other 0,
 * EXCUSED out of the denominator (an all-EXCUSED day is not counted), a day's
 * credit is the mean of its non-excused marks; 0 when no day counts (the report's
 * empty value). Re-implemented here so the oracle does not import product code.
 */
function dayLevelPercentage(marks: readonly AttendanceMark[]): number {
  const days = new Map<string, { sum: number; n: number }>();
  for (const m of marks) {
    if (m.status === 'EXCUSED') continue;
    const credit =
      m.status === 'PRESENT' || m.status === 'LATE' ? 1 : m.status === 'EARLY_DEPARTURE' ? 0.5 : 0;
    const key = `${m.studentId}|${m.date}`;
    const d = days.get(key) ?? { sum: 0, n: 0 };
    d.sum += credit;
    d.n += 1;
    days.set(key, d);
  }
  let attended = 0;
  for (const d of days.values()) attended += d.sum / d.n;
  return days.size === 0 ? 0 : round2(attended / days.size);
}

/** Counts are counts of marks; only the attendance percentage is day level (#852). */
export function tallyAttendance(marks: readonly AttendanceMark[]): AttendanceTally {
  const t = { total: 0, present: 0, absent: 0, excused: 0, late: 0, earlyDeparture: 0 };
  for (const { status: s } of marks) {
    t.total += 1;
    if (s === 'PRESENT') t.present += 1;
    else if (s === 'ABSENT') t.absent += 1;
    else if (s === 'EXCUSED') t.excused += 1;
    else if (s === 'LATE') t.late += 1;
    else if (s === 'EARLY_DEPARTURE') t.earlyDeparture += 1;
  }
  return {
    ...t,
    attendancePercentage: dayLevelPercentage(marks),
    absencePercentage: t.total === 0 ? 0 : round2(t.absent / t.total),
  };
}

/** Field-by-field comparison of a gateway attendance report with the tally; '' when equal. */
export function diffAttendance(
  api: Partial<Record<string, unknown>>,
  want: AttendanceTally,
): string {
  const pairs: Array<[string, unknown, number]> = [
    ['totalRecords', api['totalRecords'], want.total],
    ['presentCount', api['presentCount'], want.present],
    ['absentCount', api['absentCount'], want.absent],
    ['excusedCount', api['excusedCount'], want.excused],
    ['lateCount', api['lateCount'], want.late],
    ['earlyDepartureCount', api['earlyDepartureCount'], want.earlyDeparture],
    ['attendancePercentage', api['attendancePercentage'], want.attendancePercentage],
    ['absencePercentage', api['absencePercentage'], want.absencePercentage],
  ];
  return pairs
    .filter(([, got, exp]) => got !== exp)
    .map(([k, got, exp]) => `${k} ${String(got)} != ${exp}`)
    .join('; ');
}

export interface DuesInvoice {
  id: string;
  studentId: string;
  classId: string | null;
  amountCents: number;
  status: string;
}

export interface DuesPayment {
  invoiceId: string;
  amountCents: number;
  paidAt: Date;
}

export interface DuesInstalment {
  amountCents: number;
  dueDate: string;
}

export interface InvoiceDues {
  invoiceId: string;
  paidCents: number;
  outstandingCents: number;
  /** Sum of instalments whose due date is before the report's IST day. */
  dueToDateCents: number;
  overdueCents: number;
}

export interface DuesTotals {
  openCount: number;
  openCents: number;
  overdueCount: number;
  overdueCents: number;
  invoices: InvoiceDues[];
}

/** fees-service.ts isCollectible: only these statuses still owe money. */
const COLLECTIBLE = new Set(['open', 'overdue']);

/** True when a fee due on `dueDate` (YYYY-MM-DD) is overdue at `asOf` in IST. */
export function overdueAtIst(dueDate: string, asOf: Date): boolean {
  return dueDate < istDate(asOf);
}

export function expectedDues(
  invoices: readonly DuesInvoice[],
  payments: readonly DuesPayment[],
  instalments: readonly DuesInstalment[],
  asOf: Date,
): DuesTotals {
  const paidBy = new Map<string, number>();
  for (const p of payments) {
    if (p.paidAt.getTime() > asOf.getTime()) continue;
    paidBy.set(p.invoiceId, (paidBy.get(p.invoiceId) ?? 0) + p.amountCents);
  }
  const scheduleTotal = instalments.reduce((s, i) => s + i.amountCents, 0);
  const out: DuesTotals = {
    openCount: 0,
    openCents: 0,
    overdueCount: 0,
    overdueCents: 0,
    invoices: [],
  };
  for (const inv of invoices) {
    const paid = paidBy.get(inv.id) ?? 0;
    // A paid invoice settled after `asOf` was still collectible at `asOf`.
    if (!COLLECTIBLE.has(inv.status) && !(inv.status === 'paid' && paid < inv.amountCents)) {
      continue;
    }
    const outstanding = Math.max(0, inv.amountCents - paid);
    // Instalments scale to the invoice face (a concession lowers every part alike).
    const dueRaw = instalments
      .filter((i) => overdueAtIst(i.dueDate, asOf))
      .reduce((s, i) => s + i.amountCents, 0);
    const dueToDate =
      scheduleTotal === 0 ? 0 : Math.round((dueRaw * inv.amountCents) / scheduleTotal);
    const overdue = Math.max(0, Math.min(outstanding, dueToDate - paid));
    out.invoices.push({
      invoiceId: inv.id,
      paidCents: paid,
      outstandingCents: outstanding,
      dueToDateCents: dueToDate,
      overdueCents: overdue,
    });
    if (outstanding === 0) continue;
    out.openCount += 1;
    out.openCents += outstanding;
    if (overdue > 0) {
      out.overdueCount += 1;
      out.overdueCents += overdue;
    }
  }
  return out;
}

/** Instalment amounts the way allocateInstalments / allocateByShares split a face (equal parts). */
export function equalParts(amountCents: number, parts: number): number[] {
  const base = Math.floor(amountCents / parts);
  const rem = amountCents % parts;
  return Array.from({ length: parts }, (_, i) => base + (i < rem ? 1 : 0));
}
