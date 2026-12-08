import { deflateRawSync, deflateSync } from 'node:zlib';

import { hasStaffAccess } from '@proctira/backend-staff';
import { describe, expect, it } from 'vitest';

import {
  buildCanaries,
  canaryByField,
  canaryToken,
  CANARY_DEFS,
  containsRun,
  findCanaries,
  newRunId,
} from './canary.js';
import { judge, ruleKindFor, RULES, STAFF_IDENTITY_ROLES } from './rules.js';
import { exportText, scanText, secretFindings } from './sinks/scan.js';

describe('canaries', () => {
  const run = 'RUN12345';
  const canaries = buildCanaries(run);

  it('builds one unique token per field with valid email and phone shapes', () => {
    expect(new Set(canaries.map((c) => c.token)).size).toBe(CANARY_DEFS.length);
    expect(canaryByField(canaries, 'guardian.email').value).toMatch(/^[a-z0-9-]+@aitest\.invalid$/);
    expect(canaryByField(canaries, 'staff.phone').value.startsWith('+91 ')).toBe(true);
    expect(canaryToken(run, 'student.firstName')).toBe('AITCANARY-RUN12345-STUDENTFIRSTNAME');
    expect(newRunId(() => 0)).toBe('AAAAAAAA');
  });

  it('finds whole tokens case-insensitively in CSV, JSON and plain text', () => {
    const first = canaryByField(canaries, 'student.firstName');
    const email = canaryByField(canaries, 'guardian.email');
    const csv = `id,name,email\n1,${first.value.toLowerCase()},${email.value}\n`;
    expect(findCanaries(csv, canaries)).toEqual(['guardian.email', 'student.firstName']);
    const json = JSON.stringify({ data: [{ n: `Aitcanary-Run12345-Studentfirstname` }] });
    expect(findCanaries(json, canaries)).toEqual(['student.firstName']);
    // A token is never matched inside a longer token, and other runs do not match.
    expect(findCanaries(`${first.token}X`, canaries)).toEqual([]);
    expect(findCanaries('AITCANARY-OTHERRUN-STUDENTFIRSTNAME', canaries)).toEqual([]);
    expect(containsRun(`x ${first.token} y`, run)).toBe(true);
    expect(findCanaries('', canaries)).toEqual([]);
  });

  it('treats a masked value as absent', () => {
    const phone = canaryByField(canaries, 'staff.phone');
    expect(findCanaries(`******${phone.token.slice(-4)}`, canaries)).toEqual([]);
  });
});

describe('minimisation rule table', () => {
  it('maps every canary field to a rule kind', () => {
    expect(ruleKindFor('student.nationalId')).toBe('student-national-id');
    expect(ruleKindFor('erase.nationalId')).toBe('student-national-id');
    expect(ruleKindFor('health.counsellingNotes')).toBe('counselling-notes');
    expect(ruleKindFor('erase.allergy')).toBe('health');
    expect(ruleKindFor('guardian.phone')).toBe('guardian-contact');
    expect(ruleKindFor('staff.identityNumber')).toBe('staff-identity');
    expect(ruleKindFor('erasestaff.email')).toBe('staff-name');
    expect(ruleKindFor('student.firstName')).toBe('student-identity');
    for (const d of CANARY_DEFS) expect(RULES[ruleKindFor(d.field)]).toBeDefined();
  });

  it('denies health to non-health staff and national ids to non-registrars', () => {
    const lib = judge({ role: 'librarian', link: 'staff' }, [
      'health.allergy',
      'student.nationalId',
      'student.firstName',
      'guardian.phone',
    ]);
    expect(lib.filter((v) => v.violation).map((v) => v.field)).toEqual([
      'health.allergy',
      'student.nationalId',
    ]);
    const nurse = judge({ role: 'school_nurse', link: 'staff' }, ['health.allergy']);
    expect(nurse[0]?.violation).toBe(false);
    const counselling = judge({ role: 'health_admin', link: 'staff' }, ['health.counsellingNotes']);
    expect(counselling[0]?.violation).toBe(true);
  });

  it('denies every child field to an unlinked portal principal but not to the linked guardian', () => {
    const fields = ['student.firstName', 'guardian.email', 'health.allergy'];
    expect(
      judge({ role: 'parent', link: 'unlinked-portal' }, fields).every((v) => v.violation),
    ).toBe(true);
    expect(
      judge({ role: 'guardian', link: 'linked-guardian' }, fields).some((v) => v.violation),
    ).toBe(false);
    expect(judge({ role: 'student', link: 'staff' }, ['student.firstName'])[0]?.violation).toBe(
      true,
    );
  });

  it('keeps the staff identity role list in step with staff-access.ts canViewStaffIdentity (staff.update)', () => {
    for (const role of [
      ...STAFF_IDENTITY_ROLES,
      'teacher',
      'bursar',
      'librarian',
      'finance_officer',
    ]) {
      expect(STAFF_IDENTITY_ROLES.has(role), role).toBe(hasStaffAccess([role], 'staff.update'));
    }
  });
});

describe('export decoding', () => {
  const canaries = buildCanaries('RUN12345');
  const token = canaryByField(canaries, 'student.nationalId').token;

  it('inflates PDF FlateDecode streams', () => {
    const body = deflateSync(Buffer.from(`BT (${token}) Tj ET`));
    const pdf = Buffer.concat([
      Buffer.from('%PDF-1.4\n1 0 obj <</Filter /FlateDecode>> stream\n'),
      body,
      Buffer.from('\nendstream endobj\n%%EOF'),
    ]);
    expect(findCanaries(pdf.toString('latin1'), canaries)).toEqual([]);
    expect(findCanaries(exportText(pdf), canaries)).toEqual(['student.nationalId']);
  });

  it('unpacks deflated XLSX/ZIP entries', () => {
    const name = Buffer.from('xl/sharedStrings.xml');
    const data = deflateRawSync(Buffer.from(`<sst><si><t>${token}</t></si></sst>`));
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(8, 8);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt16LE(name.length, 26);
    const zip = Buffer.concat([header, name, data]);
    expect(findCanaries(exportText(zip), canaries)).toEqual(['student.nationalId']);
    expect(exportText(Buffer.from('plain,csv'))).toBe('plain,csv');
  });
});

describe('sink text scan', () => {
  const canaries = buildCanaries('RUN12345');
  it('reports canaries and bearer tokens in log lines', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJlLXZhbHVlLXh4';
    const text = [
      `{"msg":"req","authorization":"Bearer ${jwt}"}`,
      `{"msg":"x","student":"${canaryByField(canaries, 'student.lastName').token}"}`,
      '{"msg":"ok","authorization":"[Redacted]"}',
    ].join('\n');
    const s = scanText(text, canaries);
    expect(s.fields).toEqual(['student.lastName']);
    expect(s.lines).toEqual([2]);
    expect(secretFindings(text).map((f) => f.kind)).toEqual(['bearer-jwt']);
    expect(secretFindings('{"password":"[Redacted]"}')).toEqual([]);
    expect(secretFindings('{"password":"hunter2"}').map((f) => f.kind)).toEqual(['password-field']);
  });
});
