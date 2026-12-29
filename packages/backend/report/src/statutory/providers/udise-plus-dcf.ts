/**
 * UDISE+ DCF preparation workbook (XLSX only) for one institution and academic
 * period. Fills only the DCF 2025-26 fields the system holds and lists every
 * other field on the "Export gaps" sheet (brief item 3, decision g). Question
 * numbers follow the DCF 2025-26 PDF cited in formats/udise-plus-dcf.ts.
 *
 * PII: the teacher list carries what DCF 3.3.1-3.3.3 ask (name, gender, date of
 * birth) plus position and highest qualification. Identity numbers, Aadhaar,
 * phone and email are never exported (decision t). Students appear only as
 * counts (the student-wise Section 4 is entered in the UDISE+ Student Module).
 */
import { NotFoundError } from '@proctira/common';
import type { PgQueryable } from '@proctira/database';

import type { ReportColumn, ReportTable } from '../../generators.js';
import { CATALOGUE_FETCH_LIMIT } from '../../providers.js';
import {
  asRecord,
  dcfGender,
  dcfSocialCategory,
  INSTITUTION_FIELD_KEYS,
  isCwsn,
  readCustomText,
  readProfileText,
  STAFF_FIELD_KEYS,
  STUDENT_FIELD_KEYS,
  UDISE_FACILITY_KEYS,
  type DcfGender,
  type DcfSocialCategory,
} from '../field-keys.js';
import { requireUuid } from '../filters.js';
import type { StatutoryOutput, StatutorySchoolScope } from '../types.js';

import { fullName, loadInstitutionInScope, udiseCodeOf, type InstitutionRow } from './common.js';

/** Same rule as packages/backend/staff/src/staff-type.ts isTeachingPosition (no cross-package import). */
const TEACHING_CADRES = new Set(['PGT', 'TGT', 'PRT', 'NTT']);
const TEACHING_WORDS = /\b(teacher|teaching|faculty|lecturer|professor|tutor|instructor)\b/i;
export function isTeachingPositionText(position: string | null | undefined): boolean {
  const p = (position ?? '').trim();
  if (!p) return false;
  if (TEACHING_CADRES.has(p.toUpperCase())) return true;
  return TEACHING_WORDS.test(p);
}

export const DCF_GENDERS: readonly DcfGender[] = ['Boys', 'Girls', 'Transgender', 'Not recorded'];
export const DCF_CATEGORIES: readonly DcfSocialCategory[] = [
  'General',
  'SC',
  'ST',
  'OBC',
  'Not recorded',
];

const REF_COLUMNS: ReportColumn[] = [
  { name: 'ref', label: 'DCF ref' },
  { name: 'field', label: 'Field' },
  { name: 'value', label: 'Value' },
  { name: 'source', label: 'Source in ProctiraERP' },
];

const GAP_COLUMNS: ReportColumn[] = [
  { name: 'section', label: 'Section' },
  { name: 'ref', label: 'DCF ref' },
  { name: 'field', label: 'Field' },
  { name: 'reason', label: 'Reason' },
  { name: 'capture', label: 'Where to capture it' },
];

type Row = Record<string, unknown>;

export function validateUdiseFilters(filters: Record<string, unknown>): void {
  requireUuid(filters, 'institutionId');
  requireUuid(filters, 'academicPeriodId');
}

export async function loadPeriod(
  client: PgQueryable,
  tenantId: string,
  periodId: string,
): Promise<{ name: string; start: string; end: string }> {
  const { rows } = await client.query(
    `SELECT name, start_date::text AS start, end_date::text AS "end"
       FROM academic_periods WHERE tenant_id = $1 AND id = $2::uuid AND deleted_at IS NULL`,
    [tenantId, periodId],
  );
  const row = rows[0] as { name: string; start: string; end: string } | undefined;
  if (!row) throw new NotFoundError(`Academic period '${periodId}' not found`);
  return row;
}

