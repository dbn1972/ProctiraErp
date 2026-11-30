/**
 * t06 simulated academic year as data (pure, no I/O).
 *
 * CBSE pattern: the year runs 1 April .. 31 March, term 1 April-September,
 * term 2 October-March. AITEST_YEAR=2027-28 crosses 29 February 2028, so the
 * default year contains the leap day. Fixed-date national holidays and
 * school breaks are `holiday` / `break` calendar events (non-school days,
 * the rule PRC-M173 applies to leave approval); exam and grading windows are
 * school days. School days are Monday-Friday outside holidays and breaks.
 *
 * Times: India has one zone, IST = UTC+05:30 without daylight saving, so
 * IST conversions here are plain offset arithmetic.
 */

export const IST_OFFSET_MIN = 330;
const DAY_MS = 86_400_000;

export type EventKind = 'holiday' | 'break' | 'grading_window' | 'exam_window' | 'event';

export interface CalendarEvent {
  kind: EventKind;
  name: string;
  startDate: string;
  endDate: string;
}

export interface Term {
  code: string;
  name: string;
  startDate: string;
  endDate: string;
}

export interface Month {
  /** YYYY-MM */
  ym: string;
  first: string;
  last: string;
}

export interface Instalment {
  sequence: number;
  label: string;
  dueDate: string;
  /** Days from the structure's validFrom (the year start). */
  dueOffsetDays: number;
}

export interface ExamPlan {
  key: 'half-yearly' | 'annual';
  name: string;
  /** Simulated day the exam is created and scheduled (more than 7 days ahead). */
  createOn: string;
  startDate: string;
  endDate: string;
  /** Session dates (school days inside the window). */
  sessionDates: string[];
  /** Day the marks are entered and the results published. */
  publishOn: string;
}

export interface YearPlan {
  label: string;
  code: string;
  startYear: number;
  startDate: string;
  endDate: string;
  /** The following year (target of the year-end rollover). */
  next: { label: string; code: string; startDate: string; endDate: string };
  /** The year before (the seeded source of the opening rollover). */
  previousEndDate: string;
  leapDay: string | null;
  terms: Term[];
  events: CalendarEvent[];
  months: Month[];
  schoolDays: string[];
  /** Weekday dates inside a holiday or break (attendance must not be taken). */
  weekdayNonSchoolDays: string[];
  instalments: Instalment[];
  exams: ExamPlan[];
}

// ─── Date helpers (UTC calendar dates as YYYY-MM-DD) ───────────────────────

export function parseDay(day: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`not a YYYY-MM-DD date: ${day}`);
  const ms = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(ms) || formatDay(ms) !== day) throw new Error(`not a calendar date: ${day}`);
  return ms;
}

export function formatDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function addDays(day: string, n: number): string {
  return formatDay(parseDay(day) + n * DAY_MS);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((parseDay(to) - parseDay(from)) / DAY_MS);
}

/** Inclusive list of dates from..to. */
export function dateRange(from: string, to: string): string[] {
  const out: string[] = [];
  for (let ms = parseDay(from); ms <= parseDay(to); ms += DAY_MS) out.push(formatDay(ms));
  return out;
}

/** 0 = Sunday .. 6 = Saturday. */
export function weekday(day: string): number {
  return new Date(parseDay(day)).getUTCDay();
}

