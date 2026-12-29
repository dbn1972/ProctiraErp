/**
 * CBSE Class IX/XI registration and Class X/XII List of Candidates (LOC)
 * preparation exports (statutory PR-CBSE, brief item 4). The columns are the
 * CBSE board pack's candidate spec (`getBoardPack('CBSE').candidateDataSpecs`),
 * filled from the student record and the documented custom_data keys
 * (field-keys.ts, decision g). Every missing required field and every invalid
 * value goes on the Export gaps sheet; nothing is dropped or guessed.
 *
 * Candidates: students ENROLLED in the academic period at the school in a
 * grade whose code or name reads as the class level (9/IX, 10/X, 11/XI,
 * 12/XII; decision v).
 *
 * PII: only the data items CBSE asks for. National ID, Aadhaar, phone, email,
 * address and income are never read or exported.
 */
import {
  getBoardPack,
  type BoardCandidateClassLevel,
  type BoardCandidateField,
  type BoardCandidateSpec,
} from '@proctira/backend-gradebook';
import { ValidationError } from '@proctira/common';
import type { PgQueryable } from '@proctira/database';

import type { ReportColumn, ReportTable } from '../../generators.js';
import { CATALOGUE_FETCH_LIMIT } from '../../providers.js';
import {
  dcfGender,
  dcfSocialCategory,
  INSTITUTION_FIELD_KEYS,
  readCustomList,
  readCustomText,
  STUDENT_FIELD_KEYS,
} from '../field-keys.js';
import { requireUuid } from '../filters.js';
import type { StatutoryOutput, StatutorySchoolScope } from '../types.js';

import { fullName, loadInstitutionInScope, udiseCodeOf } from './common.js';
import { loadPeriod } from './udise-plus-dcf.js';

export type CbseCandidateKind = 'registration' | 'loc';

export function cbseCandidateSpec(kind: CbseCandidateKind): BoardCandidateSpec {
  const spec = getBoardPack('CBSE')?.candidateDataSpecs?.[kind];
  if (!spec) throw new Error(`CBSE board pack has no '${kind}' candidate spec`);
  return spec;
}

const ROMAN_LEVEL = /(?<![A-Z])(XII|XI|IX|X)(?![A-Z])/gi;
const NUMBER_LEVEL = /(?<!\d)0?(9|10|11|12)(?!\d)/g;
const NUMBER_TO_LEVEL: Record<string, BoardCandidateClassLevel> = {
  '9': 'IX',
  '10': 'X',
  '11': 'XI',
  '12': 'XII',
};

/**
 * The class level a grade code or name reads as: a whole roman numeral IX, X,
 * XI or XII, or a number 9-12 not inside a longer number ("Grade 9", "G10",
 * "Class XI-A"). Text naming two different levels reads as none.
 */
export function classLevelOfText(text: string | null | undefined): BoardCandidateClassLevel | null {
  const t = (text ?? '').trim();
  if (!t) return null;
  const found = new Set<BoardCandidateClassLevel>();
  for (const m of t.matchAll(ROMAN_LEVEL))
    found.add(m[1]!.toUpperCase() as BoardCandidateClassLevel);
  for (const m of t.matchAll(NUMBER_LEVEL)) found.add(NUMBER_TO_LEVEL[m[1]!]!);
  return found.size === 1 ? [...found][0]! : null;
}

/** Decision v: the grade code decides; the name is used when the code reads as no level. */
export function gradeClassLevel(code: string, name: string): BoardCandidateClassLevel | null {
  return classLevelOfText(code) ?? classLevelOfText(name);
}

function requireClassLevel(
  filters: Record<string, unknown>,
  spec: BoardCandidateSpec,
): BoardCandidateClassLevel {
  const raw = filters['classLevel'];
  const allowed = spec.classLevels.join(', ');
  if (raw === undefined || raw === null || raw === '') {
    throw new ValidationError("Invalid statutory report filter 'classLevel'", [
      {
        field: 'filters.classLevel',
        rule: 'required',
        message: `classLevel is required (${allowed})`,
      },
    ]);
  }
  const level = typeof raw === 'string' ? classLevelOfText(raw) : null;
  if (!level || !spec.classLevels.includes(level)) {
    throw new ValidationError("Invalid statutory report filter 'classLevel'", [
      {
        field: 'filters.classLevel',
        rule: 'enum',
        message: `classLevel must be one of ${allowed}`,
      },
    ]);
  }
  return level;
}

export function validateCbseFilters(kind: CbseCandidateKind) {
  return (filters: Record<string, unknown>): void => {
    requireUuid(filters, 'institutionId');
    requireUuid(filters, 'academicPeriodId');
    requireClassLevel(filters, cbseCandidateSpec(kind));
  };
}

