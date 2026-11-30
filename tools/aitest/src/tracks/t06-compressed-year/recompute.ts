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

export function tallyAttendance(statuses: readonly string[]): AttendanceTally {
  const t = { total: 0, present: 0, absent: 0, excused: 0, late: 0, earlyDeparture: 0 };
  for (const s of statuses) {
    t.total += 1;
    if (s === 'PRESENT') t.present += 1;
    else if (s === 'ABSENT') t.absent += 1;
    else if (s === 'EXCUSED') t.excused += 1;
    else if (s === 'LATE') t.late += 1;
    else if (s === 'EARLY_DEPARTURE') t.earlyDeparture += 1;
  }
  return {
    ...t,
    attendancePercentage:
      t.total === 0 ? 0 : round2((t.present + t.late + 0.5 * t.earlyDeparture) / t.total),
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
