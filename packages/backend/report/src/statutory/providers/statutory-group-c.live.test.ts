/**
 * Statutory PR-C8: APAAR template, RTE claim and NSP verification providers
 * against the real migrated schema under RLS (withPgTenant as the app role).
 * Two tenants hold look-alike schools; each export returns only the caller
 * tenant's rows. Also pins: the seeded Aadhaar number and family income in
 * custom_data / financial_info never appear, the APAAR consent is the current
 * version, the RTE claim refuses an unconfigured school and counts day-level
 * marks with holidays excluded, and the NSP list skips draft and rejected
 * applications.
 */
import { randomUUID } from 'node:crypto';
import { getSharedPgPool, withPgTenant } from '@proctira/database';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import { describe, expect, it } from 'vitest';

import { withStatutoryClient } from '../fetch.js';
import { STATUTORY_REPORTS } from '../registry.js';
import type { StatutoryReportKey, StatutorySchoolScope } from '../types.js';

const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'statutory-group-c.live.test' });
const pool = DATABASE_URL ? getSharedPgPool(DATABASE_URL) : null;
const live = Boolean(DATABASE_URL) && pool !== null;

const AADHAAR = '987654321098';
const INCOME = 123457;

interface School {
  tenantId: string;
  institutionId: string;
  unconfiguredId: string;
  periodId: string;
  programId: string;
  students: Record<'apaar' | 'rte' | 'plain', string>;
}