interface GradeRow {
  id: string;
  code: string;
  name: string;
}

/** The tenant's live grades that read as `level`; ValidationError listing the grades when none does. */
async function resolveLevelGrades(
  client: PgQueryable,
  tenantId: string,
  level: BoardCandidateClassLevel,
): Promise<GradeRow[]> {
  const { rows } = (await client.query(
    `SELECT id::text AS id, code, name FROM grades
      WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY "order", code`,
    [tenantId],
  )) as { rows: GradeRow[] };
  const matched = rows.filter((g) => gradeClassLevel(g.code, g.name) === level);
  if (matched.length === 0) {
    const list = rows.length
      ? rows
          .slice(0, 30)
          .map((g) => `${g.name} (${g.code})`)
          .join(', ')
      : 'none';
    throw new ValidationError(`No grade reads as class ${level}`, [
      {
        field: 'filters.classLevel',
        rule: 'grade',
        message: `No grade code or name reads as class ${level} (9-12 or IX-XII). Grades: ${list}`,
      },
    ]);
  }
  return matched;
}

/** Refuse a school whose recorded board is not CBSE (an unrecorded board is a gap, not a refusal). */
function assertCbseBoard(boardCode: string | null): void {
  if (boardCode && boardCode.trim().toUpperCase() !== 'CBSE') {
    throw new ValidationError('The school is not affiliated to CBSE', [
      {
        field: 'filters.institutionId',
        rule: 'board',
        message: `The school's board is ${boardCode}; CBSE registration and LOC exports need a CBSE school`,
      },
    ]);
  }
}

export function precheckCbse(kind: CbseCandidateKind) {
  return async (
    client: PgQueryable,
    tenantId: string,
    filters: Record<string, unknown>,
    schools: StatutorySchoolScope,
  ): Promise<void> => {
    const spec = cbseCandidateSpec(kind);
    const inst = await loadInstitutionInScope(
      client,
      tenantId,
      requireUuid(filters, 'institutionId'),
      schools,
    );
    assertCbseBoard(inst.boardCode);
    await loadPeriod(client, tenantId, requireUuid(filters, 'academicPeriodId'));
    await resolveLevelGrades(client, tenantId, requireClassLevel(filters, spec));
  };
}

interface CandidateDbRow {
  student_id: string;
  first_name: string | null;
  last_name: string | null;
  dob: string | null;
  gender: string | null;
  admission_number: string | null;
  custom_data: unknown;
  grade_order: number;
  class_name: string | null;
}

function dmy(iso: string): string {
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
}

const GENDER_LABEL = { Boys: 'Male', Girls: 'Female', Transgender: 'Transgender' } as const;

type Problem = 'Missing' | 'Invalid';
interface Cell {
  value: string | null;
  /** Set when a held value is not acceptable (exported as held). */
  invalid?: string;
}

/** Custom-data key the school captures a field under, for the gaps sheet. */
const CUSTOM_SOURCE: Partial<Record<string, keyof typeof STUDENT_FIELD_KEYS>> = {
  motherName: 'motherName',
  fatherName: 'fatherName',
  guardianName: 'guardianName',
  socialCategory: 'socialCategory',
  cwsn: 'cwsn',
  minority: 'minority',
  singleGirlChild: 'singleGirlChild',
  apaarId: 'apaarId',
  subjectCodes: 'cbseSubjectCodes',
  cbseRegistrationNo: 'cbseRegistrationNo',
};

const RECORD_SOURCE: Record<string, string> = {
  candidateName: 'Student record: first and last name',
  dateOfBirth: 'Student record: date of birth',
  gender: 'Student record: gender',
};

/** The custom fields a school must define for this export (documented key names). */
export function cbseCustomFields(kind: CbseCandidateKind): {
  student: string[];
  institution: string[];
} {
  const student = cbseCandidateSpec(kind)
    .fields.map((f) => CUSTOM_SOURCE[f.source])
    .filter((k): k is keyof typeof STUDENT_FIELD_KEYS => Boolean(k))
    .map((k) => STUDENT_FIELD_KEYS[k][0]);
  return {
    student,
    institution: [
      INSTITUTION_FIELD_KEYS.cbseAffiliationNo[0],
      INSTITUTION_FIELD_KEYS.cbseSchoolNo[0],
    ],
  };
}

function captureFor(source: string): string {
  const key = CUSTOM_SOURCE[source];
  if (key) return `Student custom field '${STUDENT_FIELD_KEYS[key][0]}'`;
  return RECORD_SOURCE[source] ?? 'Student record';
}

