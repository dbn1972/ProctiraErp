/**
 * Statutory PR-C8: APAAR ID data template on fixed rows: FAQ columns in order,
 * consent from the current APAAR consent version, Aadhaar / name as per
 * Aadhaar / mobile header-only, only the documented custom_data keys read,
 * every missing or invalid value on the gaps sheet, school scope enforced.
 */
import { NotFoundError } from '@proctira/common';
import { describe, expect, it } from 'vitest';

import { fakePg } from '../fake-pg.test-helper.js';
import { STATUTORY_REPORTS } from '../registry.js';

import {
  AADHAAR_NOTE,
  consentLabel,
  CONSENT_NOT_RECORDED,
  loadApaarTemplate,
  precheckApaar,
  validateApaarFilters,
} from './apaar-template.js';

const T = '00000000-0000-4000-8000-0000000000a1';
const INST = '00000000-0000-4000-8000-0000000000e1';
const OTHER = '00000000-0000-4000-8000-0000000000e2';
const AP = '00000000-0000-4000-8000-0000000000d1';
const FILTERS = { institutionId: INST, academicPeriodId: AP };
const AADHAAR_TRAP = '987654321098';

function client() {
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
          custom_data: {},
          board_code: 'CBSE',
          board_name: null,
        },
      ],
    },
    {
      match: /FROM academic_periods/,
      rows: () => [{ name: 'AY 2026-27', start: '2026-04-01', end: '2027-03-31' }],
    },
    {
      match: /FROM parent_consents pc/,
      rows: () => [
        { student_id: 's1', status: 'approved' },
        { student_id: 's3', status: 'approved' },
        { student_id: 's3', status: 'denied' },
      ],
    },
    {
      match: /FROM enrollments e\s+JOIN students s/,
      rows: () => [
        {
          student_id: 's2',
          first_name: 'Asha',
          last_name: 'Verma',
          dob: '2015-07-05',
          gender: 'F',
          admission_number: null,
          // The fake returns a key the SQL projection would drop; it must still never be exported.
          custom_data: { admissionNo: 'A-102', apaarId: '12345', aadhaar: AADHAAR_TRAP },
          grade_order: 4,
          grade_name: 'Grade 4',
          class_name: '4-A',
        },
        {
          student_id: 's1',
          first_name: 'Aarav',
          last_name: 'Sharma',
          dob: '2015-03-14',
          gender: 'male',
          admission_number: 'A-101',
          custom_data: {
            pen: '21012345678',
            apaarId: '123456789012',
            motherName: 'Sunita Devi',
            fatherName: 'Ramesh Kumar',
          },
          grade_order: 4,
          grade_name: 'Grade 4',
          class_name: '4-A',
        },
        {
          student_id: 's3',
          first_name: 'Kabir',
          last_name: '',
          dob: null,
          gender: 'other',
          admission_number: 'A-103',
          custom_data: { pen: '21012345679', motherName: 'Meera', fatherName: 'Arjun' },
          grade_order: 2,
          grade_name: 'Grade 2',
          class_name: null,
        },
      ],
    },
  ]);
}

describe('apaar_id_template', () => {
  it('is admin-set only, XLSX/CSV, and labelled unverified with the APAAR FAQ as source', () => {
    const def = STATUTORY_REPORTS.apaar_id_template;
    expect([...def.roles]).toEqual([]);
    expect(def.formats).toEqual(['xlsx', 'csv']);
    expect(def.money).toBe(false);
    expect(def.formatSource).toMatchObject({
      status: 'unverified',
      url: 'https://apaar.education.gov.in/faqs',
    });
    expect(() => validateApaarFilters({ institutionId: INST })).toThrow(/academicPeriodId/);
  });

  it('exports the FAQ columns per enrolled student with consent and blank Aadhaar columns', async () => {
    const c = client();
    const out = await loadApaarTemplate(c, T, FILTERS, null);
    const table = out.sheets[0]!.table;
    expect(out.sheets[0]!.name).toBe('Students');
    expect(table.columns.map((col) => col.label)).toEqual([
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
    ]);
    // Grade 2 first, then Grade 4 by name.
    expect(table.rows.map((r) => r['studentName'])).toEqual([
      'Kabir',
      'Aarav Sharma',
      'Asha Verma',
    ]);
    expect(table.rows[1]).toMatchObject({
      sNo: 2,
      admissionNo: 'A-101',
      classSection: 'Grade 4 / 4-A',
      pen: '21012345678',
      dateOfBirth: '14/03/2015',
      gender: 'Male',
      motherName: 'Sunita Devi',
      apaarId: '123456789012',
      consent: 'Given',
      nameAsPerAadhaar: '',
      aadhaarNumber: '',
      mobileNumber: '',
    });
    expect(table.rows[0]).toMatchObject({
      classSection: 'Grade 2',
      consent: 'Conflicting: Given / Refused',
    });
    expect(table.rows[2]).toMatchObject({
      admissionNo: 'A-102',
      gender: 'Female',
      apaarId: '12345',
      consent: CONSENT_NOT_RECORDED,
    });
    expect(JSON.stringify(out)).not.toContain(AADHAAR_TRAP);
    expect(out.footnotes.join(' ')).toContain(AADHAAR_NOTE);
  });

  it('lists every missing or invalid value on the gaps sheet', async () => {
    const out = await loadApaarTemplate(client(), T, FILTERS, null);
    const gaps = out.gaps!.rows.map((g) => [g['studentId'], g['field'], g['problem']]);
    expect(gaps).toEqual([
      ['s3', 'Date of birth', 'Missing'],
      ['s3', 'Gender', 'Invalid'],
      ['s3', 'Parent consent for APAAR', 'Not given'],
      ['s2', 'PEN', 'Missing'],
      ['s2', "Mother's name", 'Missing'],
      ['s2', "Father's name", 'Missing'],
      ['s2', 'APAAR ID', 'Invalid'],
      ['s2', 'Parent consent for APAAR', 'Missing'],
    ]);
    expect(out.preamble).toContain(
      'Students ENROLLED: 3; with a 12-digit APAAR ID: 1; parent consent given: 1',
    );
  });

  it('binds the tenant as $1, reads only documented custom_data keys and never Aadhaar or national id', async () => {
    const c = client();
    await loadApaarTemplate(c, T, FILTERS, null);
    expect(c.calls.length).toBeGreaterThan(0);
    for (const call of c.calls) {
      expect(call.values[0]).toBe(T);
      expect(call.text).not.toMatch(/aadhaar|national_id|phone|email|address/i);
    }
    const students = c.calls.find((call) => /JOIN students s/.test(call.text))!;
    expect(students.text).toContain("jsonb_build_object('pen', s.custom_data->'pen'");
    expect(students.text).not.toMatch(/s\.custom_data(,|\s+AS)/);
    const consent = c.calls.find((call) => /parent_consents/.test(call.text))!;
    expect(consent.text).toContain('pc.valid_to IS NULL');
  });

  it('refuses a school outside the caller scope with 404 before any read', async () => {
    const c = client();
    await expect(precheckApaar(c, T, FILTERS, [OTHER])).rejects.toBeInstanceOf(NotFoundError);
    expect(c.calls).toHaveLength(0);
  });

  it('labels consent statuses', () => {
    expect(consentLabel([])).toBe(CONSENT_NOT_RECORDED);
    expect(consentLabel(['revoked'])).toBe('Withdrawn');
    expect(consentLabel(['pending', 'pending'])).toBe('Pending');
  });
});
