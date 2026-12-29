/**
 * PM POSHAN daily and monthly counts, program decision i:
 * - Eligible classes come from institution custom_data `pmPoshanEligibleGradeCodes`
 *   (grade codes). Unset or empty refuses the report (400) before a run is written.
 * - School day = a date in the month, not a holiday/break of the academic
 *   calendar, with at least one day-level mark in an eligible class.
 * - Present = PRESENT + LATE + EARLY_DEPARTURE (a child who came eats; whole
 *   child, unlike the register's 0.5 rule). EXCUSED and ABSENT are not present.
 * - Students present are not meals served; meal rows are left for the school.
 * Students appear only as counts.
 */
import { ValidationError } from '@proctira/common';
import type { PgQueryable } from '@proctira/database';

import type { ReportTable } from '../../generators.js';
import { INSTITUTION_FIELD_KEYS, readCustomList } from '../field-keys.js';
import { requireMonth, requireUuid, type MonthWindow } from '../filters.js';
import type { StatutoryOutput, StatutorySchoolScope } from '../types.js';

import {
  loadHolidayDates,
  loadInstitutionInScope,
  udiseCodeOf,
  type InstitutionRow,
} from './common.js';

export const PM_POSHAN_NOT_CONFIGURED =
  'PM POSHAN eligible classes not configured for this institution';

export type PoshanStage = 'Bal Vatika' | 'Primary' | 'Upper Primary' | 'Outside scheme coverage';

const ROMAN: Record<string, number> = { I: 1, II: 2, III: 3, IV: 4, V: 5, VI: 6, VII: 7, VIII: 8 };

/**
 * Pre-primary names (Balvatika 1-3 under NEP, KG, LKG/UKG, nursery, pre-primary,
 * BV codes). Matched as whole words before any number, so "Balvatika 1" or
 * "KG1" is never read as Class 1.
 */
const PRE_PRIMARY =
  /(?<![a-z])(bal[\s-]*vatika|nursery|pre[\s-]*(?:primary|nursery|school|kg)|play[\s-]*(?:group|school)|[lu]kg|kg|bv)(?![a-z])/i;

/**
 * MDCF stage from the grade code or name: pre-primary words first (Bal Vatika),
 * then the first number or roman numeral: 1-5 Primary, 6-8 Upper Primary, any
 * other number outside scheme coverage. A grade with neither is Bal Vatika.
 */
export function poshanStage(gradeCode: string, gradeName: string): PoshanStage {
  if (PRE_PRIMARY.test(gradeCode) || PRE_PRIMARY.test(gradeName)) return 'Bal Vatika';
  for (const text of [gradeCode, gradeName]) {
    const digits = /(\d+)/.exec(text);
    const roman = /\b(VIII|VII|VI|IV|V|III|II|I)\b/.exec(text.toUpperCase());
    const n = digits ? Number(digits[1]) : roman ? ROMAN[roman[1]!]! : null;
    if (n === null) continue;
    if (n >= 1 && n <= 5) return 'Primary';
    if (n >= 6 && n <= 8) return 'Upper Primary';
    return 'Outside scheme coverage';
  }
  return 'Bal Vatika';
}

export function validatePoshanFilters(filters: Record<string, unknown>): void {
  requireUuid(filters, 'institutionId');
  requireMonth(filters);
}

function eligibleCodes(inst: InstitutionRow): string[] {
  return readCustomList(inst.customData, INSTITUTION_FIELD_KEYS.pmPoshanEligibleGradeCodes);
}

export async function precheckPoshan(
  client: PgQueryable,
  tenantId: string,
  filters: Record<string, unknown>,
  schools: StatutorySchoolScope,
): Promise<void> {
  const inst = await loadInstitutionInScope(
    client,
    tenantId,
    requireUuid(filters, 'institutionId'),
    schools,
  );
  if (eligibleCodes(inst).length === 0) {
    throw new ValidationError(PM_POSHAN_NOT_CONFIGURED, [
      {
        field: 'institution.custom_data.pmPoshanEligibleGradeCodes',
        rule: 'required',
        message:
          'Set the eligible grade codes on the institution before generating PM POSHAN counts',
      },
    ]);
  }
}

interface EligibleClass {
  id: string;
  name: string;
  gradeCode: string;
  gradeName: string;
  gradeOrder: number;
  stage: PoshanStage;
}

function onRollOn(
  e: { enrolled_at: string; exited_at: string | null; status: string },
  day: string,
): boolean {
  return (
    e.enrolled_at <= day &&
    (e.exited_at === null || e.exited_at >= day) &&
    (e.status === 'ENROLLED' || e.exited_at !== null)
  );
}

