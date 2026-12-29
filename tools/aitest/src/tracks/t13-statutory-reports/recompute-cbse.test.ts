/** t13 PR-CBSE recompute vectors (decision v and the CBSE gaps rules), independent of the report package. */
import { describe, expect, it } from 'vitest';
import {
  cbseHeader,
  cbseLevelOf,
  cbseLevelOfText,
  expectedCbseCandidates,
  type CbseStudentSource,
} from './recompute.js';

const base = (over: Partial<CbseStudentSource>): CbseStudentSource => ({
  studentId: 's',
  firstName: 'Asha',
  lastName: 'Verma',
  dob: '2011-07-05',
  gender: 'female',
  admissionNumber: 'A-1',
  className: '9-A',
  gradeCode: 'G9',
  gradeName: 'Grade 9',
  customData: {
    motherName: 'M',
    fatherName: 'F',
    category: 'sc',
    cbseSubjectCodes: '184,085',
  },
  ...over,
});

describe('CBSE recompute', () => {
  it('reads the class level from the code, else the name', () => {
    expect(cbseLevelOfText('Grade 9')).toBe('IX');
    expect(cbseLevelOfText('Class XI-A')).toBe('XI');
    expect(cbseLevelOfText('G10')).toBe('X');
    expect(cbseLevelOfText('XII Science')).toBe('XII');
    expect(cbseLevelOfText('Grade 6')).toBeNull();
    expect(cbseLevelOfText('six')).toBeNull();
    expect(cbseLevelOfText('9-10')).toBeNull();
    expect(cbseLevelOfText('Grade 19')).toBeNull();
    expect(cbseLevelOf('SEC', 'Class X')).toBe('X');
    expect(cbseLevelOf('G9', 'Class 10')).toBe('IX');
  });

  it('builds rows for the level only and lists missing and invalid values', () => {
    const r = expectedCbseCandidates(
      [
        base({ studentId: 'a' }),
        base({ studentId: 'b', gradeCode: 'G6', gradeName: 'Grade 6' }),
        base({
          studentId: 'c',
          gender: 'other',
          customData: {
            motherName: 'M',
            guardianName: 'G',
            cbseSubjectCodes: ['184', '12A'],
            apaarId: '123',
          },
        }),
      ],
      'registration',
      'IX',
    );
    expect(r.rows).toEqual([
      [
        'A-1',
        '9-A',
        'Asha Verma',
        'M',
        'F',
        '',
        '05/07/2011',
        'Female',
        'SC',
        '',
        '',
        '',
        '',
        '184, 085',
      ],
      [
        'A-1',
        '9-A',
        'Asha Verma',
        'M',
        '',
        'G',
        '05/07/2011',
        'other',
        '',
        '',
        '',
        '',
        '123',
        '184, 12A',
      ],
    ]);
    expect(r.gaps).toEqual([
      ['c', 'Gender', 'Invalid'],
      ['c', 'Category (General/SC/ST/OBC)', 'Missing'],
      ['c', 'APAAR ID', 'Invalid'],
      ['c', 'Subject codes (in order)', 'Invalid'],
    ]);
  });

  it('LOC adds the registration number column after the class', () => {
    expect(cbseHeader('loc').slice(0, 5)).toEqual([
      'S.No',
      'Admission no',
      'Class / section',
      'CBSE registration no (Class IX/XI)',
      "Candidate's name (as per admission register)",
    ]);
    const r = expectedCbseCandidates(
      [
        base({
          gradeCode: 'G10',
          gradeName: 'Grade 10',
          customData: {
            motherName: 'M',
            fatherName: 'F',
            category: 'General',
            cbseSubjectCodes: '184',
            cbseRegistrationNo: 'R1',
          },
        }),
      ],
      'loc',
      'X',
    );
    expect(r.rows[0]!.slice(0, 4)).toEqual(['A-1', '9-A', 'R1', 'Asha Verma']);
    expect(r.gaps).toEqual([]);
  });
});