export async function precheckUdise(
  client: PgQueryable,
  tenantId: string,
  filters: Record<string, unknown>,
  schools: StatutorySchoolScope,
): Promise<void> {
  await loadInstitutionInScope(client, tenantId, requireUuid(filters, 'institutionId'), schools);
  await loadPeriod(client, tenantId, requireUuid(filters, 'academicPeriodId'));
}

function dmy(iso: string): string {
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
}

/** 1A profile rows the system can hold; a missing value becomes a gap row. */
function profileRows(
  inst: InstitutionRow,
  period: { name: string; start: string; end: string },
  grades: { lowest: string | null; highest: string | null },
): { rows: Row[]; gaps: Row[] } {
  const cd = inst.customData;
  const custom = (label: keyof typeof INSTITUTION_FIELD_KEYS) =>
    readCustomText(cd, INSTITUTION_FIELD_KEYS[label]);
  const spec: Array<{ ref: string; field: string; value: string | null; source: string }> = [
    {
      ref: 'UDISE Code',
      field: 'UDISE code',
      value: udiseCodeOf(inst),
      source: 'institutions.code (or custom_data.udise)',
    },
    {
      ref: '1.1',
      field: 'School name',
      value: inst.name.toUpperCase(),
      source: 'institutions.name',
    },
    { ref: '1.2', field: 'District', value: custom('district'), source: 'custom_data.district' },
    { ref: '1.3', field: 'UDISE+ block', value: custom('block'), source: 'custom_data.block' },
    {
      ref: '1.4',
      field: 'School location type (rural/urban)',
      value: custom('locationType'),
      source: 'custom_data.locationType',
    },
    {
      ref: '1.5',
      field: 'School address',
      value: readProfileText(cd, 'address'),
      source: 'institution profile address',
    },
    { ref: '1.6', field: 'Pin code', value: custom('pinCode'), source: 'custom_data.pinCode' },
    {
      ref: '1.9(a)',
      field: 'Latitude',
      value: readProfileText(cd, 'latitude'),
      source: 'institution profile latitude',
    },
    {
      ref: '1.9(b)',
      field: 'Longitude',
      value: readProfileText(cd, 'longitude'),
      source: 'institution profile longitude',
    },
    {
      ref: '1.10',
      field: 'School contact number',
      value: readProfileText(cd, 'contactPhone'),
      source: 'institution profile contact phone',
    },
    {
      ref: '1.10(d)',
      field: 'School email',
      value: readProfileText(cd, 'contactEmail'),
      source: 'institution profile contact email',
    },
    {
      ref: '1.11(b)',
      field: 'Head of school name',
      value: custom('headmaster'),
      source: 'custom_data.headmaster',
    },
    {
      ref: '1.12',
      field: 'Management (system values; map to the DCF management code)',
      value: `ownership ${inst.ownership}; sector ${inst.sector}`,
      source: 'institutions.ownership, institutions.sector',
    },
    {
      ref: '1.17(a)',
      field: 'Lowest and highest class',
      value: grades.lowest && grades.highest ? `${grades.lowest} to ${grades.highest}` : null,
      source: 'grades of students enrolled in the period',
    },
    {
      ref: '1.18',
      field: 'Type of school (boys/girls/co-educational)',
      value: custom('schoolType'),
      source: 'custom_data.schoolType',
    },
    {
      ref: '1.19(a)',
      field: 'Affiliation board (secondary)',
      value: inst.boardCode
        ? `${inst.boardCode}${inst.boardName ? ` (${inst.boardName})` : ''}`
        : null,
      source: 'institution board',
    },
    {
      ref: '1.19(c)',
      field: 'Affiliation number',
      value: custom('cbseAffiliationNo'),
      source: 'custom_data.cbseAffiliationNo',
    },
    {
      ref: '1.22',
      field: 'Academic session start and end',
      value: `${dmy(period.start)} to ${dmy(period.end)} (${period.name})`,
      source: 'academic period',
    },
    {
      ref: '1.23',
      field: 'Year of establishment',
      value: custom('established'),
      source: 'custom_data.established',
    },
    {
      ref: '1.25',
      field: 'Medium of instruction',
      value: custom('medium'),
      source: 'custom_data.medium',
    },
    { ref: '1.34', field: 'Shift school', value: custom('shift'), source: 'custom_data.shift' },
  ];
  const rows: Row[] = [];
  const gaps: Row[] = [];
  for (const s of spec) {
    if (s.value === null) {
      gaps.push({
        section: '1A',
        ref: s.ref,
        field: s.field,
        reason: 'Not recorded for this institution',
        capture: s.source.startsWith('custom_data.')
          ? `Institution custom field '${s.source.slice('custom_data.'.length)}'`
          : `Institution form: ${s.source}`,
      });
    } else {
      rows.push({ ref: s.ref, field: s.field, value: s.value, source: s.source });
    }
  }
  return { rows, gaps };
}