function cellFor(source: string, row: CandidateDbRow, subjectCode: RegExp): Cell {
  const cd = row.custom_data;
  switch (source) {
    case 'candidateName': {
      const name = fullName(row.first_name, row.last_name);
      return { value: name || null };
    }
    case 'dateOfBirth':
      return { value: row.dob ? dmy(row.dob) : null };
    case 'gender': {
      const raw = (row.gender ?? '').trim();
      if (!raw) return { value: null };
      const g = dcfGender(raw);
      return g === 'Not recorded'
        ? { value: raw, invalid: 'not male, female or transgender' }
        : { value: GENDER_LABEL[g] };
    }
    case 'socialCategory': {
      const raw = readCustomText(cd, STUDENT_FIELD_KEYS.socialCategory);
      if (raw === null) return { value: null };
      const c = dcfSocialCategory(raw);
      return c === 'Not recorded'
        ? { value: raw, invalid: 'not General, SC, ST or OBC' }
        : { value: c };
    }
    case 'subjectCodes': {
      const codes = readCustomList(cd, STUDENT_FIELD_KEYS.cbseSubjectCodes);
      if (codes.length === 0) return { value: null };
      const bad = codes.filter((c) => !subjectCode.test(c));
      return {
        value: codes.join(', '),
        ...(bad.length ? { invalid: `not a 3-digit CBSE subject code: ${bad.join(', ')}` } : {}),
      };
    }
    default: {
      const key = CUSTOM_SOURCE[source];
      return { value: key ? readCustomText(cd, STUDENT_FIELD_KEYS[key]) : null };
    }
  }
}

const GAP_COLUMNS: ReportColumn[] = [
  { name: 'studentId', label: 'Student ID' },
  { name: 'admissionNo', label: 'Admission no' },
  { name: 'field', label: 'Field' },
  { name: 'problem', label: 'Problem' },
  { name: 'detail', label: 'Detail' },
  { name: 'capture', label: 'Where to capture it' },
];

type Row = Record<string, unknown>;

