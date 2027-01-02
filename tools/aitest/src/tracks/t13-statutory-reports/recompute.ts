/**
 * Expected report rows recomputed from source rows, written from the rules the
 * code and its owner decisions state (not by calling the code under test):
 * - attendance %: (PRESENT + LATE + 0.5 × EARLY_DEPARTURE) / total, 2 decimals
 *   (G-919), holiday/break days excluded (AIT-T06-008);
 * - fee dues: outstanding = face − succeeded payments (PRC-M249); overdue on the
 *   tenant-local date (AIT-T06-004/005), with instalments scaled to the face;
 * - payroll LOP (PRC-M370): a date counts once at its highest weight (absent or
 *   approved unpaid leave = 1, half day = 0.5), deduction = gross × LOP days /
 *   divisor days rounded to the nearest rupee and capped at gross;
 * - board packs: the field maps, required subjects, pass marks and bands of
 *   board-pack-registry.ts (PRC-H064);
 * - payroll statutory columns (PR-B6, needs CA verification): EPF/ESI/TDS values read
 *   from the staff package's rule JSON files (so a rule change moves both sides), PT
 *   from the tenant's slab table, recomputed here independently of the engine.
 * - payroll returns (PR-B7, needs CA verification; format unverified against official
 *   spec): ECR lines and ESI rows from the posted run's statutory blocks in whole rupees,
 *   gratuity (15/26 x years, part year over six months, five years or 240 days, ceiling)
 *   and bonus (rate x salary capped at the school ceiling, eligibility ceiling, 30 days)
 *   from the rule files gratuity.json / bonus.json and the school's settings.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export type Row = Record<string, unknown>;

export interface RowDiff {
  missing: string[];
  extra: string[];
  mismatched: Array<{ key: string; column: string; expected: unknown; actual: unknown }>;
  duplicates: string[];
}

export function diffRows(
  expected: readonly Row[],
  actual: readonly Row[],
  keyOf: (r: Row) => string,
  columns: readonly string[],
  eq: (a: unknown, b: unknown) => boolean = (a, b) => String(a ?? '') === String(b ?? ''),
): RowDiff {
  const exp = new Map<string, Row>();
  const duplicates: string[] = [];
  for (const r of expected) exp.set(keyOf(r), r);
  const act = new Map<string, Row>();
  for (const r of actual) {
    const k = keyOf(r);
    if (act.has(k)) duplicates.push(k);
    act.set(k, r);
  }
  const missing = [...exp.keys()].filter((k) => !act.has(k));
  const extra = [...act.keys()].filter((k) => !exp.has(k));
  const mismatched: RowDiff['mismatched'] = [];
  for (const [k, e] of exp) {
    const a = act.get(k);
    if (!a) continue;
    for (const c of columns) {
      if (!eq(e[c], a[c])) mismatched.push({ key: k, column: c, expected: e[c], actual: a[c] });
    }
  }
  return { missing, extra, mismatched, duplicates };
}

/**
 * Rows whose natural key repeats (e.g. two invoices with the same title for one
 * student) get `key#n` in a stable order (key, then the row's columns), so a
 * duplicate key is paired instead of collapsing.
 */
export function occurrenceKeyed(
  rows: readonly Row[],
  keyOf: (r: Row) => string,
  columns: readonly string[],
): Row[] {
  const sorted = [...rows].sort((a, b) => {
    const ka = keyOf(a);
    const kb = keyOf(b);
    if (ka !== kb) return ka < kb ? -1 : 1;
    const va = columns.map((c) => String(a[c] ?? '')).join('\u0001');
    const vb = columns.map((c) => String(b[c] ?? '')).join('\u0001');
    return va < vb ? -1 : va > vb ? 1 : 0;
  });
  const seen = new Map<string, number>();
  return sorted.map((r) => {
    const k = keyOf(r);
    const n = (seen.get(k) ?? 0) + 1;
    seen.set(k, n);
    return { ...r, __key: `${k}#${n}` };
  });
}

export function diffOk(d: RowDiff): boolean {
  return (
    d.missing.length === 0 &&
    d.extra.length === 0 &&
    d.mismatched.length === 0 &&
    d.duplicates.length === 0
  );
}

export function describeDiff(d: RowDiff, n = 5): string {
  const parts: string[] = [];
  if (d.missing.length)
    parts.push(`${d.missing.length} missing (${d.missing.slice(0, n).join(', ')})`);
  if (d.extra.length) parts.push(`${d.extra.length} extra (${d.extra.slice(0, n).join(', ')})`);
  if (d.duplicates.length) parts.push(`${d.duplicates.length} duplicate keys`);
  if (d.mismatched.length) {
    parts.push(
      `${d.mismatched.length} cell mismatches (${d.mismatched
        .slice(0, n)
        .map((m) => `${m.key}.${m.column}: want ${String(m.expected)} got ${String(m.actual)}`)
        .join('; ')})`,
    );
  }
  return parts.join('; ') || 'rows, keys and cells equal';
}

// ─── Attendance ─────────────────────────────────────────────────────────────

/** Marks of one status (`date` `YYYY-MM-DD`; a bucket without a date is one day per mark). */
export type AttendanceBucket = { studentId: string; status: string; count: number; date?: string };

export interface AttendanceTally {
  totalRecords: number;
  presentCount: number;
  absentCount: number;
  excusedCount: number;
  lateCount: number;
  earlyDepartureCount: number;
  attendancePercentage: number;
  absencePercentage: number;
}

export const pct2 = (num: number, den: number): number =>
  den === 0 ? 0 : Math.round((num / den) * 10000) / 100;

export function tally(buckets: readonly AttendanceBucket[]): AttendanceTally {
  const t = { p: 0, a: 0, e: 0, l: 0, ed: 0, total: 0 };
  for (const b of buckets) {
    t.total += b.count;
    if (b.status === 'PRESENT') t.p += b.count;
    else if (b.status === 'ABSENT') t.a += b.count;
    else if (b.status === 'EXCUSED') t.e += b.count;
    else if (b.status === 'LATE') t.l += b.count;
    else if (b.status === 'EARLY_DEPARTURE') t.ed += b.count;
  }
  return {
    totalRecords: t.total,
    presentCount: t.p,
    absentCount: t.a,
    excusedCount: t.e,
    lateCount: t.l,
    earlyDepartureCount: t.ed,
    attendancePercentage: dayLevelPercentage(buckets),
    absencePercentage: pct2(t.a, t.total),
  };
}

/**
 * Topic 12 rate (#852, PRC-L275; docs/requirements/ATTENDANCE_CALENDAR_RULES.md
 * "Attendance rate"): day level, PRESENT/LATE 1, EARLY_DEPARTURE 0.5, other 0,
 * EXCUSED out of the denominator (an all-EXCUSED day is not counted), a day's
 * credit is the mean of its non-excused marks; 0 when no day counts (the export's
 * empty value). Counts stay counts of marks. Re-implemented here so the oracle does
 * not import product code.
 */
export function dayLevelPercentage(buckets: readonly AttendanceBucket[]): number {
  const days = new Map<string, { sum: number; n: number }>();
  let undated = 0;
  for (const b of buckets) {
    if (b.status === 'EXCUSED' || b.count <= 0) continue;
    const credit =
      b.status === 'PRESENT' || b.status === 'LATE' ? 1 : b.status === 'EARLY_DEPARTURE' ? 0.5 : 0;
    if (b.date === undefined) {
      for (let i = 0; i < b.count; i += 1)
        days.set(`${b.studentId}|#${undated++}`, { sum: credit, n: 1 });
      continue;
    }
    const key = `${b.studentId}|${b.date}`;
    const d = days.get(key) ?? { sum: 0, n: 0 };
    d.sum += credit * b.count;
    d.n += b.count;
    days.set(key, d);
  }
  let attended = 0;
  for (const d of days.values()) attended += d.sum / d.n;
  return pct2(attended, days.size);
}

