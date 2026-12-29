/**
 * Statutory PR-CBSE: CBSE Class IX/XI registration and X/XII LOC exports on
 * fixed rows: class level read from the grade code or name (decision v), spec
 * columns in the CBSE pack's order, every missing or invalid value on the gaps
 * sheet, no national id read, a non-CBSE school refused.
 */
import { NotFoundError, ValidationError } from '@proctira/common';
import { getBoardPack } from '@proctira/backend-gradebook';
import { describe, expect, it } from 'vitest';
import { fakePg } from '../fake-pg.test-helper.js';
import { STATUTORY_REPORTS } from '../registry.js';
import {
  classLevelOfText,
  gradeClassLevel,
  loadCbseCandidates,
  precheckCbse,
  validateCbseFilters,
} from './cbse-candidates.js';

const T = '00000000-0000-4000-8000-0000000000a1';
const INST = '00000000-0000-4000-8000-0000000000e1';
const OTHER = '00000000-0000-4000-8000-0000000000e2';
const AP = '00000000-0000-4000-8000-0000000000d1';
const G8 = '00000000-0000-4000-8000-0000000000b8';
const G9 = '00000000-0000-4000-8000-0000000000b9';
const G10 = '00000000-0000-4000-8000-0000000000ba';

const GRADES = [
  { id: G8, code: 'G8', name: 'Grade 8' },
  { id: G9, code: 'G9', name: 'Grade 9' },
  { id: G10, code: 'SEC', name: 'Class X' },
];

const COMPLETE = {
  motherName: 'Sunita Devi',
  fatherName: 'Ramesh Kumar',
  category: 'OBC',
  cbseSubjectCodes: '184,085,041,086,087,122',
  apaarId: '123456789012',
  minority: 'No',
  singleGirlChild: true,
};

function client(opts: { board?: string | null; customData?: Record<string, unknown> } = {}) {
  return fakePg([
    {
      match: /FROM institutions i/,
      rows: () => [
        {
          id: INST,
          name: 'Sunrise Public School',
          code: '07040100417',
          type: 'School',
          sector: 'private',
          ownership: 'private',
          custom_data: opts.customData ?? { cbseAffiliationNo: '2730123', cbseSchoolNo: '25123' },
          board_code: opts.board === undefined ? 'CBSE' : opts.board,
          board_name: null,
        },
      ],
    },
    {
      match: /FROM academic_periods/,
      rows: () => [{ name: 'AY 2026-27', start: '2026-04-01', end: '2027-03-31' }],
    },
    { match: /FROM grades\s+WHERE/, rows: () => GRADES },
    {
      match: /FROM enrollments e/,
      rows: (values) =>
        (values[3] as string[]).includes(G9)
          ? [
              {
                student_id: 's2',
                first_name: 'Asha',
                last_name: 'Verma',
                dob: '2011-07-05',
                gender: 'female',
                admission_number: 'A-102',
                custom_data: {
                  ...COMPLETE,
                  category: undefined,
                  fatherName: '',
                  guardianName: 'Uncle Ravi',
                },
                grade_order: 9,
                class_name: '9-A',
              },
              {
                student_id: 's1',
                first_name: 'Aarav',
                last_name: 'Sharma',
                dob: '2011-03-14',
                gender: 'Male',
                admission_number: null,
                custom_data: { ...COMPLETE, admissionNo: 'A-101', singleGirlChild: undefined },
                grade_order: 9,
                class_name: '9-A',
              },
              {
                student_id: 's3',
                first_name: 'Kabir',
                last_name: '',
                dob: null,
                gender: 'other',
                admission_number: 'A-103',
                custom_data: {
                  motherName: 'Meera',
                  category: 'EWS',
                  cbseSubjectCodes: ['184', '12A', '041'],
                  apaarId: '12345',
                },
                grade_order: 9,
                class_name: '9-B',
              },
            ]
          : [],
    },
  ]);
}

const FILTERS = { institutionId: INST, academicPeriodId: AP, classLevel: 'IX' };

describe('CBSE class level from a grade code or name (decision v)', () => {
  it.each([
    ['Grade 9', 'IX'],
    ['IX', 'IX'],
    ['ix', 'IX'],
    ['9th', 'IX'],
    ['G10', 'X'],
    ['Class X', 'X'],
    ['Class XI-A', 'XI'],
    ['XII Science', 'XII'],
    ['12', 'XII'],
    ['Std 09', 'IX'],
    ['Grade 10 (X)', 'X'],
  ])('%s reads as %s', (text, level) => {
    expect(classLevelOfText(text)).toBe(level);
  });

  it.each(['Grade 6', 'six', 'Std. VIII', 'Grade 19', '9-10 combined', 'Xavier House', 'KG', ''])(
    '%s reads as no level',
    (text) => {
      expect(classLevelOfText(text)).toBeNull();
    },
  );

  it('uses the code first and the name only when the code reads as no level', () => {
    expect(gradeClassLevel('G9', 'Class 10')).toBe('IX');
    expect(gradeClassLevel('SEC', 'Class X')).toBe('X');
    expect(gradeClassLevel('G8', 'Grade 8')).toBeNull();
  });
});