export function loadCbseCandidates(kind: CbseCandidateKind) {
  return async (
    client: PgQueryable,
    tenantId: string,
    filters: Record<string, unknown>,
    schools: StatutorySchoolScope,
  ): Promise<StatutoryOutput> => {
    const spec = cbseCandidateSpec(kind);
    const institutionId = requireUuid(filters, 'institutionId');
    const periodId = requireUuid(filters, 'academicPeriodId');
    const level = requireClassLevel(filters, spec);
    const inst = await loadInstitutionInScope(client, tenantId, institutionId, schools);
    assertCbseBoard(inst.boardCode);
    const period = await loadPeriod(client, tenantId, periodId);
    const grades = await resolveLevelGrades(client, tenantId, level);
    // A student has at most one ENROLLED row per period (uq_enrollments_active_student_period,
    // 065), so its grade decides; a transferred or withdrawn row never makes a candidate.
    const { rows } = (await client.query(
      `SELECT e.student_id::text AS student_id, s.first_name, s.last_name,
              s.date_of_birth::text AS dob, s.gender, s.admission_number, s.custom_data,
              g."order" AS grade_order, c.name AS class_name
         FROM enrollments e
         JOIN students s ON s.id = e.student_id AND s.tenant_id = e.tenant_id
         JOIN grades g ON g.id = e.grade_id AND g.tenant_id = e.tenant_id
         LEFT JOIN classes c ON c.id = e.class_id AND c.tenant_id = e.tenant_id
        WHERE e.tenant_id = $1 AND e.institution_id = $2::uuid AND e.academic_period_id = $3::uuid
          AND e.status = 'ENROLLED' AND e.grade_id = ANY($4::uuid[]) AND s.deleted_at IS NULL
        LIMIT $5`,
      [tenantId, institutionId, periodId, grades.map((g) => g.id), CATALOGUE_FETCH_LIMIT],
    )) as { rows: CandidateDbRow[] };

    const subjectCode = new RegExp(spec.subjectCodePattern);
    const fieldPattern = (f: BoardCandidateField) => (f.pattern ? new RegExp(f.pattern) : null);
    const candidates: Array<{ sort: [number, string, string, string]; row: Row; gaps: Row[] }> = [];
    for (const r of rows) {
      const gaps: Row[] = [];
      const admissionNo =
        (r.admission_number ?? '').trim() ||
        readCustomText(r.custom_data, STUDENT_FIELD_KEYS.admissionNo) ||
        '';
      const cells = new Map(spec.fields.map((f) => [f.source, cellFor(f.source, r, subjectCode)]));
      const row: Row = { admissionNo, classSection: r.class_name ?? '' };
      for (const f of spec.fields) {
        const cell = cells.get(f.source)!;
        row[f.exportKey] = cell.value ?? '';
        let problem: Problem | null = null;
        let detail = '';
        if (cell.value === null) {
          const alternative = f.orField ? cells.get(f.orField)?.value : null;
          if (f.required && !alternative) {
            problem = 'Missing';
            const other = f.orField ? spec.fields.find((x) => x.source === f.orField) : undefined;
            detail = other ? `required unless ${other.label} is held` : 'required';
          }
        } else if (cell.invalid) {
          problem = 'Invalid';
          detail = `${cell.invalid} (held: ${cell.value})`;
        } else {
          const re = fieldPattern(f);
          if (re && !re.test(cell.value)) {
            problem = 'Invalid';
            detail = `does not match ${re.source} (held: ${cell.value})`;
          }
        }
        if (problem) {
          gaps.push({
            studentId: r.student_id,
            admissionNo,
            field: f.label,
            problem,
            detail,
            capture: captureFor(f.source),
          });
        }
      }
      candidates.push({
        sort: [
          Number(r.grade_order),
          r.class_name ?? '',
          String(row['candidate_name'] ?? ''),
          r.student_id,
        ],
        row,
        gaps,
      });
    }
    candidates.sort(
      (a, b) =>
        a.sort[0] - b.sort[0] ||
        a.sort[1].localeCompare(b.sort[1]) ||
        a.sort[2].localeCompare(b.sort[2]) ||
        a.sort[3].localeCompare(b.sort[3]),
    );

    const affiliationNo = readCustomText(inst.customData, INSTITUTION_FIELD_KEYS.cbseAffiliationNo);
    const schoolNo = readCustomText(inst.customData, INSTITUTION_FIELD_KEYS.cbseSchoolNo);
    const schoolGaps: Row[] = [];
    if (!inst.boardCode) {
      schoolGaps.push({
        studentId: '',
        admissionNo: '',
        field: 'School board',
        problem: 'Missing',
        detail: 'the school has no board recorded; check it is CBSE-affiliated',
        capture: 'Institution form: board',
      });
    }
    for (const [label, value, key] of [
      [
        'CBSE affiliation number (school)',
        affiliationNo,
        INSTITUTION_FIELD_KEYS.cbseAffiliationNo[0],
      ],
      ['CBSE school number (school)', schoolNo, INSTITUTION_FIELD_KEYS.cbseSchoolNo[0]],
    ] as const) {
      if (value === null) {
        schoolGaps.push({
          studentId: '',
          admissionNo: '',
          field: label,
          problem: 'Missing',
          detail: 'required to log in and submit on the CBSE portal',
          capture: `Institution custom field '${key}'`,
        });
      }
    }

    const columns: ReportColumn[] = [
      { name: 'sNo', label: 'S.No', numeric: true },
      { name: 'admissionNo', label: 'Admission no' },
      { name: 'classSection', label: 'Class / section' },
      ...spec.fields.map((f) => ({ name: f.exportKey, label: f.label })),
    ];
    const table: ReportTable = {
      columns,
      rows: candidates.map((c, i) => ({ sNo: i + 1, ...c.row })),
    };
    const gaps = candidates.flatMap((c) => c.gaps);
    const what = kind === 'registration' ? 'registration' : 'List of Candidates (LOC)';
    return {
      sheets: [{ name: 'Candidates', table }],
      preamble: [
        `School: ${inst.name} (UDISE code ${udiseCodeOf(inst)})`,
        `CBSE affiliation no: ${affiliationNo ?? 'not recorded'}; CBSE school no: ${schoolNo ?? 'not recorded'}`,
        `Academic period: ${period.name} (${period.start} to ${period.end})`,
        `Class ${level} ${what}: ${candidates.length} candidates (grades ${grades
          .map((g) => g.name)
          .join(', ')})`,
        `Missing or invalid values: ${gaps.length} (see Export gaps)`,
      ],
      footnotes: [
        `Prepared for the school to enter or upload on the CBSE ${what} portal (Pariksha Sangam) with its own login. ProctiraERP does not submit it.`,
        'Not exported: Aadhaar and national ID numbers, photographs, signatures, parents annual income and APAAR consent. Collect and enter these on the portal.',
        `Candidates: students ENROLLED in this period at this school in a grade whose code or name reads as class ${level}.`,
        'Optional fields left blank are not recorded. Every missing required field and every invalid value is listed on the Export gaps sheet; values are exported as held.',
      ],
      gaps: { columns: GAP_COLUMNS, rows: [...schoolGaps, ...gaps] },
    };
  };
}