function onRollInMonth(
  e: { enrolled_at: string; exited_at: string | null; status: string },
  month: MonthWindow,
): boolean {
  return (
    e.enrolled_at <= month.end &&
    (e.exited_at === null || e.exited_at >= month.start) &&
    (e.status === 'ENROLLED' || e.exited_at !== null)
  );
}

export async function loadPoshanCounts(
  client: PgQueryable,
  tenantId: string,
  filters: Record<string, unknown>,
  schools: StatutorySchoolScope,
): Promise<StatutoryOutput> {
  const institutionId = requireUuid(filters, 'institutionId');
  const month = requireMonth(filters);
  const inst = await loadInstitutionInScope(client, tenantId, institutionId, schools);
  const codes = eligibleCodes(inst);
  if (codes.length === 0) throw new ValidationError(PM_POSHAN_NOT_CONFIGURED, []);

  const { rows: classRows } = (await client.query(
    `SELECT c.id::text AS id, c.name, g.code AS grade_code, g.name AS grade_name, g."order" AS grade_order
       FROM classes c
       JOIN grades g ON g.id = c.grade_id AND g.tenant_id = c.tenant_id
       JOIN academic_periods ap ON ap.id = c.academic_period_id AND ap.tenant_id = c.tenant_id
      WHERE c.tenant_id = $1 AND c.institution_id = $2::uuid AND c.deleted_at IS NULL
        AND g.code = ANY($3::text[])
        AND ap.start_date <= $5::date AND ap.end_date >= $4::date`,
    [tenantId, institutionId, codes, month.start, month.end],
  )) as {
    rows: Array<{
      id: string;
      name: string;
      grade_code: string;
      grade_name: string;
      grade_order: number;
    }>;
  };
  const classes: EligibleClass[] = classRows
    .map((c) => ({
      id: c.id,
      name: c.name,
      gradeCode: c.grade_code,
      gradeName: c.grade_name,
      gradeOrder: Number(c.grade_order),
      stage: poshanStage(c.grade_code, c.grade_name),
    }))
    .sort(
      (a, b) =>
        a.gradeOrder - b.gradeOrder || a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
    );
  const classIds = classes.map((c) => c.id);

  const holidays = await loadHolidayDates(client, tenantId, institutionId, month.start, month.end);
  const { rows: marks } = (
    classIds.length
      ? await client.query(
          `SELECT a.class_id::text AS class_id, a.date::text AS day,
                count(*) FILTER (WHERE a.status IN ('PRESENT', 'LATE', 'EARLY_DEPARTURE'))::int AS present,
                count(*)::int AS marked
           FROM student_attendance a
          WHERE a.tenant_id = $1 AND a.class_id = ANY($2::uuid[])
            AND a.date BETWEEN $3::date AND $4::date
            AND a.period_id IS NULL AND a.subject_id IS NULL
          GROUP BY 1, 2`,
          [tenantId, classIds, month.start, month.end],
        )
      : { rows: [] }
  ) as { rows: Array<{ class_id: string; day: string; present: number; marked: number }> };
  const { rows: enrolments } = (
    classIds.length
      ? await client.query(
          `SELECT e.class_id::text AS class_id, e.student_id::text AS student_id,
                e.enrolled_at::text AS enrolled_at, e.exited_at::text AS exited_at, e.status::text AS status
           FROM enrollments e
           JOIN students s ON s.id = e.student_id AND s.tenant_id = e.tenant_id
          WHERE e.tenant_id = $1 AND e.class_id = ANY($2::uuid[]) AND s.deleted_at IS NULL`,
          [tenantId, classIds],
        )
      : { rows: [] }
  ) as {
    rows: Array<{
      class_id: string;
      student_id: string;
      enrolled_at: string;
      exited_at: string | null;
      status: string;
    }>;
  };

  const markBy = new Map<string, { present: number; marked: number }>();
  const schoolDays = new Set<string>();
  for (const m of marks) {
    if (holidays.has(m.day)) continue;
    markBy.set(`${m.class_id}|${m.day}`, { present: m.present, marked: m.marked });
    schoolDays.add(m.day);
  }
  const days = month.days.filter((d) => schoolDays.has(d));
  const rollBy = new Map<string, typeof enrolments>();
  for (const e of enrolments) {
    const list = rollBy.get(e.class_id) ?? [];
    list.push(e);
    rollBy.set(e.class_id, list);
  }
  const rollOn = (classId: string, day: string) =>
    new Set((rollBy.get(classId) ?? []).filter((e) => onRollOn(e, day)).map((e) => e.student_id))
      .size;
  const rollInMonth = (classId: string) =>
    new Set(
      (rollBy.get(classId) ?? []).filter((e) => onRollInMonth(e, month)).map((e) => e.student_id),
    ).size;

  const daily: ReportTable = {
    columns: [
      { name: 'date', label: 'Date' },
      { name: 'class', label: 'Class' },
      { name: 'stage', label: 'Stage (MDCF)' },
      { name: 'enrolled', label: 'Enrolled', numeric: true },
      { name: 'present', label: 'Present', numeric: true },
      { name: 'marked', label: 'Marked', numeric: true },
    ],
    rows: days.flatMap((day) =>
      classes.map((c) => {
        const m = markBy.get(`${c.id}|${day}`);
        return {
          date: day,
          class: `${c.gradeName} / ${c.name}`,
          stage: c.stage,
          enrolled: rollOn(c.id, day),
          present: m?.present ?? 0,
          marked: m?.marked ?? 0,
        };
      }),
    ),
  };

  const monthly: ReportTable = {
    columns: [
      { name: 'class', label: 'Class' },
      { name: 'stage', label: 'Stage (MDCF)' },
      { name: 'enrolled', label: 'Enrolment during the month', numeric: true },
      { name: 'schoolDays', label: 'School days', numeric: true },
      { name: 'daysMarked', label: 'Days marked', numeric: true },
      { name: 'presentDays', label: 'Student-days present', numeric: true },
      { name: 'averagePresent', label: 'Average present per school day', numeric: true },
    ],
    rows: classes.map((c) => {
      const presentDays = days.reduce((n, d) => n + (markBy.get(`${c.id}|${d}`)?.present ?? 0), 0);
      const daysMarked = days.filter((d) => markBy.has(`${c.id}|${d}`)).length;
      return {
        class: `${c.gradeName} / ${c.name}`,
        stage: c.stage,
        enrolled: rollInMonth(c.id),
        schoolDays: days.length,
        daysMarked,
        presentDays,
        averagePresent: days.length ? Math.round((presentDays / days.length) * 10) / 10 : 0,
      };
    }),
  };

  const stages: PoshanStage[] = ['Bal Vatika', 'Primary', 'Upper Primary'];
  const stageCol = (s: PoshanStage) =>
    s === 'Bal Vatika' ? 'balVatika' : s === 'Primary' ? 'primary' : 'upperPrimary';
  const mdcfRow = (item: string, value: (s: PoshanStage) => number | string) => {
    const row: Record<string, unknown> = { item };
    for (const s of stages) row[stageCol(s)] = value(s);
    return row;
  };
  const classesOf = (s: PoshanStage) => classes.filter((c) => c.stage === s);
  const mdcf: ReportTable = {
    columns: [
      { name: 'item', label: 'MDCF 2. Meals availed status' },
      { name: 'balVatika', label: 'Bal Vatika', numeric: true },
      { name: 'primary', label: 'Primary', numeric: true },
      { name: 'upperPrimary', label: 'Upper Primary', numeric: true },
    ],
    rows: [
      mdcfRow('Enrolment during the month', (s) =>
        classesOf(s).reduce((n, c) => n + rollInMonth(c.id), 0),
      ),
      mdcfRow(
        'Number of school days during month',
        (s) => days.filter((d) => classesOf(s).some((c) => markBy.has(`${c.id}|${d}`))).length,
      ),
      mdcfRow('Student-days present (not meals served)', (s) =>
        classesOf(s).reduce(
          (n, c) => n + days.reduce((m, d) => m + (markBy.get(`${c.id}|${d}`)?.present ?? 0), 0),
          0,
        ),
      ),
      mdcfRow('Actual number of days Mid Day Meal served', () => 'not held'),
      mdcfRow('Total meals served during the month', () => 'not held'),
    ],
  };

  const outside = classes.filter((c) => c.stage === 'Outside scheme coverage');
  return {
    sheets: [
      { name: 'Daily', table: daily },
      { name: 'Monthly', table: monthly },
      { name: 'MDCF section 2', table: mdcf },
    ],
    preamble: [
      `School: ${inst.name} (UDISE code ${udiseCodeOf(inst)})`,
      `Month: ${month.month}`,
      `Eligible grade codes (institution setting): ${codes.join(', ')}`,
      `School days (day-level marks in an eligible class, holidays excluded): ${days.length}`,
    ],
    footnotes: [
      'These are students present, not meals served. Days and meals served are entered by the school on the PM POSHAN MIS.',
      'Present = PRESENT + LATE + EARLY_DEPARTURE (whole child). EXCUSED and ABSENT are not present.',
      'Scheme coverage: Balvatika and Classes I-VIII in Government and Government-Aided schools.',
      ...(outside.length
        ? [
            `Classes outside scheme coverage but marked eligible: ${outside.map((c) => c.gradeName).join(', ')}.`,
          ]
        : []),
    ],
    gaps: null,
  };
}