export function tallyByStudent(buckets: readonly AttendanceBucket[]): Map<string, AttendanceTally> {
  const by = new Map<string, AttendanceBucket[]>();
  for (const b of buckets) by.set(b.studentId, [...(by.get(b.studentId) ?? []), b]);
  return new Map([...by].map(([k, v]) => [k, tally(v)]));
}

/** Days in [from, to] covered by holiday/break events (inclusive ranges, ISO dates). */
export function nonSchoolDays(
  events: ReadonlyArray<{ start: string; end: string }>,
  from: string,
  to: string,
): Set<string> {
  const out = new Set<string>();
  for (const e of events) {
    let d = e.start > from ? e.start : from;
    const end = e.end < to ? e.end : to;
    while (d <= end) {
      out.add(d);
      d = addDays(d, 1);
    }
  }
  return out;
}

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round(
    (Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) / 86_400_000,
  );
}

/** Calendar date of an instant in an IANA zone. */
export function dateInZone(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

// ─── Fees ───────────────────────────────────────────────────────────────────

export interface SourceInvoice {
  id: string;
  invoiceNumber: string | null;
  studentId: string;
  classId: string | null;
  status: string;
  amountCents: number;
  /** Tenant-local due date (YYYY-MM-DD) or null. */
  dueDate: string | null;
  paidCents: number;
  /** Instalment schedule (tenant-local due dates) when the invoice has a structure with instalments. */
  schedule?: Array<{ dueDate: string; amountCents: number }>;
}

export interface DuesExpectation {
  byClass: Array<{
    classId: string;
    openCount: number;
    overdueCount: number;
    openCents: number;
    overdueCents: number;
  }>;
  byStatus: Array<{ status: string; count: number; amountCents: number }>;
  overdue: Array<{
    invoiceId: string;
    invoiceNumber: string | null;
    studentId: string;
    classId: string | null;
    amountCents: number;
    overdueCents: number;
    overdueDays: number;
  }>;
}

const collectible = (s: string) => s === 'open' || s === 'overdue';

export function overdueOf(
  inv: SourceInvoice,
  outstanding: number,
  today: string,
): { overdueCents: number; since: string | null } {
  if (outstanding <= 0) return { overdueCents: 0, since: null };
  const sched = [...(inv.schedule ?? [])].sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  const total = sched.reduce((s, r) => s + r.amountCents, 0);
  if (sched.length === 0 || total <= 0) {
    return inv.dueDate && inv.dueDate < today
      ? { overdueCents: outstanding, since: inv.dueDate }
      : { overdueCents: 0, since: null };
  }
  const paid = Math.max(0, inv.amountCents - outstanding);
  let dueRaw = 0;
  let since: string | null = null;
  for (const r of sched) {
    if (r.dueDate >= today) break;
    dueRaw += r.amountCents;
    if (since === null && Math.round((dueRaw * inv.amountCents) / total) > paid) since = r.dueDate;
  }
  const dueToDate = Math.round((dueRaw * inv.amountCents) / total);
  const overdueCents = Math.max(0, Math.min(outstanding, dueToDate - paid));
  return { overdueCents, since: overdueCents > 0 ? since : null };
}

export function expectedDues(invoices: readonly SourceInvoice[], today: string): DuesExpectation {
  const byClass = new Map<string, DuesExpectation['byClass'][number]>();
  const byStatus = new Map<string, DuesExpectation['byStatus'][number]>();
  const overdue: DuesExpectation['overdue'] = [];
  for (const inv of invoices) {
    const s = byStatus.get(inv.status) ?? { status: inv.status, count: 0, amountCents: 0 };
    s.count += 1;
    s.amountCents += inv.amountCents;
    byStatus.set(inv.status, s);
    if (!collectible(inv.status)) continue;
    const outstanding = Math.max(0, inv.amountCents - inv.paidCents);
    if (outstanding === 0) continue;
    const key = inv.classId ?? 'unassigned';
    const c = byClass.get(key) ?? {
      classId: key,
      openCount: 0,
      overdueCount: 0,
      openCents: 0,
      overdueCents: 0,
    };
    c.openCount += 1;
    c.openCents += outstanding;
    const o = overdueOf(inv, outstanding, today);
    if (o.overdueCents > 0) {
      c.overdueCount += 1;
      c.overdueCents += o.overdueCents;
      overdue.push({
        invoiceId: inv.id,
        invoiceNumber: inv.invoiceNumber,
        studentId: inv.studentId,
        classId: inv.classId,
        amountCents: outstanding,
        overdueCents: o.overdueCents,
        overdueDays: Math.max(1, daysBetween(o.since!, today)),
      });
    }
    byClass.set(key, c);
  }
  return { byClass: [...byClass.values()], byStatus: [...byStatus.values()], overdue };
}

// ─── Payroll ────────────────────────────────────────────────────────────────

export function daysInMonth(month: string): number {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

export interface PayrollSource {
  staffId: string;
  monthlyGrossCents: number;
  /** Attendance status per date in the month (present | absent | leave | half_day). */
  attendance: ReadonlyArray<{ date: string; status: string }>;
  /** Approved unpaid-leave dates inside the month. */
  unpaidLeaveDates?: readonly string[];
}

export interface PayrollExpectation {
  staffId: string;
  daysPresent: number;
  leaveDays: number;
  absentDays: number;
  lopDays: number;
  grossCents: number;
  deductionsCents: number;
  netCents: number;
  /** Days in the month minus LOP days. */
  payableDays: number;
}

export function expectedPayroll(src: PayrollSource, month: string): PayrollExpectation {
  const days = daysInMonth(month);
  const weight = new Map<string, number>();
  const bump = (d: string, w: number) => weight.set(d, Math.max(weight.get(d) ?? 0, w));
  let present = 0;
  let leave = 0;
  let absent = 0;
  for (const a of src.attendance) {
    if (!a.date.startsWith(`${month}-`)) continue;
    if (a.status === 'present') present += 1;
    else if (a.status === 'leave') leave += 1;
    else if (a.status === 'absent') {
      absent += 1;
      bump(a.date, 2);
    } else if (a.status === 'half_day') bump(a.date, 1);
  }
  for (const d of src.unpaidLeaveDates ?? []) if (d.startsWith(`${month}-`)) bump(d, 2);
  const halfDays = [...weight.values()].reduce((s, w) => s + w, 0);
  const gross = src.monthlyGrossCents;
  const deduction =
    gross === 0 || halfDays === 0
      ? 0
      : Math.min(gross, Math.round((gross * halfDays) / (2 * days) / 100) * 100);
  return {
    staffId: src.staffId,
    daysPresent: present,
    leaveDays: leave,
    absentDays: absent,
    lopDays: halfDays / 2,
    grossCents: gross,
    deductionsCents: deduction,
    netCents: gross - deduction,
    payableDays: days - halfDays / 2,
  };
}

// ─── Board packs ────────────────────────────────────────────────────────────

export interface PackSpec {
  code: string;
  requiredSubjects: readonly string[];
  optionalSubjects: readonly string[];
  passMark: number;
  marksheetFields: ReadonlyArray<{ source: string; exportKey: string }>;
  examResultFields: ReadonlyArray<{ source: string; exportKey: string }>;
  securityMark: string;
}

export interface BoardCandidateSource {
  studentId: string;
  name: string;
  nationalId: string | null;
  /** Eligible (locked/published) grade per subject code. */
  grades: Record<string, { marks: number | null; grade: string | null }>;
}

export function boardBand(code: string, v: number): string {
  if (code === 'MH-STATE') {
    if (v >= 75) return 'Distinction';
    if (v >= 60) return 'First';
    if (v >= 45) return 'Second';
    if (v >= 35) return 'Pass';
    return 'Fail';
  }
  if (code === 'ICSE') {
    for (const [min, band] of [
      [90, '1'],
      [80, '2'],
      [70, '3'],
      [60, '4'],
      [50, '5'],
      [40, '6'],
      [35, '7'],
    ] as const)
      if (v >= min) return band;
    return 'Fail';
  }
  for (const [min, band] of [
    [91, 'A1'],
    [81, 'A2'],
    [71, 'B1'],
    [61, 'B2'],
    [51, 'C1'],
    [41, 'C2'],
    [33, 'D'],
  ] as const)
    if (v >= min) return band;
  return 'E';
}

export function boardResult(pack: PackSpec, c: BoardCandidateSource): string {
  const pass = pack.code === 'ICSE' ? 'Pass' : 'PASS';
  const fail = pack.code === 'ICSE' ? 'Fail' : 'FAIL';
  let failed = false;
  for (const s of pack.requiredSubjects) {
    const g = c.grades[s];
    if (!g) return 'INCOMPLETE';
    if (g.marks != null && g.marks < pack.passMark) failed = true;
  }
  return failed ? fail : pass;
}

export function boardGradeCell(
  pack: PackSpec,
  g: { marks: number | null; grade: string | null } | undefined,
) {
  if (!g) return '';
  if (g.grade) return g.grade;
  return g.marks != null ? boardBand(pack.code, g.marks) : '';
}

export function marksheetHeader(pack: PackSpec): string[] {
  const key = (src: string) =>
    pack.marksheetFields.find((f) => f.source === src)?.exportKey ?? `?${src}`;
  return [
    key('nationalId'),
    key('studentName'),
    key('affiliationCode'),
    key('centreCode'),
    ...pack.requiredSubjects.flatMap((s) => [`${s}_marks`, `${s}_grade`]),
    key('result'),
    'security_mark',
  ];
}

export function expectedMarksheetRow(
  pack: PackSpec,
  c: BoardCandidateSource,
  affiliation: string,
  centre: string,
): string[] {
  return [
    c.nationalId ?? c.studentId,
    c.name,
    affiliation,
    centre,
    ...pack.requiredSubjects.flatMap((s) => [
      c.grades[s]?.marks != null ? String(c.grades[s].marks) : '',
      boardGradeCell(pack, c.grades[s]),
    ]),
    boardResult(pack, c),
    pack.securityMark,
  ];
}

/** A candidate is board-ready when every required subject has an eligible grade. */
export function boardReady(pack: PackSpec, c: BoardCandidateSource): boolean {
  return pack.requiredSubjects.every((s) => {
    const g = c.grades[s];
    return Boolean(g && (g.marks != null || (g.grade != null && g.grade !== '')));
  });
}

// ─── Statutory Group A (PR-A), recomputed independently of @proctira/backend-report ──

/** Decision j register mark letters. */
const REGISTER_MARK: Record<string, string> = {
  PRESENT: 'P',
  ABSENT: 'A',
  LATE: 'L',
  EXCUSED: 'E',
  EARLY_DEPARTURE: 'ED',
};

export function monthDays(month: string): string[] {
  return Array.from(
    { length: daysInMonth(month) },
    (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`,
  );
}

export interface RegisterStudent {
  id: string;
  name: string;
}

export interface RegisterExpectation {
  /** studentId -> day (YYYY-MM-DD) -> cell text ('P', 'H', '' ...). */
  cells: Map<string, Map<string, string>>;
  totals: Map<
    string,
    { present: number; absent: number; excused: number; marked: number; pct: number | '' }
  >;
}

/**
 * Decision j: day-level marks only, holidays H (not counted), PRESENT/LATE 1,
 * EARLY_DEPARTURE 0.5, % = present / marked days (db/sql/042), 1 decimal.
 */
export function expectedAttendanceRegister(
  month: string,
  students: readonly RegisterStudent[],
  dayMarks: ReadonlyArray<{ studentId: string; day: string; status: string }>,
  holidays: ReadonlySet<string>,
): RegisterExpectation {
  const mark = new Map<string, string>();
  for (const m of dayMarks) mark.set(`${m.studentId}|${m.day}`, m.status);
  const cells: RegisterExpectation['cells'] = new Map();
  const totals: RegisterExpectation['totals'] = new Map();
  for (const s of students) {
    const row = new Map<string, string>();
    let present = 0;
    let absent = 0;
    let excused = 0;
    let marked = 0;
    for (const day of monthDays(month)) {
      if (holidays.has(day)) {
        row.set(day, 'H');
        continue;
      }
      const status = mark.get(`${s.id}|${day}`);
      row.set(day, status ? (REGISTER_MARK[status] ?? status) : '');
      if (!status) continue;
      marked += 1;
      if (status === 'PRESENT' || status === 'LATE') present += 1;
      if (status === 'EARLY_DEPARTURE') present += 0.5;
      if (status === 'ABSENT') absent += 1;
      if (status === 'EXCUSED') excused += 1;
    }
    cells.set(s.id, row);
    totals.set(s.id, {
      present,
      absent,
      excused,
      marked,
      pct: marked ? Math.round((present * 1000) / marked) / 10 : '',
    });
  }
  return { cells, totals };
}

export interface TuitionInvoiceSource {
  studentId: string;
  title: string;
  /** null for an ad-hoc invoice. */
  structureCents: number | null;
  components: ReadonlyArray<{ name: string; cents: number }>;
  payments: ReadonlyArray<{ cents: number; status: string; paidAt: Date }>;
  refunds: ReadonlyArray<{ cents: number; status: string; createdAt: Date }>;
}

/**
 * Decision h: tuition share per invoice (components named "...tuition...", or the
 * whole ad-hoc invoice titled with the word "tuition"), FY by the payment date in
 * `timeZone`, net of posted refunds, rounded to the rupee per student; students
 * with at least one counted receipt.
 */
export function expectedTuitionPaid(
  invoices: readonly TuitionInvoiceSource[],
  fyLabel: string,
  timeZone: string,
): Map<string, { rupees: number; receipts: number }> {
  const start = `${fyLabel.slice(0, 4)}-04-01`;
  const end = `${Number(fyLabel.slice(0, 4)) + 1}-03-31`;
  const inFy = (d: Date) => {
    const day = dateInZone(d, timeZone);
    return day >= start && day <= end;
  };
  const acc = new Map<string, { cents: number; receipts: number }>();
  for (const inv of invoices) {
    let share = 0;
    if (inv.structureCents === null) {
      share = /\btuition\b/i.test(inv.title) ? 1 : 0;
    } else if (inv.structureCents > 0) {
      const tuition = inv.components
        .filter((c) => c.name.toLowerCase().includes('tuition'))
        .reduce((n, c) => n + c.cents, 0);
      share = Math.min(1, tuition / inv.structureCents);
    }
    if (share === 0) continue;
    const paid = inv.payments.filter((p) => p.status === 'succeeded' && inFy(p.paidAt));
    const refunded = inv.refunds
      .filter((r) => r.status === 'posted' && inFy(r.createdAt))
      .reduce((n, r) => n + r.cents, 0);
    const e = acc.get(inv.studentId) ?? { cents: 0, receipts: 0 };
    e.cents += (paid.reduce((n, p) => n + p.cents, 0) - refunded) * share;
    e.receipts += paid.length;
    acc.set(inv.studentId, e);
  }
  const out = new Map<string, { rupees: number; receipts: number }>();
  for (const [id, e] of acc) {
    if (e.receipts > 0)
      out.set(id, { rupees: Math.max(0, Math.round(e.cents / 100)), receipts: e.receipts });
  }
  return out;
}

/** UDISE+ DCF 4.1.2 gender bucket. */
export function udiseGender(raw: string | null): 'Boys' | 'Girls' | 'Transgender' | 'Not recorded' {
  const v = (raw ?? '').trim().toLowerCase();
  if (['m', 'male', 'boy', 'boys'].includes(v)) return 'Boys';
  if (['f', 'female', 'girl', 'girls'].includes(v)) return 'Girls';
  if (['t', 'transgender', 'trans', 'third gender'].includes(v)) return 'Transgender';
  return 'Not recorded';
}

/** UDISE+ DCF 4.1.13 social category. */
export function udiseCategory(raw: string | null): string {
  const v = (raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (['GENERAL', 'GEN', 'GN', '1'].includes(v)) return 'General';
  if (['SC', 'SCHEDULEDCASTE', '2'].includes(v)) return 'SC';
  if (['ST', 'SCHEDULEDTRIBE', '3'].includes(v)) return 'ST';
  if (['OBC', 'OTHERBACKWARDCLASS', 'OTHERBACKWARDCLASSES', '4'].includes(v)) return 'OBC';
  return 'Not recorded';
}

/** UDISE+ DCF 4.1.17: a CWSN value is "yes" unless blank or a no-word. */
export function udiseCwsn(raw: string | null): boolean {
  const v = (raw ?? '').trim().toLowerCase();
  if (!v) return false;
  return !['no', 'n', 'false', '0', '2', 'none', 'nil', 'na', 'n/a'].includes(v);
}

/** Enrolment matrix rows keyed `class|category` -> gender counts, CWSN and total. */
export function expectedUdiseEnrolment(
  students: ReadonlyArray<{
    grade: string;
    gender: string | null;
    category: string | null;
    cwsn?: string | null;
  }>,
): Map<string, Record<string, number>> {
  const out = new Map<string, Record<string, number>>();
  for (const s of students) {
    const key = `${s.grade}|${udiseCategory(s.category)}`;
    const row = out.get(key) ?? {
      Boys: 0,
      Girls: 0,
      Transgender: 0,
      'Not recorded': 0,
      CWSN: 0,
      Total: 0,
    };
    row[udiseGender(s.gender)]! += 1;
    if (udiseCwsn(s.cwsn ?? null)) row['CWSN']! += 1;
    row['Total']! += 1;
    out.set(key, row);
  }
  return out;
}

/** DCF section 3: teaching when the position is a cadre code or names teaching work. */
export function udiseTeaching(position: string | null): boolean {
  const p = (position ?? '').trim();
  if (!p) return false;
  if (['PGT', 'TGT', 'PRT', 'NTT'].includes(p.toUpperCase())) return true;
  return /\b(teacher|teaching|faculty|lecturer|professor|tutor|instructor)\b/i.test(p);
}

export interface UdiseStaffSource {
  firstName: string | null;
  lastName: string | null;
  dob: string | null;
  gender: string | null;
  position: string | null;
  qualification: string | null;
}

/**
 * DCF 3.1 counts (teaching / non-teaching x Male, Female, Transgender, not
 * recorded) and the 3.3 teacher rows (upper-case name, gender label,
 * DD/MM/YYYY date of birth, position, qualification).
 */
export function expectedUdiseStaff(staff: readonly UdiseStaffSource[]): {
  counts: Record<'Teaching' | 'Non-teaching', Record<string, number>>;
  teachers: Array<{
    name: string;
    gender: string;
    dob: string;
    position: string;
    qualification: string;
  }>;
} {
  const label = {
    Boys: 'Male',
    Girls: 'Female',
    Transgender: 'Transgender',
    'Not recorded': 'Not recorded',
  };
  const empty = () => ({ Male: 0, Female: 0, Transgender: 0, 'Not recorded': 0, Total: 0 });
  const counts = { Teaching: empty(), 'Non-teaching': empty() } as Record<
    'Teaching' | 'Non-teaching',
    Record<string, number>
  >;
  const teachers: ReturnType<typeof expectedUdiseStaff>['teachers'] = [];
  for (const s of staff) {
    const gender = label[udiseGender(s.gender)];
    const position = (s.position ?? '').trim();
    const teaching = udiseTeaching(position);
    const c = counts[teaching ? 'Teaching' : 'Non-teaching'];
    c[gender]! += 1;
    c['Total']! += 1;
    if (!teaching) continue;
    teachers.push({
      name: [s.firstName, s.lastName]
        .map((v) => (v ?? '').trim())
        .filter(Boolean)
        .join(' ')
        .toUpperCase(),
      gender,
      dob: s.dob ? `${s.dob.slice(8, 10)}/${s.dob.slice(5, 7)}/${s.dob.slice(0, 4)}` : '',
      position,
      qualification: s.qualification ?? '',
    });
  }
  return { counts, teachers };
}

export type PoshanStageName =
  'Bal Vatika' | 'Primary' | 'Upper Primary' | 'Outside scheme coverage';

/**
 * MDCF stage: pre-primary names (Balvatika, KG, LKG/UKG, nursery, pre-primary,
 * BV codes) are Bal Vatika whatever their number; else the first number or
 * roman numeral: 1-5 Primary, 6-8 Upper Primary, other numbers outside
 * coverage; no number Bal Vatika.
 */
export function poshanStageOf(code: string, name: string): PoshanStageName {
  const pre =
    /(?<![a-z])(bal[\s-]*vatika|nursery|pre[\s-]*(?:primary|nursery|school|kg)|play[\s-]*(?:group|school)|[lu]kg|kg|bv)(?![a-z])/i;
  if (pre.test(code) || pre.test(name)) return 'Bal Vatika';
  const roman: Record<string, number> = {
    I: 1,
    II: 2,
    III: 3,
    IV: 4,
    V: 5,
    VI: 6,
    VII: 7,
    VIII: 8,
  };
  for (const text of [code, name]) {
    const d = /(\d+)/.exec(text);
    const r = /\b(VIII|VII|VI|IV|V|III|II|I)\b/.exec(text.toUpperCase());
    const n = d ? Number(d[1]) : r ? roman[r[1]!]! : null;
    if (n === null) continue;
    if (n >= 1 && n <= 5) return 'Primary';
    if (n >= 6 && n <= 8) return 'Upper Primary';
    return 'Outside scheme coverage';
  }
  return 'Bal Vatika';
}

export interface PoshanEnrolment {
  classId: string;
  studentId: string;
  enrolledAt: string;
  exitedAt: string | null;
  status: string;
}

/**
 * PM POSHAN roll: on a day, enrolled on or before it and not exited before it
 * (an exited row counts up to its exit date); in the month, the same over the
 * month window. Distinct students per class.
 */
export function expectedPoshanRoll(
  month: string,
  enrolments: readonly PoshanEnrolment[],
  days: readonly string[],
): { onDay: Map<string, number>; inMonth: Map<string, number> } {
  const start = `${month}-01`;
  const end = monthDays(month).at(-1)!;
  const live = (e: PoshanEnrolment) => e.status === 'ENROLLED' || e.exitedAt !== null;
  const sets = new Map<string, Set<string>>();
  const add = (key: string, id: string) => {
    const set = sets.get(key) ?? new Set<string>();
    set.add(id);
    sets.set(key, set);
  };
  for (const e of enrolments) {
    if (!live(e)) continue;
    if (e.enrolledAt <= end && (e.exitedAt === null || e.exitedAt >= start))
      add(`month|${e.classId}`, e.studentId);
    for (const d of days) {
      if (e.enrolledAt <= d && (e.exitedAt === null || e.exitedAt >= d))
        add(`${d}|${e.classId}`, e.studentId);
    }
  }
  const onDay = new Map<string, number>();
  const inMonth = new Map<string, number>();
  for (const [key, set] of sets) {
    if (key.startsWith('month|')) inMonth.set(key.slice('month|'.length), set.size);
    else onDay.set(key, set.size);
  }
  return { onDay, inMonth };
}

/**
 * Decision i: school days = non-holiday days with a day-level mark in an
 * eligible class; present = PRESENT + LATE + EARLY_DEPARTURE.
 */
export function expectedPoshanCounts(
  month: string,
  classIds: readonly string[],
  dayMarks: ReadonlyArray<{ classId: string; day: string; status: string }>,
  holidays: ReadonlySet<string>,
): {
  schoolDays: string[];
  daily: Map<string, { present: number; marked: number }>;
  monthly: Map<string, { presentDays: number; daysMarked: number }>;
} {
  const eligible = new Set(classIds);
  const daily = new Map<string, { present: number; marked: number }>();
  const days = new Set<string>();
  for (const m of dayMarks) {
    if (!eligible.has(m.classId) || holidays.has(m.day) || !m.day.startsWith(month)) continue;
    days.add(m.day);
    const key = `${m.day}|${m.classId}`;
    const e = daily.get(key) ?? { present: 0, marked: 0 };
    e.marked += 1;
    if (['PRESENT', 'LATE', 'EARLY_DEPARTURE'].includes(m.status)) e.present += 1;
    daily.set(key, e);
  }
  const schoolDays = [...days].sort();
  const monthly = new Map<string, { presentDays: number; daysMarked: number }>();
  for (const c of classIds) {
    let presentDays = 0;
    let daysMarked = 0;
    for (const d of schoolDays) {
      const e = daily.get(`${d}|${c}`);
      if (!e) continue;
      presentDays += e.present;
      daysMarked += 1;
    }
    monthly.set(c, { presentDays, daysMarked });
  }
  return { schoolDays, daily, monthly };
}
// ─── Payroll statutory columns (PR-B6) ─────────────────────────────────────

interface RuleVersion {
  version: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  [k: string]: unknown;
}

export interface StatutoryRuleFiles {
  epf: RuleVersion[];
  esi: RuleVersion[];
  tds: RuleVersion[];
  gratuity: RuleVersion[];
  bonus: RuleVersion[];
}

/** The engine's versioned rule files (packages/backend/staff/src/statutory/rules). */
export function loadStatutoryRules(repoRoot: string): StatutoryRuleFiles {
  const dir = join(repoRoot, 'packages/backend/staff/src/statutory/rules');
  const read = (f: string) =>
    (JSON.parse(readFileSync(join(dir, f), 'utf8')) as { versions: RuleVersion[] }).versions;
  return {
    epf: read('epf.json'),
    esi: read('esi.json'),
    tds: read('tds.json'),
    gratuity: read('gratuity.json'),
    bonus: read('bonus.json'),
  };
}

const inForce = (vs: RuleVersion[], d: string): RuleVersion => {
  const v = vs.find((x) => x.effectiveFrom <= d && (x.effectiveTo === null || d <= x.effectiveTo));
  if (!v) throw new Error(`no rule version on ${d}`);
  return v;
};

export interface PtSlabSource {
  fromCents: number;
  toCents: number | null;
  amountCents: number;
  gender?: string;
  monthOverrides?: Record<string, number>;
}

export interface StatutorySource {
  month: string;
  dateOfBirth: string;
  pfEnrolled: boolean;
  epsEligible: boolean;
  isPwd: boolean;
  gender: string | null;
  ptStateCode: string | null;
  taxRegime: 'new' | 'old';
  basicDaCents: number | null;
  fullMonthGrossCents: number;
  grossCents: number;
  lopCents: number;
  payableDays: number;
  esiPeriodStartWagesCents: number;
  settings: {
    pt?: { byState?: Record<string, { slabs: PtSlabSource[] }> };
    esi?: { applicable?: boolean };
    epf?: { restrictToCeiling?: boolean };
  } | null;
  declaration: {
    sec80cCents: number;
    sec80dCents: number;
    hraExemptCents: number;
    otherCents: number;
    previousEmployerIncomeCents: number;
    previousEmployerTdsCents: number;
  } | null;
  history: {
    postedGrossCents: number;
    tdsCents: number;
    epfEmployeeCents: number;
    ptCents: number;
  };
}

export interface StatutoryExpectation {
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
  ptNotConfigured: boolean;
  employeeTotalCents: number;
}

/** Tax year '2026-27' of a month; April is month 0 of the year. */
export function taxYearOf(month: string): { taxYear: string; index: number } {
  const y = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7));
  const start = m >= 4 ? y : y - 1;
  return { taxYear: `${start}-${String((start + 1) % 100).padStart(2, '0')}`, index: (m + 8) % 12 };
}

export function expectedPayrollStatutory(
  rules: StatutoryRuleFiles,
  src: StatutorySource,
): StatutoryExpectation {
  const days = daysInMonth(src.month);
  const monthStart = `${src.month}-01`;
  const earned = Math.max(0, src.grossCents - src.lopCents);
  const rupee = (paise: number) => Math.round(paise / 100) * 100;

  // EPF: day-by-day ceiling, wage = Basic + DA x payable / days (fallback: gross).
  let epf = { wages: 0, eps: 0, edli: 0, ee: 0, epsAmt: 0, er: 0, ncp: 0 };
  if (src.pfEnrolled) {
    const basic = src.basicDaCents ?? src.fullMonthGrossCents;
    const paid = Math.min(Math.max(src.payableDays, 0), days);
    const wageEarned = (basic * paid) / days;
    let capped = 0;
    let rule: RuleVersion | null = null;
    for (let d = 1; d <= days; d += 1) {
      rule = inForce(rules.epf, `${src.month}-${String(d).padStart(2, '0')}`);
      capped += Math.min(wageEarned, Number(rule['wageCeilingCents'])) / days;
    }
    const restrict = src.settings?.epf?.restrictToCeiling ?? true;
    const wages = rupee(restrict ? capped : wageEarned);
    const cap = Math.min(wages, rupee(capped));
    const [by, bm, bd] = src.dateOfBirth.split('-').map(Number) as [number, number, number];
    const age =
      Number(src.month.slice(0, 4)) -
      by -
      (Number(src.month.slice(5, 7)) < bm || (Number(src.month.slice(5, 7)) === bm && 1 < bd)
        ? 1
        : 0);
    const epsOn = src.epsEligible && age < Number(rule!['epsMaxAgeYears']);
    const ee = Math.round((wages * Number(rule!['employeeRateBp'])) / 1e6) * 100;
    const epsAmt = epsOn ? Math.round((cap * Number(rule!['epsRateBp'])) / 1e6) * 100 : 0;
    epf = {
      wages,
      eps: epsOn ? cap : 0,
      edli: cap,
      ee,
      epsAmt,
      er: ee - epsAmt,
      ncp: Math.max(0, Math.ceil(days - paid - 1e-9)),
    };
  }

  // ESI: covered by period-start wages; employee exempt at a low daily wage; round up.
  let esi = { wages: 0, ee: 0, er: 0 };
  if (src.settings?.esi?.applicable) {
    const r = inForce(rules.esi, monthStart);
    const limit = Number(src.isPwd ? r['pwdWageCeilingCents'] : r['wageCeilingCents']);
    if (src.esiPeriodStartWagesCents <= limit) {
      const exempt =
        earned > 0 &&
        src.payableDays > 0 &&
        earned / src.payableDays <= Number(r['employeeExemptDailyWageCents']);
      esi = {
        wages: earned,
        ee: exempt ? 0 : Math.ceil((earned * Number(r['employeeRateBp'])) / 1e6) * 100,
        er: Math.ceil((earned * Number(r['employerRateBp'])) / 1e6) * 100,
      };
    }
  }

  // PT: tenant table for the profile state; gender table first.
  let pt = 0;
  let ptNotConfigured = true;
  const table = src.ptStateCode ? src.settings?.pt?.byState?.[src.ptStateCode]?.slabs : undefined;
  if (table && table.length > 0) {
    ptNotConfigured = false;
    const g = src.gender ? table.filter((x) => x.gender === src.gender) : [];
    const use = g.length > 0 ? g : table.filter((x) => !x.gender);
    const hit = use.find(
      (x) => earned >= x.fromCents && (x.toCents === null || earned <= x.toCents),
    );
    pt = hit ? (hit.monthOverrides?.[src.month.slice(5, 7)] ?? hit.amountCents) : 0;
  }

  // TDS: projection over the tax year.
  const { taxYear, index } = taxYearOf(src.month);
  const t = rules.tds.find((x) => x['taxYear'] === taxYear);
  let tds = 0;
  if (t) {
    const reg = (t['regimes'] as Record<string, Record<string, unknown>>)[src.taxRegime]!;
    const d = src.declaration;
    const left = 12 - index;
    const gross =
      (d?.previousEmployerIncomeCents ?? 0) +
      src.history.postedGrossCents +
      earned +
      src.fullMonthGrossCents * (left - 1);
    let ded = Number(reg['standardDeductionCents']);
    if (reg['allowsProfessionalTax']) ded += src.history.ptCents + pt * left;
    if (reg['allowsChapterVIA']) {
      ded +=
        Math.min(
          Number(reg['sec80cCapCents']),
          (d?.sec80cCents ?? 0) + src.history.epfEmployeeCents + epf.ee * left,
        ) +
        (d?.sec80dCents ?? 0) +
        (d?.hraExemptCents ?? 0) +
        (d?.otherCents ?? 0);
    }
    const taxable =
      Math.round(Math.max(0, gross - ded) / Number(t['roundIncomeToCents'])) *
      Number(t['roundIncomeToCents']);
    if (taxable <= Number(t['surchargeThresholdCents'])) {
      let tax = 0;
      let lower = 0;
      for (const sl of reg['slabs'] as Array<{ upToCents: number | null; rateBp: number }>) {
        const upper = sl.upToCents ?? Infinity;
        tax += (Math.max(0, Math.min(taxable, upper) - lower) * sl.rateBp) / 10_000;
        lower = upper;
        if (taxable <= upper) break;
      }
      const rb = reg['rebate'] as {
        maxTaxableCents: number;
        maxRebateCents: number;
        marginalRelief: boolean;
      };
      if (taxable <= rb.maxTaxableCents) tax = Math.max(0, tax - rb.maxRebateCents);
      else if (rb.marginalRelief) tax = Math.min(tax, taxable - rb.maxTaxableCents);
      const step = Number(t['roundTaxToCents']);
      const annual = Math.round((tax * (1 + Number(t['cessBp']) / 10_000)) / step) * step;
      const due = annual - src.history.tdsCents - (d?.previousEmployerTdsCents ?? 0);
      tds = Math.max(0, Math.round(due / left / 100) * 100);
    }
  }

  // Cap employee deductions at earned pay: TDS first, then PT, ESI, EPF.
  let room = earned;
  const takeEpf = Math.min(epf.ee, room);
  room -= takeEpf;
  const takeEsi = Math.min(esi.ee, room);
  room -= takeEsi;
  const takePt = Math.min(pt, room);
  room -= takePt;
  const takeTds = Math.min(tds, room);
  return {
    epfWagesCents: epf.wages,
    epsWagesCents: epf.eps,
    edliWagesCents: epf.edli,
    epfEmployeeCents: takeEpf,
    epsCents: epf.epsAmt,
    epfEmployerCents: epf.er,
    ncpDays: epf.ncp,
    esiWagesCents: esi.wages,
    esiEmployeeCents: takeEsi,
    esiEmployerCents: esi.er,
    ptCents: takePt,
    tdsCents: takeTds,
    ptNotConfigured,
    employeeTotalCents: takeEpf + takeEsi + takePt + takeTds,
  };
}

// ─── CBSE registration / LOC (PR-CBSE), recomputed independently of @proctira/backend-report ──

export type CbseLevel = 'IX' | 'X' | 'XI' | 'XII';

const CBSE_ROMAN: Record<string, CbseLevel> = { IX: 'IX', X: 'X', XI: 'XI', XII: 'XII' };
const CBSE_NUMBER: Record<number, CbseLevel> = { 9: 'IX', 10: 'X', 11: 'XI', 12: 'XII' };

/** Decision v on one text: letter and digit runs; one distinct level or none. */
export function cbseLevelOfText(text: string | null | undefined): CbseLevel | null {
  const found = new Set<CbseLevel>();
  for (const token of (text ?? '').toUpperCase().match(/[A-Z]+|\d+/g) ?? []) {
    if (/^\d+$/.test(token)) {
      const level = token.length <= 2 ? CBSE_NUMBER[Number(token)] : undefined;
      if (level) found.add(level);
    } else {
      const level = CBSE_ROMAN[token];
      if (level) found.add(level);
    }
  }
  return found.size === 1 ? [...found][0]! : null;
}

/** Decision v: the grade code decides; the name when the code reads as no level. */
export function cbseLevelOf(code: string, name: string): CbseLevel | null {
  return cbseLevelOfText(code) ?? cbseLevelOfText(name);
}

/** Column labels the CBSE export must carry (the circulars' data items, PR-CBSE C1). */
export function cbseHeader(kind: 'registration' | 'loc'): string[] {
  return [
    'S.No',
    'Admission no',
    'Class / section',
    ...(kind === 'loc' ? ['CBSE registration no (Class IX/XI)'] : []),
    "Candidate's name (as per admission register)",
    "Mother's name",
    "Father's name",
    "Guardian's name",
    'Date of birth (DD/MM/YYYY)',
    'Gender',
    'Category (General/SC/ST/OBC)',
    'CWSN / PwD type',
    'Minority',
    'Single girl child',
    'APAAR ID',
    'Subject codes (in order)',
  ];
}

export interface CbseStudentSource {
  studentId: string;
  firstName: string | null;
  lastName: string | null;
  dob: string | null;
  gender: string | null;
  admissionNumber: string | null;
  className: string | null;
  gradeCode: string;
  gradeName: string;
  customData: Record<string, unknown> | null;
}

function cbseText(v: unknown): string | null {
  if (typeof v === 'string') return v.trim() || null;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  return null;
}

function cbseFirst(cd: Record<string, unknown>, keys: string[]): string | null {
  for (const k of keys) {
    const t = cbseText(cd[k]);
    if (t !== null) return t;
  }
  return null;
}

export interface CbseExpectation {
  /** Rows without S.No, as cell text in header order (from column 2). */
  rows: string[][];
  /** [studentId, field label, 'Missing' | 'Invalid'] */
  gaps: Array<[string, string, string]>;
}

/** Expected candidate rows and gaps for `level` from the school's ENROLLED students. */
export function expectedCbseCandidates(
  students: readonly CbseStudentSource[],
  kind: 'registration' | 'loc',
  level: CbseLevel,
): CbseExpectation {
  const rows: string[][] = [];
  const gaps: CbseExpectation['gaps'] = [];
  for (const s of students) {
    if (cbseLevelOf(s.gradeCode, s.gradeName) !== level) continue;
    const cd = s.customData ?? {};
    const name = [s.firstName, s.lastName]
      .map((v) => (v ?? '').trim())
      .filter(Boolean)
      .join(' ');
    const mother = cbseFirst(cd, ['motherName']);
    const father = cbseFirst(cd, ['fatherName']);
    const guardian = cbseFirst(cd, ['guardianName']);
    const dob = s.dob ? `${s.dob.slice(8, 10)}/${s.dob.slice(5, 7)}/${s.dob.slice(0, 4)}` : null;
    const g = (s.gender ?? '').trim();
    const gl = g.toLowerCase();
    const gender = !g
      ? null
      : ['m', 'male', 'boy', 'boys'].includes(gl)
        ? 'Male'
        : ['f', 'female', 'girl', 'girls'].includes(gl)
          ? 'Female'
          : ['t', 'transgender', 'trans', 'third gender'].includes(gl)
            ? 'Transgender'
            : null;
    const catRaw = cbseFirst(cd, ['category', 'socialCategory']);
    const cat = catRaw ? udiseCategory(catRaw) : null;
    const catOk = cat !== null && cat !== 'Not recorded';
    const apaar = cbseFirst(cd, ['apaarId']);
    const rawSubjects = cd['cbseSubjectCodes'];
    const subjects = (
      Array.isArray(rawSubjects)
        ? rawSubjects.map((v) => cbseText(v))
        : typeof rawSubjects === 'string'
          ? rawSubjects.split(',').map((v) => v.trim())
          : []
    ).filter((v): v is string => Boolean(v));
    const admission =
      (s.admissionNumber ?? '').trim() || cbseFirst(cd, ['admissionNo', 'admissionNumber']) || '';
    rows.push([
      admission,
      s.className ?? '',
      ...(kind === 'loc' ? [cbseFirst(cd, ['cbseRegistrationNo']) ?? ''] : []),
      name,
      mother ?? '',
      father ?? '',
      guardian ?? '',
      dob ?? '',
      gender ?? g,
      catOk ? cat : (catRaw ?? ''),
      cbseFirst(cd, ['cwsn', 'disabilityType']) ?? '',
      cbseFirst(cd, ['minority']) ?? '',
      cbseFirst(cd, ['singleGirlChild']) ?? '',
      apaar ?? '',
      subjects.join(', '),
    ]);
    const gap = (label: string, problem: string) => gaps.push([s.studentId, label, problem]);
    if (!name) gap("Candidate's name (as per admission register)", 'Missing');
    if (!mother) gap("Mother's name", 'Missing');
    if (!father && !guardian) gap("Father's name", 'Missing');
    if (!dob) gap('Date of birth (DD/MM/YYYY)', 'Missing');
    if (!g) gap('Gender', 'Missing');
    else if (!gender) gap('Gender', 'Invalid');
    if (!catRaw) gap('Category (General/SC/ST/OBC)', 'Missing');
    else if (!catOk) gap('Category (General/SC/ST/OBC)', 'Invalid');
    if (apaar && !/^\d{12}$/.test(apaar)) gap('APAAR ID', 'Invalid');
    if (subjects.length === 0) gap('Subject codes (in order)', 'Missing');
    else if (subjects.some((c) => !/^\d{3}$/.test(c))) gap('Subject codes (in order)', 'Invalid');
  }
  return { rows, gaps };
}

// ─── PR-B7 payroll returns ──────────────────────────────────────────────────

/** ECR member name rule: letters, digits, space, dot, apostrophe, hyphen; the rest is a space. */
export function ecrName(name: string): string {
  return name
    .replace(/[^\p{L}\p{N} .'-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const rupeesOf = (paise: number) => Math.round(paise / 100);

/** One ECR line (11 fields, `#~#`) from a posted line's statutory block. */
export function expectedEcrLine(
  uan: string,
  name: string,
  st: Readonly<Record<string, number>>,
): string {
  return [
    uan,
    ecrName(name),
    rupeesOf(st['taxableGrossCents'] ?? 0),
    rupeesOf(st['epfWagesCents'] ?? 0),
    rupeesOf(st['epsWagesCents'] ?? 0),
    rupeesOf(st['edliWagesCents'] ?? 0),
    rupeesOf(st['epfEmployeeCents'] ?? 0),
    rupeesOf(st['epsCents'] ?? 0),
    rupeesOf(st['epfEmployerCents'] ?? 0),
    st['ncpDays'] ?? 0,
    0,
  ].join('#~#');
}

/** Indian grouping of whole rupees (12345678 paise -> "1,23,457"). */
export function formatInr(paise: number): string {
  const n = Math.abs(Math.round(paise / 100));
  const s = String(n);
  const tail = s.slice(-3);
  const head = s.slice(0, -3);
  const grouped = head ? `${head.replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${tail}` : tail;
  return `${paise < 0 ? '-' : ''}${grouped}`;
}

export interface GratuityExpectation {
  years: number;
  months: number;
  days: number;
  yearsCounted: number;
  eligible: boolean;
  accruedCents: number | null;
  payableCents: number | null;
}

/** Gratuity on `asOf` (inclusive) from the earliest contract start (rules/gratuity.json). */
export function expectedGratuity(
  rules: StatutoryRuleFiles,
  src: { asOf: string; start: string; contractType: string; wagesCents: number | null },
): GratuityExpectation {
  const r = inForce(rules.gratuity, src.asOf);
  const end = new Date(Date.parse(`${src.asOf}T00:00:00Z`) + 864e5);
  const [sy, sm, sd] = src.start.split('-').map(Number) as [number, number, number];
  let y = end.getUTCFullYear() - sy;
  let m = end.getUTCMonth() + 1 - sm;
  let d = end.getUTCDate() - sd;
  if (d < 0) {
    m -= 1;
    d += new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 0)).getUTCDate();
  }
  if (m < 0) {
    y -= 1;
    m += 12;
  }
  const anniversary = Date.UTC(sy + y, sm - 1, sd);
  const sinceAnniversary = Math.round((end.getTime() - anniversary) / 864e5);
  const over = Number(r['roundUpPartYearOverMonths']);
  const counted = y + (m > over || (m === over && d > 0) ? 1 : 0);
  const min = Number(r['minServiceYears']);
  const fixed = r['fixedTermMinServiceYears'];
  const eligible =
    y >= min ||
    (y === min - 1 && sinceAnniversary >= Number(r['minServicePartYearDays'])) ||
    (src.contractType === 'fixed_term' && fixed !== null && y >= Number(fixed));
  if (src.wagesCents === null) {
    return {
      years: y,
      months: m,
      days: d,
      yearsCounted: counted,
      eligible,
      accruedCents: null,
      payableCents: null,
    };
  }
  const amount = Math.min(
    Number(r['ceilingCents']),
    Math.round(
      (src.wagesCents * Number(r['daysWagesPerYear']) * counted) /
        Number(r['monthDivisorDays']) /
        100,
    ) * 100,
  );
  return {
    years: y,
    months: m,
    days: d,
    yearsCounted: counted,
    eligible,
    accruedCents: amount,
    payableCents: eligible ? amount : 0,
  };
}

export interface BonusExpectation {
  daysWorked: number;
  monthsCounted: number;
  salaryCents: number;
  bonusCents: number;
  eligible: boolean;
}

/** Bonus for one staff member over the posted months of an accounting year. */
export function expectedBonus(
  rules: StatutoryRuleFiles,
  onDate: string,
  cfg: { ratePercent: number; calculationCeilingCents: number },
  months: ReadonlyArray<{ month: string; payableDays: number; basicDaCents: number | null }>,
): BonusExpectation {
  const r = inForce(rules.bonus, onDate);
  let salary = 0;
  let counted = 0;
  for (const m of months) {
    if (m.basicDaCents === null || m.basicDaCents > Number(r['eligibilityWageCeilingCents']))
      continue;
    salary += Math.min(
      (m.basicDaCents * m.payableDays) / daysInMonth(m.month),
      cfg.calculationCeilingCents,
    );
    counted += 1;
  }
  const days = months.reduce((a, m) => a + m.payableDays, 0);
  const eligible = days >= Number(r['minWorkingDays']) && counted > 0;
  return {
    daysWorked: days,
    monthsCounted: counted,
    salaryCents: Math.round(salary),
    bonusCents: eligible ? Math.round((salary * cfg.ratePercent) / 100 / 100) * 100 : 0,
    eligible,
  };
}

// ─── PR-C8 Group C files, recomputed independently of @proctira/backend-report ──

const dmyOf = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const nameOf = (first: string | null, last: string | null) =>
  [first, last]
    .map((v) => (v ?? '').trim())
    .filter(Boolean)
    .join(' ');
const admissionOf = (admissionNumber: string | null, cd: Record<string, unknown>) =>
  (admissionNumber ?? '').trim() || cbseFirst(cd, ['admissionNo', 'admissionNumber']) || '';

/** Column labels of the APAAR template (APAAR FAQ mandatory details, PR-C8 G1). */
export const APAAR_HEADER = [
  'S.No',
  'Admission no',
  'Class / section',
  'PEN (UDISE+ student id)',
  'Student name (as per school records)',
  'Date of birth (DD/MM/YYYY)',
  'Gender',
  "Mother's name",
  "Father's name",
  'APAAR ID (if already generated)',
  'Parent consent for APAAR',
  'Name as per Aadhaar (enter on portal)',
  'Aadhaar number (enter on portal)',
  'Mobile number (enter on portal)',
];

export interface ApaarStudentSource {
  studentId: string;
  firstName: string | null;
  lastName: string | null;
  dob: string | null;
  gender: string | null;
  admissionNumber: string | null;
  gradeName: string;
  className: string | null;
  customData: Record<string, unknown> | null;
}

/**
 * APAAR consent label from the current versions (valid_to null) of a student's
 * APAAR consents: none → "consent not recorded"; one distinct status → its
 * label; several → "Conflicting: a / b" (labels sorted).
 */
export function apaarConsentLabel(statuses: readonly string[]): string {
  const map: Record<string, string> = {
    approved: 'Given',
    denied: 'Refused',
    revoked: 'Withdrawn',
    pending: 'Pending',
  };
  const labels = [...new Set(statuses.map((s) => map[s] ?? s))].sort();
  if (labels.length === 0) return 'consent not recorded';
  return labels.length === 1 ? labels[0]! : `Conflicting: ${labels.join(' / ')}`;
}

export interface GroupCExpectation {
  /** Rows without S.No, as cell text in header order (from column 2). */
  rows: string[][];
  /** [studentId, field, problem] */
  gaps: Array<[string, string, string]>;
}

export function expectedApaar(
  students: readonly ApaarStudentSource[],
  consents: ReadonlyMap<string, readonly string[]>,
): GroupCExpectation {
  const rows: string[][] = [];
  const gaps: GroupCExpectation['gaps'] = [];
  for (const s of students) {
    const cd = s.customData ?? {};
    const gap = (field: string, problem: string) => gaps.push([s.studentId, field, problem]);
    const name = nameOf(s.firstName, s.lastName);
    const pen = cbseFirst(cd, ['pen']);
    const apaar = cbseFirst(cd, ['apaarId']);
    const mother = cbseFirst(cd, ['motherName']);
    const father = cbseFirst(cd, ['fatherName']);
    const g = (s.gender ?? '').trim();
    const ug = udiseGender(g);
    const gender =
      ug === 'Boys' ? 'Male' : ug === 'Girls' ? 'Female' : ug === 'Transgender' ? ug : g;
    const consent = apaarConsentLabel(consents.get(s.studentId) ?? []);
    const apaarOk = apaar !== null && /^\d{12}$/.test(apaar);
    rows.push([
      admissionOf(s.admissionNumber, cd),
      s.className ? `${s.gradeName} / ${s.className}` : s.gradeName,
      pen ?? '',
      name,
      s.dob ? dmyOf(s.dob) : '',
      gender,
      mother ?? '',
      father ?? '',
      apaar ?? '',
      consent,
      '',
      '',
      '',
    ]);
    if (!pen) gap('PEN', 'Missing');
    if (!name) gap('Student name', 'Missing');
    if (!s.dob) gap('Date of birth', 'Missing');
    if (!g) gap('Gender', 'Missing');
    else if (ug === 'Not recorded') gap('Gender', 'Invalid');
    if (!mother) gap("Mother's name", 'Missing');
    if (!father) gap("Father's name", 'Missing');
    if (apaar !== null && !apaarOk) gap('APAAR ID', 'Invalid');
    if (!apaarOk && consent !== 'Given') {
      gap('Parent consent for APAAR', consent === 'consent not recorded' ? 'Missing' : 'Not given');
    }
  }
  return { rows, gaps };
}

/** Column labels of the RTE claim sheet (PR-C8 G1). */
export const RTE_HEADER = [
  'S.No',
  'Admission no',
  'Student name',
  'Class / section',
  'Admission date (DD/MM/YYYY)',
  'Left on (DD/MM/YYYY)',
  'Enrolment status',
  'Days present',
  'Days marked',
  'Attendance %',
  'Claim amount (Rs)',
];

export interface RteChildSource {
  studentId: string;
  firstName: string | null;
  lastName: string | null;
  admissionNumber: string | null;
  gradeName: string;
  className: string | null;
  status: string;
  enrolledAt: string | null;
  exitedAt: string | null;
  customData: Record<string, unknown> | null;
}

/** `rteQuota` marks an RTE child when it is JSON true or 1, or the text true/yes/y/1. */
export function isRteChild(cd: Record<string, unknown> | null): boolean {
  const v = cd?.['rteQuota'];
  if (v === true || v === 1) return true;
  return typeof v === 'string' && ['true', 'yes', 'y', '1'].includes(v.trim().toLowerCase());
}

/**
 * Expected RTE rows: per child, day-level marks (latest of a day, holidays
 * out) → present = P + L + 0.5 × ED over days marked; claim = the per-child
 * rate in rupees. Gaps: left in the period, no marks, no admission no.
 */
export function expectedRteClaim(
  children: readonly RteChildSource[],
  marks: ReadonlyArray<{ studentId: string; day: string; status: string }>,
  holidays: ReadonlySet<string>,
  rateCents: number,
): GroupCExpectation & { totalRupees: string } {
  const latest = new Map<string, string>();
  for (const m of marks) {
    if (!holidays.has(m.day)) latest.set(`${m.studentId}|${m.day}`, m.status);
  }
  const rows: string[][] = [];
  const gaps: GroupCExpectation['gaps'] = [];
  for (const c of children) {
    let present = 0;
    let marked = 0;
    for (const [key, status] of latest) {
      if (!key.startsWith(`${c.studentId}|`)) continue;
      marked += 1;
      if (status === 'PRESENT' || status === 'LATE') present += 1;
      else if (status === 'EARLY_DEPARTURE') present += 0.5;
    }
    const cd = c.customData ?? {};
    const admission = admissionOf(c.admissionNumber, cd);
    const exited = c.status !== 'ENROLLED' && c.exitedAt ? c.exitedAt.slice(0, 10) : null;
    rows.push([
      admission,
      nameOf(c.firstName, c.lastName),
      c.className ? `${c.gradeName} / ${c.className}` : c.gradeName,
      c.enrolledAt ? dmyOf(c.enrolledAt) : '',
      exited ? dmyOf(exited) : '',
      c.status,
      String(present),
      String(marked),
      marked > 0 ? String(Math.round((present / marked) * 1000) / 10) : '',
      String(rateCents / 100),
    ]);
    if (exited) gaps.push([c.studentId, 'Enrolment', 'Left in the period']);
    if (marked === 0) gaps.push([c.studentId, 'Attendance', 'Missing']);
    if (!admission) gaps.push([c.studentId, 'Admission no', 'Missing']);
  }
  return { rows, gaps, totalRupees: ((rateCents * children.length) / 100).toFixed(2) };
}

/** Column labels of the NSP verification list (PR-C8 G1). */
export const NSP_HEADER = [
  'S.No',
  'NSP application ID',
  'ProctiraERP application ID',
  'Student name',
  'Admission no',
  'Class / section',
  'School',
  'UDISE code',
  'Application status',
  'Submitted on (DD/MM/YYYY)',
  'Verified by institute (Y/N)',
  'Remarks',
];

export interface NspApplicationSource {
  applicationId: string;
  status: string;
  submittedOn: string | null;
  applicationNspId: string | null;
  studentId: string | null;
  firstName: string | null;
  lastName: string | null;
  admissionNumber: string | null;
  customData: Record<string, unknown> | null;
  gradeName: string | null;
  className: string | null;
  schoolName: string;
  udiseCode: string;
}

/** Listed: submitted, under_review, approved. NSP id: application, else student custom field. */
export function expectedNsp(apps: readonly NspApplicationSource[]): GroupCExpectation {
  const label: Record<string, string> = {
    submitted: 'Submitted',
    under_review: 'Under review',
    approved: 'Approved',
  };
  const rows: string[][] = [];
  const gaps: GroupCExpectation['gaps'] = [];
  for (const a of apps) {
    if (!label[a.status]) continue;
    const cd = a.customData ?? {};
    const nsp = (a.applicationNspId ?? '').trim() || cbseFirst(cd, ['nspApplicationId']) || '';
    rows.push([
      nsp,
      a.applicationId,
      nameOf(a.firstName, a.lastName),
      admissionOf(a.admissionNumber, cd),
      a.gradeName ? (a.className ? `${a.gradeName} / ${a.className}` : a.gradeName) : '',
      a.schoolName,
      a.udiseCode,
      label[a.status]!,
      a.submittedOn ? dmyOf(a.submittedOn) : '',
      '',
      '',
    ]);
    if (!nsp) gaps.push([a.studentId ?? '', 'NSP application ID', 'Missing']);
    if (!a.studentId) gaps.push(['', 'Student', 'Missing']);
    else if (!a.gradeName) gaps.push([a.studentId, 'Class / section', 'Missing']);
  }
  return { rows, gaps };
}