function facilityRows(inst: InstitutionRow): { rows: Row[]; gaps: Row[] } {
  const facilities = asRecord(asRecord(inst.customData)['udiseFacilities']);
  const rows: Row[] = [];
  const gaps: Row[] = [];
  const known = new Set<string>();
  for (const f of UDISE_FACILITY_KEYS) {
    known.add(f.key);
    const value = readCustomText(facilities, [f.key]);
    if (value === null) {
      gaps.push({
        section: '2',
        ref: f.ref,
        field: f.field,
        reason: 'Not recorded for this institution',
        capture: `Institution custom field 'udiseFacilities.${f.key}'`,
      });
    } else {
      rows.push({
        ref: f.ref,
        field: f.field,
        value,
        source: `custom_data.udiseFacilities.${f.key}`,
      });
    }
  }
  for (const key of Object.keys(facilities).sort()) {
    if (known.has(key)) continue;
    const value = readCustomText(facilities, [key]);
    if (value !== null) {
      rows.push({
        ref: '2 (other)',
        field: key,
        value,
        source: `custom_data.udiseFacilities.${key}`,
      });
    }
  }
  return { rows, gaps };
}

const STATIC_GAPS: Row[] = [
  {
    section: '1A',
    ref: '1.7, 1.8, 1.10(a)(b)(e), 1.11(a)(c)(d), 1.13-1.16, 1.17(b), 1.20, 1.21, 1.24, 1.26-1.33, 1.35-1.57',
    field: 'Other school profile items',
    reason: 'Not held by ProctiraERP',
    capture: 'UDISE+ portal',
  },
  {
    section: '1B',
    ref: '1.58.1-1.58.20',
    field: 'School safety and other indicators',
    reason: 'Not held by ProctiraERP',
    capture: 'UDISE+ portal',
  },
  {
    section: '1C',
    ref: '1.59-1.62',
    field: 'Receipts and expenditure (school grants)',
    reason: 'Not held (the fees ledger records fee receipts, not school grants)',
    capture: 'UDISE+ portal',
  },
  {
    section: '1D',
    ref: '1.63',
    field: 'Vocational education under NSQF',
    reason: 'Not held by ProctiraERP',
    capture: 'UDISE+ portal',
  },
  {
    section: '2',
    ref: '2.6, 2.14, 2.18-2.23, 2.25 onward',
    field: 'Other physical facilities, equipment and digital initiatives',
    reason: 'No documented custom field',
    capture: 'UDISE+ portal',
  },
  {
    section: '3',
    ref: '3.1(a)(b)',
    field: 'Regular vs non-regular teaching staff split',
    reason: 'Nature of appointment is not held; sheet 3.1 gives teaching vs non-teaching only',
    capture: 'UDISE+ portal',
  },
  {
    section: '3',
    ref: '3.1(d), 3.2, 3.5',
    field: 'Vocational resource persons; teaching staff required',
    reason: 'Not held by ProctiraERP',
    capture: 'UDISE+ portal',
  },
  {
    section: '3',
    ref: '3.3.4, 3.3.5, 3.3.7-3.3.8, 3.3.10-3.3.31',
    field:
      'Other teacher details (state teacher code, social category, appointment, training, subjects)',
    reason: 'Not held by ProctiraERP',
    capture: 'UDISE+ portal',
  },
  {
    section: '3',
    ref: '3.3.9, 3.4.8',
    field: 'Aadhaar number and name as per Aadhaar',
    reason: 'Never stored or exported (decision t)',
    capture: 'UDISE+ portal',
  },
  {
    section: '3',
    ref: '3.4',
    field: 'Non-teaching staff details (per-person list)',
    reason: 'Counted on sheet 3.1; the per-person list is not exported',
    capture: 'UDISE+ portal',
  },
  {
    section: '4',
    ref: '4.1-4.5',
    field: 'Student-wise details',
    reason: 'Captured in the UDISE+ Student Module; this workbook gives counts only',
    capture: 'UDISE+ Student Module',
  },
  {
    section: '4',
    ref: '4.2.5(a)',
    field: 'Repeaters / status in previous academic year',
    reason: 'Not held by ProctiraERP',
    capture: 'UDISE+ Student Module',
  },
  {
    section: '5',
    ref: '5.1 onward',
    field: 'Enrolment in other types of schools',
    reason: 'Not held by ProctiraERP',
    capture: 'UDISE+ portal',
  },
];