async function seedSchool(label: string): Promise<School> {
  const tenantId = randomUUID();
  const areaId = randomUUID();
  const institutionId = randomUUID();
  const unconfiguredId = randomUUID();
  const periodId = randomUUID();
  const gradeId = randomUUID();
  const classId = randomUUID();
  const programId = randomUUID();
  const suffix = tenantId.slice(0, 8);
  const students = { apaar: randomUUID(), rte: randomUUID(), plain: randomUUID() };
  await ensurePgTestTenant(pool!, tenantId);
  await withPgTenant(pool!, tenantId, async (c) => {
    await c.query(
      `INSERT INTO geographic_areas (id, tenant_id, name, code, level, parent_id, path, lft, rgt)
       VALUES ($1, $2, 'Root', 'ROOT', 0, NULL, '/', 1, 2)`,
      [areaId, tenantId],
    );
    for (const [id, code, custom] of [
      [institutionId, `RTE-${suffix}`, { rteReimbursementPerChildCents: 1_000_000 }],
      [unconfiguredId, `NORTE-${suffix}`, {}],
    ] as const) {
      await c.query(
        `INSERT INTO institutions (id, tenant_id, name, code, area_id, type, sector, ownership, status, custom_data)
         VALUES ($1, $2, $3, $4, $5, 'SCHOOL', 'PRIVATE', 'PRIVATE', 'active', $6::jsonb)`,
        [id, tenantId, `${label} ${code}`, code, areaId, JSON.stringify(custom)],
      );
    }
    await c.query(
      `INSERT INTO academic_periods (id, tenant_id, name, code, start_date, end_date, status)
       VALUES ($1, $2, 'AY 2026-27', $3, '2026-04-01', '2027-03-31', 'active')`,
      [periodId, tenantId, `AY-${suffix}`],
    );
    await c.query(
      `INSERT INTO grades (id, tenant_id, name, code, "order") VALUES ($1, $2, 'Class 1', 'C1', 1)`,
      [gradeId, tenantId],
    );
    await c.query(
      `INSERT INTO classes (id, tenant_id, institution_id, grade_id, academic_period_id, name, capacity)
       VALUES ($1, $2, $3, $4, $5, '1-A', 40)`,
      [classId, tenantId, institutionId, gradeId, periodId],
    );
    const custom: Record<keyof typeof students, Record<string, unknown>> = {
      apaar: {
        pen: `PEN-${label}`,
        apaarId: '123456789012',
        motherName: 'Mother',
        fatherName: 'Father',
        aadhaar: AADHAAR,
      },
      rte: { rteQuota: true, admissionNo: `RTE-${label}`, aadhaar: AADHAAR },
      plain: { rteQuota: 'no', nspApplicationId: `NSP-${label}` },
    };
    for (const [key, id] of Object.entries(students) as Array<[keyof typeof students, string]>) {
      await c.query(
        `INSERT INTO students (id, tenant_id, first_name, last_name, date_of_birth, gender, national_id, custom_data)
         VALUES ($1, $2, $3, $4, '2019-05-04', 'female', $5, $6::jsonb)`,
        [id, tenantId, label, key, `NID-${label}-${key}`, JSON.stringify(custom[key])],
      );
      await c.query(
        `INSERT INTO enrollments (id, tenant_id, student_id, institution_id, grade_id, class_id, academic_period_id, status, enrolled_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'ENROLLED', '2026-04-01')`,
        [randomUUID(), tenantId, id, institutionId, gradeId, classId, periodId],
      );
    }
    // APAAR consent: an approved version superseded by a denied one (current), for `apaar`;
    // an approved one for `plain`. Unrelated consent types are ignored.
    const chain = randomUUID();
    const first = randomUUID();
    for (const [id, studentId, status, version, supersedes, validTo, chainId, type, title] of [
      [
        first,
        students.apaar,
        'approved',
        1,
        null,
        '2026-06-01',
        chain,
        'data_sharing',
        'APAAR ID consent',
      ],
      [
        randomUUID(),
        students.apaar,
        'denied',
        2,
        first,
        null,
        chain,
        'data_sharing',
        'APAAR ID consent',
      ],
      [
        randomUUID(),
        students.plain,
        'approved',
        1,
        null,
        null,
        randomUUID(),
        'other',
        'Consent for APAAR',
      ],
      [
        randomUUID(),
        students.rte,
        'approved',
        1,
        null,
        null,
        randomUUID(),
        'photo_media',
        'APAAR photo',
      ],
    ] as const) {
      await c.query(
        `INSERT INTO parent_consents (id, tenant_id, student_id, parent_user_id, consent_type, title, status,
                                      consent_version, consent_chain_id, version, supersedes_id, valid_from, valid_to)
         VALUES ($1, $2, $3, 'parent-1', $4, $5, $6, 'v1', $7, $8, $9, '2026-05-01', $10::timestamptz)`,
        [id, tenantId, studentId, type, title, status, chainId, version, supersedes, validTo],
      );
    }
    // Attendance for the RTE child: 3 marks, one on a holiday.
    await c.query(
      `INSERT INTO academic_calendar_events (id, tenant_id, academic_period_id, institution_id, kind, name, start_date, end_date)
       VALUES ($1, $2, $3, NULL, 'holiday', 'Holiday', '2026-08-15', '2026-08-15')`,
      [randomUUID(), tenantId, periodId],
    );
    for (const [day, status] of [
      ['2026-08-14', 'PRESENT'],
      ['2026-08-15', 'PRESENT'],
      ['2026-08-17', 'EARLY_DEPARTURE'],
    ] as const) {
      await c.query(
        `INSERT INTO student_attendance (id, tenant_id, student_id, institution_id, class_id, academic_period_id, date, status, recorded_by, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::date, $8, $9, now())`,
        [
          randomUUID(),
          tenantId,
          students.rte,
          institutionId,
          classId,
          periodId,
          day,
          status,
          randomUUID(),
        ],
      );
    }
    // NSP: one program, applications in listed and unlisted statuses.
    await c.query(
      `INSERT INTO scholarship_programs (id, tenant_id, name, application_start_date, application_end_date,
                                         total_slots, amount_per_recipient, amount_per_recipient_cents, currency, status)
       VALUES ($1, $2, $3, '2026-06-01', '2026-10-31', 10, 1000, 100000, 'INR', 'open')`,
      [programId, tenantId, `${label} Pre-Matric`],
    );
    for (const [studentId, status, nsp] of [
      [students.apaar, 'submitted', `DL-${label}-1`],
      [students.plain, 'approved', null],
      [students.rte, 'rejected', `DL-${label}-3`],
    ] as const) {
      await c.query(
        `INSERT INTO scholarship_applications (id, tenant_id, program_id, applicant_id, institution_id, status, financial_info)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
        [
          randomUUID(),
          tenantId,
          programId,
          studentId,
          institutionId,
          status,
          JSON.stringify({ familyIncome: INCOME, ...(nsp ? { nspApplicationId: nsp } : {}) }),
        ],
      );
    }
  });
  return { tenantId, institutionId, unconfiguredId, periodId, programId, students };
}

async function load(
  key: StatutoryReportKey,
  school: School,
  filters: Record<string, unknown>,
  schools: StatutorySchoolScope = null,
) {
  const def = STATUTORY_REPORTS[key];
  def.validate(filters);
  await withStatutoryClient(school.tenantId, key, (c) =>
    def.precheck(c, school.tenantId, filters, schools),
  );
  return withStatutoryClient(school.tenantId, key, (c) =>
    def.load(c, school.tenantId, filters, { timeZone: 'Asia/Kolkata', schools }),
  );
}

function noLeak(out: unknown, other: string): void {
  const dump = JSON.stringify(out);
  expect(dump).not.toContain(AADHAAR);
  expect(dump).not.toContain(String(INCOME));
  expect(dump).not.toMatch(/NID-/);
  expect(dump).not.toContain(other);
}

describe('statutory Group C providers (live Postgres, RLS)', () => {
  it.skipIf(!live)('APAAR template: own tenant, current consent, no Aadhaar', async () => {
    const a = await seedSchool('Alpha');
    const b = await seedSchool('Beta');
    const filters = { institutionId: a.institutionId, academicPeriodId: a.periodId };
    const out = await load('apaar_id_template', a, filters);
    const rows = out.sheets[0]!.table.rows;
    expect(rows.map((r) => [r['studentName'], r['consent']])).toEqual([
      ['Alpha apaar', 'Refused'],
      ['Alpha plain', 'Given'],
      ['Alpha rte', 'consent not recorded'],
    ]);
    expect(rows[0]).toMatchObject({ pen: 'PEN-Alpha', apaarId: '123456789012', aadhaarNumber: '' });
    noLeak(out, 'Beta');
    await expect(
      load('apaar_id_template', a, {
        institutionId: b.institutionId,
        academicPeriodId: b.periodId,
      }),
    ).rejects.toThrow(/not found/);
  });

  it.skipIf(!live)(
    'RTE claim: quota children, holiday excluded, unconfigured refused',
    async () => {
      const a = await seedSchool('Gamma');
      await seedSchool('Delta');
      const out = await load('rte_reimbursement_claim', a, {
        institutionId: a.institutionId,
        academicPeriodId: a.periodId,
      });
      expect(out.sheets[0]!.table.rows).toEqual([
        expect.objectContaining({
          admissionNo: 'RTE-Gamma',
          studentName: 'Gamma rte',
          daysPresent: 1.5,
          daysMarked: 2,
          attendancePct: 75,
          claimRupees: '10000.00',
        }),
      ]);
      noLeak(out, 'Delta');
      await expect(
        load('rte_reimbursement_claim', a, {
          institutionId: a.unconfiguredId,
          academicPeriodId: a.periodId,
        }),
      ).rejects.toThrow(/RTE per-child reimbursement rate not configured/);
      await expect(
        load(
          'rte_reimbursement_claim',
          a,
          { institutionId: a.institutionId, academicPeriodId: a.periodId },
          [a.unconfiguredId],
        ),
      ).rejects.toThrow(/not found/);
    },
  );

  it.skipIf(!live)(
    'NSP list: listed statuses, NSP id fallback, no income, own tenant',
    async () => {
      const a = await seedSchool('Epsilon');
      const b = await seedSchool('Zeta');
      const out = await load('nsp_verification_list', a, { programId: a.programId });
      expect(
        out.sheets[0]!.table.rows.map((r) => [
          r['studentName'],
          r['nspApplicationId'],
          r['status'],
        ]),
      ).toEqual([
        ['Epsilon apaar', 'DL-Epsilon-1', 'Submitted'],
        ['Epsilon plain', 'NSP-Epsilon', 'Approved'],
      ]);
      noLeak(out, 'Zeta');
      await expect(load('nsp_verification_list', a, { programId: b.programId })).rejects.toThrow(
        /not found/,
      );
      // A school-bound caller of another school sees no application.
      const scoped = await load('nsp_verification_list', a, { programId: a.programId }, [
        a.unconfiguredId,
      ]);
      expect(scoped.sheets[0]!.table.rows).toEqual([]);
    },
  );
});