export function isLeapYear(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

export function isValidCalendarDate(day: string): boolean {
  try {
    parseDay(day);
    return true;
  } catch {
    return false;
  }
}

export function lastDayOfMonth(y: number, m: number): string {
  return formatDay(Date.UTC(y, m, 0));
}

// ─── IST helpers ───────────────────────────────────────────────────────────

/** IST calendar date of an instant. */
export function istDate(instant: Date | number): string {
  const ms = typeof instant === 'number' ? instant : instant.getTime();
  return formatDay(ms + IST_OFFSET_MIN * 60_000);
}

/** UTC instant of `hh:mm` IST on an IST calendar date. */
export function istInstant(day: string, hh: number, mm = 0): Date {
  return new Date(parseDay(day) + (hh * 60 + mm - IST_OFFSET_MIN) * 60_000);
}

// ─── The year ──────────────────────────────────────────────────────────────

export function parseYearLabel(label: string): number {
  const m = /^(\d{4})-(\d{2})$/.exec(label);
  if (!m) throw new Error(`AITEST_YEAR must look like 2027-28, got ${label}`);
  const y = Number(m[1]);
  if ((y + 1) % 100 !== Number(m[2])) throw new Error(`AITEST_YEAR ${label}: years do not follow`);
  return y;
}

function yearLabel(y: number): string {
  return `${y}-${String((y + 1) % 100).padStart(2, '0')}`;
}

function yearCode(y: number): string {
  return `AIT-AY${String(y % 100).padStart(2, '0')}-${String((y + 1) % 100).padStart(2, '0')}`;
}

function eventsFor(y: number): CalendarEvent[] {
  const n = y + 1;
  const feb = lastDayOfMonth(n, 2);
  return [
    { kind: 'holiday', name: 'Independence Day', startDate: `${y}-08-15`, endDate: `${y}-08-15` },
    { kind: 'holiday', name: 'Gandhi Jayanti', startDate: `${y}-10-02`, endDate: `${y}-10-02` },
    { kind: 'holiday', name: 'Christmas', startDate: `${y}-12-25`, endDate: `${y}-12-25` },
    { kind: 'holiday', name: 'Republic Day', startDate: `${n}-01-26`, endDate: `${n}-01-26` },
    { kind: 'break', name: 'Summer break', startDate: `${y}-05-17`, endDate: `${y}-06-30` },
    { kind: 'break', name: 'Diwali break', startDate: `${y}-10-25`, endDate: `${y}-10-29` },
    { kind: 'break', name: 'Winter break', startDate: `${y}-12-27`, endDate: `${y}-12-31` },
    {
      kind: 'exam_window',
      name: 'Half-yearly examinations',
      startDate: `${y}-09-13`,
      endDate: `${y}-09-24`,
    },
    {
      kind: 'exam_window',
      name: 'Annual examinations',
      startDate: `${n}-02-21`,
      endDate: `${n}-03-03`,
    },
    {
      kind: 'grading_window',
      name: 'Annual grading',
      startDate: `${n}-03-06`,
      endDate: `${n}-03-15`,
    },
    // Sports day on the last day of February: 29 February in a leap year, a school day.
    { kind: 'event', name: 'Sports day', startDate: feb, endDate: feb },
  ];
}

const NON_SCHOOL: ReadonlySet<EventKind> = new Set(['holiday', 'break']);

export function nonSchoolDates(events: readonly CalendarEvent[]): Set<string> {
  const out = new Set<string>();
  for (const e of events) {
    if (!NON_SCHOOL.has(e.kind)) continue;
    for (const d of dateRange(e.startDate, e.endDate)) out.add(d);
  }
  return out;
}

export function buildYear(label: string): YearPlan {
  const y = parseYearLabel(label);
  const startDate = `${y}-04-01`;
  const endDate = `${y + 1}-03-31`;
  const events = eventsFor(y);
  const closed = nonSchoolDates(events);
  const all = dateRange(startDate, endDate);
  const isWeekday = (d: string) => weekday(d) >= 1 && weekday(d) <= 5;
  const schoolDays = all.filter((d) => isWeekday(d) && !closed.has(d));
  const weekdayNonSchoolDays = all.filter((d) => isWeekday(d) && closed.has(d));
  const months: Month[] = [];
  for (let i = 0; i < 12; i++) {
    const yy = y + Math.floor((3 + i) / 12);
    const mm = ((3 + i) % 12) + 1;
    const ym = `${yy}-${String(mm).padStart(2, '0')}`;
    months.push({ ym, first: `${ym}-01`, last: lastDayOfMonth(yy, mm) });
  }
  const dues = [`${y}-04-10`, `${y}-07-10`, `${y}-10-10`, lastDayOfMonth(y + 1, 2)];
  const instalments = dues.map((dueDate, i) => ({
    sequence: i + 1,
    label: `Instalment ${i + 1}`,
    dueDate,
    dueOffsetDays: daysBetween(startDate, dueDate),
  }));
  const window = (name: string) => events.find((e) => e.name === name)!;
  const examDays = (e: CalendarEvent) =>
    dateRange(e.startDate, e.endDate).filter((d) => isWeekday(d) && !closed.has(d));
  const half = window('Half-yearly examinations');
  const annual = window('Annual examinations');
  const leap = isLeapYear(y + 1) ? `${y + 1}-02-29` : null;
  const annualDays = examDays(annual);
  // The annual exam's sessions: the first day, the leap day when it is a school
  // day, and the last day.
  const annualSessions = [
    ...new Set([
      annualDays[0]!,
      ...(leap && annualDays.includes(leap) ? [leap] : []),
      annualDays.at(-1)!,
    ]),
  ].sort();
  const exams: ExamPlan[] = [
    {
      key: 'half-yearly',
      name: `Half-yearly ${label}`,
      createOn: `${y}-09-01`,
      startDate: half.startDate,
      endDate: half.endDate,
      sessionDates: examDays(half).slice(0, 2),
      publishOn: `${y}-09-29`,
    },
    {
      key: 'annual',
      name: `Annual ${label}`,
      createOn: `${y + 1}-02-01`,
      startDate: annual.startDate,
      endDate: annual.endDate,
      sessionDates: annualSessions,
      publishOn: `${y + 1}-03-10`,
    },
  ];
  return {
    label,
    code: yearCode(y),
    startYear: y,
    startDate,
    endDate,
    next: {
      label: yearLabel(y + 1),
      code: yearCode(y + 1),
      startDate: `${y + 1}-04-01`,
      endDate: `${y + 2}-03-31`,
    },
    previousEndDate: `${y}-03-31`,
    leapDay: leap,
    terms: [
      { code: `${yearCode(y)}-T1`, name: `Term 1 ${label}`, startDate, endDate: `${y}-09-30` },
      { code: `${yearCode(y)}-T2`, name: `Term 2 ${label}`, startDate: `${y}-10-01`, endDate },
    ],
    events,
    months,
    schoolDays,
    weekdayNonSchoolDays,
    instalments,
    exams,
  };
}

/** School days of a month or any range (inclusive). */
export function schoolDaysIn(plan: YearPlan, from: string, to: string): string[] {
  return plan.schoolDays.filter((d) => d >= from && d <= to);
}

/** Small deterministic PRNG (mulberry32) so a rerun marks the same statuses. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export function hashSeed(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

export type AttendanceMark = 'PRESENT' | 'ABSENT' | 'LATE' | 'EXCUSED' | 'EARLY_DEPARTURE';

/** Deterministic status for (student, date): ~85% present, the rest spread over the others. */
export function markFor(studentId: string, date: string): AttendanceMark {
  const r = prng(hashSeed(`${studentId}|${date}`))();
  if (r < 0.85) return 'PRESENT';
  if (r < 0.92) return 'ABSENT';
  if (r < 0.96) return 'LATE';
  if (r < 0.98) return 'EXCUSED';
  return 'EARLY_DEPARTURE';
}