describe('filters', () => {
  it('registration takes IX/XI and LOC takes X/XII', () => {
    expect(() => validateCbseFilters('registration')(FILTERS)).not.toThrow();
    expect(() =>
      validateCbseFilters('registration')({ ...FILTERS, classLevel: '11' }),
    ).not.toThrow();
    expect(() => validateCbseFilters('registration')({ ...FILTERS, classLevel: 'X' })).toThrow(
      ValidationError,
    );
    expect(() => validateCbseFilters('loc')({ ...FILTERS, classLevel: 'XII' })).not.toThrow();
    expect(() => validateCbseFilters('loc')({ ...FILTERS, classLevel: 'IX' })).toThrow(
      ValidationError,
    );
    expect(() => validateCbseFilters('loc')({ institutionId: INST, academicPeriodId: AP })).toThrow(
      ValidationError,
    );
  });

  it('the registry lists both reports with the class-level options, XLSX and CSV, admin only', () => {
    const reg = STATUTORY_REPORTS.cbse_registration_ix_xi;
    const loc = STATUTORY_REPORTS.cbse_loc_x_xii;
    expect(reg.filters.find((f) => f.key === 'classLevel')?.options).toEqual([
      { value: 'IX', label: 'Class IX' },
      { value: 'XI', label: 'Class XI' },
    ]);
    expect(loc.filters.find((f) => f.key === 'classLevel')?.options?.map((o) => o.value)).toEqual([
      'X',
      'XII',
    ]);
    expect(reg.customFields).toEqual({
      student: [
        'motherName',
        'fatherName',
        'guardianName',
        'category',
        'cwsn',
        'minority',
        'singleGirlChild',
        'apaarId',
        'cbseSubjectCodes',
      ],
      institution: ['cbseAffiliationNo', 'cbseSchoolNo'],
    });
    expect(loc.customFields!.student[0]).toBe('cbseRegistrationNo');
    for (const def of [reg, loc]) {
      expect(def.formats).toEqual(['xlsx', 'csv']);
      expect(def.roles.size).toBe(0);
      expect(def.money).toBe(false);
      expect(def.formatSource.status).toBe('unverified');
    }
  });
});