export async function loadUdiseDcf(
  client: PgQueryable,
  tenantId: string,
  filters: Record<string, unknown>,
  schools: StatutorySchoolScope,
): Promise<StatutoryOutput> {
  const institutionId = requireUuid(filters, 'institutionId');
  const periodId = requireUuid(filters, 'academicPeriodId');
  const inst = await loadInstitutionInScope(client, tenantId, institutionId, schools);
  const period = await loadPeriod(client, tenantId, periodId);

  const { rows: enrolled } = (await client.query(
    `SELECT DISTINCT ON (e.student_id)
            e.student_id::text AS student_id, g.id::text AS grade_id, g.name AS grade_name,
            g."order" AS grade_order, s.gender, s.custom_data
       FROM enrollments e
       JOIN students s ON s.id = e.student_id AND s.tenant_id = e.tenant_id
       JOIN grades g ON g.id = e.grade_id AND g.tenant_id = e.tenant_id
      WHERE e.tenant_id = $1 AND e.institution_id = $2::uuid AND e.academic_period_id = $3::uuid
        AND e.status = 'ENROLLED' AND s.deleted_at IS NULL
      ORDER BY e.student_id, e.enrolled_at DESC, e.created_at DESC
      LIMIT $4`,
    [tenantId, institutionId, periodId, CATALOGUE_FETCH_LIMIT],
  )) as {
    rows: Array<{
      student_id: string;
      grade_id: string;
      grade_name: string;
      grade_order: number;
      gender: string;
      custom_data: unknown;
    }>;
  };

  const { rows: staff } = (await client.query(
    `SELECT st.id::text AS id, st.first_name, st.last_name, st.date_of_birth::text AS dob,
            st.custom_data,
            (SELECT q.degree FROM staff_qualifications q
              WHERE q.tenant_id = st.tenant_id AND q.staff_id = st.id
              ORDER BY q.year DESC NULLS LAST, q.created_at DESC LIMIT 1) AS qualification
       FROM staff st
      WHERE st.tenant_id = $1 AND st.deleted_at IS NULL AND st.offboarded_at IS NULL
        AND COALESCE(st.custom_data->'__profile'->>'status', 'ACTIVE') <> 'INACTIVE'
        AND EXISTS (
          SELECT 1 FROM staff_assignments a
           WHERE a.tenant_id = st.tenant_id AND a.staff_id = st.id AND a.institution_id = $2::uuid
             AND a.status = 'ACTIVE' AND (a.end_date IS NULL OR a.end_date >= CURRENT_DATE))
      LIMIT $3`,
    [tenantId, institutionId, CATALOGUE_FETCH_LIMIT],
  )) as {
    rows: Array<{
      id: string;
      first_name: string;
      last_name: string;
      dob: string | null;
      custom_data: unknown;
      qualification: string | null;
    }>;
  };

  // ── Section 4 enrolment summary: grade × social category, gender columns ──
  const grades = new Map<string, { name: string; order: number }>();
  const cells = new Map<string, Record<DcfGender | 'cwsn', number>>();
  let genderMissing = 0;
  let categoryMissing = 0;
  for (const e of enrolled) {
    grades.set(e.grade_id, { name: e.grade_name, order: Number(e.grade_order) });
    const gender = dcfGender(e.gender);
    const category = dcfSocialCategory(
      readCustomText(e.custom_data, STUDENT_FIELD_KEYS.socialCategory),
    );
    if (gender === 'Not recorded') genderMissing += 1;
    if (category === 'Not recorded') categoryMissing += 1;
    const key = `${e.grade_id}|${category}`;
    const cell = cells.get(key) ?? {
      Boys: 0,
      Girls: 0,
      Transgender: 0,
      'Not recorded': 0,
      cwsn: 0,
    };
    cell[gender] += 1;
    if (isCwsn(readCustomText(e.custom_data, STUDENT_FIELD_KEYS.cwsn))) cell.cwsn += 1;
    cells.set(key, cell);
  }
  const orderedGrades = [...grades.entries()].sort(
    (a, b) => a[1].order - b[1].order || a[1].name.localeCompare(b[1].name),
  );
  const enrolmentRows: Row[] = [];
  for (const [gradeId, grade] of orderedGrades) {
    for (const category of DCF_CATEGORIES) {
      const cell = cells.get(`${gradeId}|${category}`);
      if (!cell) continue;
      enrolmentRows.push({
        class: grade.name,
        category,
        boys: cell.Boys,
        girls: cell.Girls,
        transgender: cell.Transgender,
        genderNotRecorded: cell['Not recorded'],
        cwsn: cell.cwsn,
        total: cell.Boys + cell.Girls + cell.Transgender + cell['Not recorded'],
      });
    }
  }
  const enrolment: ReportTable = {
    columns: [
      { name: 'class', label: 'Class' },
      { name: 'category', label: 'Social category (4.1.13)' },
      { name: 'boys', label: 'Boys', numeric: true },
      { name: 'girls', label: 'Girls', numeric: true },
      { name: 'transgender', label: 'Transgender', numeric: true },
      { name: 'genderNotRecorded', label: 'Gender not recorded', numeric: true },
      { name: 'cwsn', label: 'CWSN (4.1.17)', numeric: true },
      { name: 'total', label: 'Total', numeric: true },
    ],
    rows: enrolmentRows,
  };

  // ── Section 3 staff ──
  const staffCounts: Record<'Teaching' | 'Non-teaching', Record<DcfGender, number>> = {
    Teaching: { Boys: 0, Girls: 0, Transgender: 0, 'Not recorded': 0 },
    'Non-teaching': { Boys: 0, Girls: 0, Transgender: 0, 'Not recorded': 0 },
  };
  const genderLabel: Record<DcfGender, string> = {
    Boys: 'Male',
    Girls: 'Female',
    Transgender: 'Transgender',
    'Not recorded': 'Not recorded',
  };
  const teachers: Row[] = [];
  let staffGenderMissing = 0;
  for (const s of staff) {
    const position = readProfileText(s.custom_data, 'position') ?? '';
    const gender = dcfGender(readCustomText(s.custom_data, STAFF_FIELD_KEYS.gender));
    if (gender === 'Not recorded') staffGenderMissing += 1;
    const teaching = isTeachingPositionText(position);
    staffCounts[teaching ? 'Teaching' : 'Non-teaching'][gender] += 1;
    if (teaching) {
      teachers.push({
        name: fullName(s.first_name, s.last_name).toUpperCase(),
        gender: genderLabel[gender],
        dateOfBirth: s.dob ? dmy(s.dob) : '',
        position,
        qualification: s.qualification ?? '',
        sortKey: `${s.last_name} ${s.first_name} ${s.id}`,
      });
    }
  }
  teachers.sort((a, b) => String(a['sortKey']).localeCompare(String(b['sortKey'])));
  const staffTable: ReportTable = {
    columns: [
      { name: 'type', label: 'Staff in position' },
      { name: 'male', label: 'Male', numeric: true },
      { name: 'female', label: 'Female', numeric: true },
      { name: 'transgender', label: 'Transgender', numeric: true },
      { name: 'notRecorded', label: 'Gender not recorded', numeric: true },
      { name: 'total', label: 'Total', numeric: true },
    ],
    rows: (['Teaching', 'Non-teaching'] as const).map((type) => {
      const c = staffCounts[type];
      return {
        type,
        male: c.Boys,
        female: c.Girls,
        transgender: c.Transgender,
        notRecorded: c['Not recorded'],
        total: c.Boys + c.Girls + c.Transgender + c['Not recorded'],
      };
    }),
  };
  const teacherTable: ReportTable = {
    columns: [
      { name: 'sNo', label: 'S.No', numeric: true },
      { name: 'name', label: 'Name (3.3.1)' },
      { name: 'gender', label: 'Gender (3.3.2)' },
      { name: 'dateOfBirth', label: 'Date of birth (3.3.3)' },
      { name: 'position', label: 'Position' },
      { name: 'qualification', label: 'Highest qualification (3.3.6)' },
    ],
    rows: teachers.map(({ sortKey: _sortKey, ...t }, i) => ({ sNo: i + 1, ...t })),
  };

  // ── Section 1A / 2 ──
  const lowest = orderedGrades[0]?.[1].name ?? null;
  const highest = orderedGrades[orderedGrades.length - 1]?.[1].name ?? null;
  const profile = profileRows(inst, period, { lowest, highest });
  const facilities = facilityRows(inst);

  const dataGaps: Row[] = [];
  if (genderMissing > 0) {
    dataGaps.push({
      section: '4',
      ref: '4.1.2',
      field: `Gender not mappable to Boys/Girls/Transgender for ${genderMissing} enrolled students`,
      reason: 'Student gender is blank or another value',
      capture: 'Student record: gender',
    });
  }
  if (categoryMissing > 0) {
    dataGaps.push({
      section: '4',
      ref: '4.1.13',
      field: `Social category not recorded for ${categoryMissing} enrolled students`,
      reason: "Student custom field 'category' is blank or not General/SC/ST/OBC",
      capture: "Student custom field 'category'",
    });
  }
  if (staffGenderMissing > 0) {
    dataGaps.push({
      section: '3',
      ref: '3.3.2, 3.4.2',
      field: `Gender not recorded for ${staffGenderMissing} staff in position`,
      reason: "Staff custom field 'gender' is blank (the staff record has no gender column)",
      capture: "Staff custom field 'gender'",
    });
  }
  if (staff.length === 0) {
    dataGaps.push({
      section: '3',
      ref: '3.1',
      field: 'Staff in position',
      reason: 'No staff hold an active assignment to this institution',
      capture: 'Staff: assignments',
    });
  }

  return {
    sheets: [
      { name: '1A School profile', table: { columns: REF_COLUMNS, rows: profile.rows } },
      { name: '2 Facilities', table: { columns: REF_COLUMNS, rows: facilities.rows } },
      { name: '3.1 Staff in position', table: staffTable },
      { name: '3.3 Teaching staff', table: teacherTable },
      { name: '4 Enrolment summary', table: enrolment },
    ],
    preamble: [
      `School: ${inst.name} (UDISE code ${udiseCodeOf(inst)})`,
      `Academic period: ${period.name} (${period.start} to ${period.end})`,
      `Students enrolled (ENROLLED in this period): ${enrolled.length}`,
      `Staff in position (active assignment to this institution): ${staff.length}`,
    ],
    footnotes: [
      'This workbook is a preparation aid for entering data on the UDISE+ portal. Only fields ProctiraERP holds are filled; every other DCF field is on the Export gaps sheet.',
      'Teaching vs non-teaching follows the staff position (teacher, faculty, lecturer, PGT, TGT, PRT, NTT ...).',
      'Gender: male/m/boy, female/f/girl, transgender/t; anything else counts as not recorded.',
    ],
    gaps: {
      columns: GAP_COLUMNS,
      rows: [...profile.gaps, ...facilities.gaps, ...dataGaps, ...STATIC_GAPS],
    },
  };
}
