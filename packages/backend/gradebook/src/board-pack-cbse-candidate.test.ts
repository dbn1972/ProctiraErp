/**
 * Statutory PR-CBSE: the CBSE pack carries the Class IX/XI registration and
 * Class X/XII LOC candidate-data specs; the other packs and the marksheet
 * fields are unchanged.
 */
import { describe, expect, it } from 'vitest';
import { BOARD_PACKS, getBoardPack } from './board-pack-registry.js';

describe('CBSE candidate data specs', () => {
  const specs = getBoardPack('CBSE')!.candidateDataSpecs!;

  it('splits class levels: registration IX/XI, LOC X/XII', () => {
    expect(specs.registration.classLevels).toEqual(['IX', 'XI']);
    expect(specs.loc.classLevels).toEqual(['X', 'XII']);
    expect(specs.registration.version).toBe('2026-27');
    expect(specs.loc.version).toBe('2026-27');
  });

  it('lists the circulars data items in order, LOC adding the registration number first', () => {
    const sources = specs.registration.fields.map((f) => f.source);
    expect(sources).toEqual([
      'candidateName',
      'motherName',
      'fatherName',
      'guardianName',
      'dateOfBirth',
      'gender',
      'socialCategory',
      'cwsn',
      'minority',
      'singleGirlChild',
      'apaarId',
      'subjectCodes',
    ]);
    expect(specs.loc.fields.map((f) => f.source)).toEqual(['cbseRegistrationNo', ...sources]);
    const exportKeys = specs.loc.fields.map((f) => f.exportKey);
    expect(new Set(exportKeys).size).toBe(exportKeys.length);
  });

  it('marks required fields; father may be replaced by guardian; APAAR is optional and 12 digits', () => {
    const byKey = new Map(specs.registration.fields.map((f) => [f.source, f]));
    for (const k of [
      'candidateName',
      'motherName',
      'dateOfBirth',
      'gender',
      'socialCategory',
      'subjectCodes',
    ]) {
      expect(byKey.get(k)!.required, k).toBe(true);
    }
    expect(byKey.get('fatherName')).toMatchObject({ required: true, orField: 'guardianName' });
    expect(byKey.get('apaarId')).toMatchObject({ required: false, pattern: '^\\d{12}$' });
    expect(new RegExp(specs.registration.subjectCodePattern).test('041')).toBe(true);
    expect(new RegExp(specs.registration.subjectCodePattern).test('12A')).toBe(false);
  });

  it('never asks for a national id or Aadhaar', () => {
    for (const spec of [specs.registration, specs.loc]) {
      const text = JSON.stringify(spec.fields).toLowerCase();
      expect(text).not.toMatch(/national|aadhaar|nationalid/);
    }
  });

  it('cites the CBSE circulars and stays unverified', () => {
    expect(specs.registration.formatSource).toMatchObject({
      status: 'unverified',
      url: expect.stringMatching(/^https:\/\/www\.cbse\.gov\.in\/.+Registration.+\.pdf$/),
    });
    expect(specs.loc.formatSource).toMatchObject({
      status: 'unverified',
      url: expect.stringMatching(/^https:\/\/www\.cbse\.gov\.in\/.+LOC.+\.pdf$/),
    });
  });

  it('leaves the other packs without candidate specs', () => {
    expect(BOARD_PACKS.ICSE.candidateDataSpecs).toBeUndefined();
    expect(BOARD_PACKS['MH-STATE'].candidateDataSpecs).toBeUndefined();
    expect(BOARD_PACKS.CBSE.version).toBe('2026.1');
    expect(BOARD_PACKS.CBSE.marksheetFields.map((f) => f.exportKey)).toEqual([
      'roll_no',
      'candidate_name',
      'affiliation_no',
      'centre_no',
      'subject_marks',
      'subject_grades',
      'result',
    ]);
  });
});