describe('precheck', () => {
  it('refuses a school whose board is not CBSE', async () => {
    await expect(
      precheckCbse('registration')(client({ board: 'ICSE' }), T, FILTERS, null),
    ).rejects.toThrow(/not affiliated to CBSE/);
  });

  it('refuses a class level no grade reads as, listing the grades', async () => {
    const err = await precheckCbse('registration')(
      client(),
      T,
      { ...FILTERS, classLevel: 'XI' },
      null,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(JSON.stringify((err as ValidationError).errors)).toMatch(
      /Grade 8 \(G8\), Grade 9 \(G9\), Class X \(SEC\)/,
    );
  });

  it('gives 404 for a school outside the caller scope', async () => {
    await expect(
      precheckCbse('registration')(client(), T, FILTERS, [OTHER]),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('passes for a CBSE school with a matching grade', async () => {
    await expect(
      precheckCbse('loc')(client(), T, { ...FILTERS, classLevel: 'X' }, null),
    ).resolves.toBeUndefined();
  });
});

describe('cbse_registration_ix_xi rows and gaps', () => {
  it('fills the spec columns in order and lists every missing or invalid value', async () => {
    const pg = client();
    const out = await loadCbseCandidates('registration')(pg, T, FILTERS, null);
    const spec = getBoardPack('CBSE')!.candidateDataSpecs!.registration;
    const [sheet] = out.sheets;
    expect(sheet!.name).toBe('Candidates');
    expect(sheet!.table.columns.map((c) => c.label)).toEqual([
      'S.No',
      'Admission no',
      'Class / section',
      ...spec.fields.map((f) => f.label),
    ]);
    // Grade 9 only (code G9); the grade-8 and class-X grades are not passed to the query.
    const enrolQuery = pg.calls.find((c) => /FROM enrollments e/.test(c.text))!;
    expect(enrolQuery.values[3]).toEqual([G9]);
    expect(sheet!.table.rows).toEqual([
      {
        sNo: 1,
        admissionNo: 'A-101',
        classSection: '9-A',
        candidate_name: 'Aarav Sharma',
        mother_name: 'Sunita Devi',
        father_name: 'Ramesh Kumar',
        guardian_name: '',
        date_of_birth: '14/03/2011',
        gender: 'Male',
        category: 'OBC',
        cwsn: '',
        minority: 'No',
        single_girl_child: '',
        apaar_id: '123456789012',
        subject_codes: '184, 085, 041, 086, 087, 122',
      },
      {
        sNo: 2,
        admissionNo: 'A-102',
        classSection: '9-A',
        candidate_name: 'Asha Verma',
        mother_name: 'Sunita Devi',
        father_name: '',
        guardian_name: 'Uncle Ravi',
        date_of_birth: '05/07/2011',
        gender: 'Female',
        category: '',
        cwsn: '',
        minority: 'No',
        single_girl_child: 'Yes',
        apaar_id: '123456789012',
        subject_codes: '184, 085, 041, 086, 087, 122',
      },
      {
        sNo: 3,
        admissionNo: 'A-103',
        classSection: '9-B',
        candidate_name: 'Kabir',
        mother_name: 'Meera',
        father_name: '',
        guardian_name: '',
        date_of_birth: '',
        gender: 'other',
        category: 'EWS',
        cwsn: '',
        minority: '',
        single_girl_child: '',
        apaar_id: '12345',
        subject_codes: '184, 12A, 041',
      },
    ]);
    const gaps = out.gaps!.rows.map((g) => [g['studentId'], g['field'], g['problem']]);
    expect(gaps).toEqual([
      ['s2', 'Category (General/SC/ST/OBC)', 'Missing'],
      ['s3', "Father's name", 'Missing'],
      ['s3', 'Date of birth (DD/MM/YYYY)', 'Missing'],
      ['s3', 'Gender', 'Invalid'],
      ['s3', 'Category (General/SC/ST/OBC)', 'Invalid'],
      ['s3', 'APAAR ID', 'Invalid'],
      ['s3', 'Subject codes (in order)', 'Invalid'],
    ]);
    const subj = out.gaps!.rows.find((g) => g['field'] === 'Subject codes (in order)')!;
    expect(subj['detail']).toBe('not a 3-digit CBSE subject code: 12A (held: 184, 12A, 041)');
    expect(
      out.gaps!.rows.find((g) => g['field'] === 'Category (General/SC/ST/OBC)')!['capture'],
    ).toBe("Student custom field 'category'");
    // Father's name is satisfied by the guardian's name for s2.
    expect(gaps.some((g) => g[0] === 's2' && g[1] === "Father's name")).toBe(false);
    expect(out.preamble.join('\n')).toMatch(/CBSE affiliation no: 2730123; CBSE school no: 25123/);
    expect(out.preamble.join('\n')).toMatch(/Class IX registration: 3 candidates/);
  });

  it('binds the tenant as $1 everywhere and never reads a national id or Aadhaar', async () => {
    const pg = client();
    await loadCbseCandidates('registration')(pg, T, FILTERS, null);
    expect(pg.calls.length).toBeGreaterThan(0);
    for (const call of pg.calls) {
      expect(call.values[0]).toBe(T);
      expect(call.text).toMatch(/tenant_id = \$1/);
      expect(call.text).not.toMatch(/national_id|aadhaar|identity_number/i);
    }
  });

  it('lists missing school-level CBSE numbers and an unrecorded board as gaps', async () => {
    const out = await loadCbseCandidates('registration')(
      client({ board: null, customData: {} }),
      T,
      FILTERS,
      null,
    );
    const school = out.gaps!.rows.filter((g) => g['studentId'] === '').map((g) => g['field']);
    expect(school).toEqual([
      'School board',
      'CBSE affiliation number (school)',
      'CBSE school number (school)',
    ]);
  });
});

describe('cbse_loc_x_xii', () => {
  it('reads class X from the grade name when the code says nothing and adds the registration number', async () => {
    const pg = client();
    const out = await loadCbseCandidates('loc')(pg, T, { ...FILTERS, classLevel: 'X' }, null);
    expect(pg.calls.find((c) => /FROM enrollments e/.test(c.text))!.values[3]).toEqual([G10]);
    expect(out.sheets[0]!.table.columns[3]!.label).toBe('CBSE registration no (Class IX/XI)');
    expect(out.sheets[0]!.table.rows).toEqual([]);
    expect(out.preamble.join('\n')).toMatch(/Class X List of Candidates \(LOC\): 0 candidates/);
  });
});
