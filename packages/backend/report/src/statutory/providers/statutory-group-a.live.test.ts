/**
 * Statutory PR-A providers against the real migrated schema under RLS
 * (withPgTenant as the app role). Two tenants hold look-alike data; every
 * provider must return only the caller tenant's rows. Also pins: a holiday
 * shows H, the FY window uses the Asia/Kolkata payment date, posted refunds are
 * deducted, PM POSHAN skips holidays.
 */
import { randomUUID } from 'node:crypto';

import { getSharedPgPool, withPgTenant } from '@proctira/database';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import { describe, expect, it } from 'vitest';

import { withStatutoryClient } from '../fetch.js';
import { STATUTORY_REPORTS } from '../registry.js';
import type { StatutoryReportKey, StatutorySchoolScope } from '../types.js';

const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'statutory-group-a.live.test' });
const pool = DATABASE_URL ? getSharedPgPool(DATABASE_URL) : null;
const live = Boolean(DATABASE_URL) && pool !== null;

interface School {
  tenantId: string;
  institutionId: string;
  periodId: string;
  classId: string;
  students: string[];
  staffId: string;
}

async function seedSchool(label: string): Promise<School> {
  const tenantId = randomUUID();
  const areaId = randomUUID();
  const institutionId = randomUUID();
  const periodId = randomUUID();
  const gradeId = randomUUID();
  const classId = randomUUID();
  const structureId = randomUUID();
  const staffId = randomUUID();
  const suffix = tenantId.slice(0, 8);
  const students = [randomUUID(), randomUUID(), randomUUID()];
  await ensurePgTestTenant(pool!, tenantId);
  await withPgTenant(pool!, tenantId, async (c) => {
    await c.query(
      `INSERT INTO geographic_areas (id, tenant_id, name, code, level, parent_id, path, lft, rgt)
       VALUES ($1, $2, 'Root', 'ROOT', 0, NULL, '/', 1, 2)`,
      [areaId, tenantId],
    );
    await c.query(
      `INSERT INTO institutions (id, tenant_id, name, code, area_id, type, sector, ownership, status, custom_data)
       VALUES ($1, $2, $3, $4, $5, 'SCHOOL', 'PRIVATE', 'PRIVATE', 'active', $6::jsonb)`,
      [
        institutionId,
        tenantId,
        `${label} School`,
        `UD-${suffix}`,
        areaId,
        JSON.stringify({ pmPoshanEligibleGradeCodes: [`G8-${suffix}`], medium: 'English' }),
      ],
    );
    await c.query(
      `INSERT INTO academic_periods (id, tenant_id, name, code, start_date, end_date, status)
       VALUES ($1, $2, 'AY 2026-27', $3, '2026-04-01', '2027-03-31', 'active')`,
      [periodId, tenantId, `AY-${suffix}`],
    );
    await c.query(
      `INSERT INTO grades (id, tenant_id, name, code, "order") VALUES ($1, $2, 'Grade 8', $3, 8)`,
      [gradeId, tenantId, `G8-${suffix}`],
    );
    await c.query(
      `INSERT INTO classes (id, tenant_id, institution_id, grade_id, academic_period_id, name, capacity)
       VALUES ($1, $2, $3, $4, $5, '8-A', 40)`,
      [classId, tenantId, institutionId, gradeId, periodId],
    );
    for (const [i, id] of students.entries()) {
      await c.query(
        `INSERT INTO students (id, tenant_id, first_name, last_name, date_of_birth, gender, custom_data)
         VALUES ($1, $2, $3, 'Student', '2012-01-01', $4, $5::jsonb)`,
        [
          id,
          tenantId,
          `${label}${i}`,
          i === 1 ? 'male' : 'female',
          JSON.stringify({ category: i === 0 ? 'SC' : 'General', rollNumber: String(i + 1) }),
        ],
      );
      await c.query(
        `INSERT INTO enrollments (id, tenant_id, student_id, institution_id, grade_id, class_id, academic_period_id, status, enrolled_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'ENROLLED', '2026-04-06')`,
        [randomUUID(), tenantId, id, institutionId, gradeId, classId, periodId],
      );
    }
    const marks: Array<[number, string, string]> = [
      [0, '2026-11-02', 'PRESENT'],
      [1, '2026-11-02', 'ABSENT'],
      [2, '2026-11-02', 'EARLY_DEPARTURE'],
      [0, '2026-11-03', 'PRESENT'], // holiday
      [0, '2026-11-04', 'LATE'],
      [1, '2026-11-04', 'PRESENT'],
    ];
    for (const [i, date, status] of marks) {
      await c.query(
        `INSERT INTO student_attendance (id, tenant_id, student_id, institution_id, class_id, academic_period_id, date, status, recorded_by, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::date, $8, $9, now())`,
        [
          randomUUID(),
          tenantId,
          students[i],
          institutionId,
          classId,
          periodId,
          date,
          status,
          randomUUID(),
        ],
      );
    }
    await c.query(
      `INSERT INTO academic_calendar_events (id, tenant_id, academic_period_id, institution_id, kind, name, start_date, end_date)
       VALUES ($1, $2, $3, NULL, 'holiday', 'Holiday', '2026-11-03', '2026-11-03')`,
      [randomUUID(), tenantId, periodId],
    );
    // Fees: structure 10,000 (tuition 6,000 + transport 4,000).
    await c.query(
      `INSERT INTO fee_structures (id, tenant_id, institution_id, academic_period_id, grade_id, category, code, name, amount_cents)
       VALUES ($1, $2, $3, $4, $5, 'annual', $6, 'Grade 8 annual', 1000000)`,
      [structureId, tenantId, institutionId, periodId, gradeId, `FS-${suffix}`],
    );
    for (const [name, cents] of [
      ['Tuition fee', 600_000],
      ['Transport', 400_000],
    ] as const) {
      await c.query(
        `INSERT INTO fee_structure_components (id, tenant_id, structure_id, name, amount_cents) VALUES ($1, $2, $3, $4, $5)`,
        [randomUUID(), tenantId, structureId, name, cents],
      );
    }
    const invoiceId = randomUUID();
    await c.query(
      `INSERT INTO parent_fee_invoices (id, tenant_id, student_id, title, amount_cents, structure_id)
       VALUES ($1, $2, $3, 'Grade 8 annual', 1000000, $4)`,
      [invoiceId, tenantId, students[0], structureId],
    );
    // 2026-03-31 23:30 IST is FY 2025-26; 2026-03-31 20:00 UTC = 2026-04-01 01:30 IST is FY 2026-27.
    for (const [cents, paidAt] of [
      [100_000, '2026-03-31T18:00:00Z'],
      [300_000, '2026-03-31T20:00:00Z'],
      [200_000, '2026-12-01T05:00:00Z'],
      [50_000, '2027-04-01T05:00:00Z'],
    ] as const) {
      await c.query(
        `INSERT INTO parent_fee_payments (id, invoice_id, tenant_id, payer_user_id, amount_cents, method, status, paid_at)
         VALUES ($1, $2, $3, 'payer', $4, 'cash', 'succeeded', $5::timestamptz)`,
        [randomUUID(), invoiceId, tenantId, cents, paidAt],
      );
    }
    await c.query(
      `INSERT INTO parent_fee_payments (id, invoice_id, tenant_id, payer_user_id, amount_cents, method, status, paid_at)
       VALUES ($1, $2, $3, 'payer', 999999, 'upi', 'failed', '2026-06-01T05:00:00Z')`,
      [randomUUID(), invoiceId, tenantId],
    );
    // A posted refund must tie to a balanced fee ledger journal (fee_adjustment_journal_tie).
    const journalId = randomUUID();
    for (const [account, side] of [
      ['fee_revenue', 'debit'],
      ['cash', 'credit'],
    ] as const) {
      await c.query(
        `INSERT INTO fee_ledger_entries (id, tenant_id, journal_id, invoice_id, account, side, amount_cents, currency, posted_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, 50000, 'INR', now(), now())`,
        [randomUUID(), tenantId, journalId, invoiceId, account, side],
      );
    }
    await c.query(
      `INSERT INTO fee_refunds (id, tenant_id, invoice_id, amount_cents, reason, status, journal_id, created_at)
       VALUES ($1, $2, $3, 50000, 'overpaid', 'posted', $4, '2026-12-05T05:00:00Z')`,
      [randomUUID(), tenantId, invoiceId, journalId],
    );
    await c.query(
      `INSERT INTO staff (id, tenant_id, first_name, last_name, date_of_birth, identity_number, custom_data)
       VALUES ($1, $2, 'Priya', $3, '1980-02-01', $4, $5::jsonb)`,
      [
        staffId,
        tenantId,
        label,
        `ID-${suffix}`,
        JSON.stringify({ gender: 'female', __profile: { position: 'TGT', status: 'ACTIVE' } }),
      ],
    );
    await c.query(
      `INSERT INTO staff_assignments (id, tenant_id, staff_id, institution_id, role, allocation_percentage, start_date, status)
       VALUES ($1, $2, $3, $4, 'Teacher', 100, '2026-04-01', 'ACTIVE')`,
      [randomUUID(), tenantId, staffId, institutionId],
    );
  });
  return { tenantId, institutionId, periodId, classId, students, staffId };
}

/** The provider load alone (no precheck): proves the SQL stays inside `schools`. */
async function loadOnly(
  key: StatutoryReportKey,
  school: School,
  filters: Record<string, unknown>,
  schools: StatutorySchoolScope,
) {
  return withStatutoryClient(school.tenantId, key, (c) =>
    STATUTORY_REPORTS[key].load(c, school.tenantId, filters, {
      timeZone: 'Asia/Kolkata',
      schools,
    }),
  );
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
  return loadOnly(key, school, filters, schools);
}

/** A second school in `a`'s tenant with its own class and one student enrolled only there. */
async function seedSecondSchool(a: School) {
  const institutionId = randomUUID();
  const gradeId = randomUUID();
  const classId = randomUUID();
  const studentId = randomUUID();
  const suffix = institutionId.slice(0, 8);
  await withPgTenant(pool!, a.tenantId, async (c) => {
    await c.query(
      `INSERT INTO institutions (id, tenant_id, name, code, area_id, type, sector, ownership, status, custom_data)
       SELECT $1, tenant_id, 'Second School', $3, area_id, 'SCHOOL', 'PRIVATE', 'PRIVATE', 'active', custom_data
         FROM institutions WHERE tenant_id = $2 AND id = $4`,
      [institutionId, a.tenantId, `SS-${suffix}`, a.institutionId],
    );
    await c.query(
      `INSERT INTO grades (id, tenant_id, name, code, "order") VALUES ($1, $2, 'Grade 7', $3, 7)`,
      [gradeId, a.tenantId, `G7-${suffix}`],
    );
    await c.query(
      `INSERT INTO classes (id, tenant_id, institution_id, grade_id, academic_period_id, name, capacity)
       VALUES ($1, $2, $3, $4, $5, '7-A', 40)`,
      [classId, a.tenantId, institutionId, gradeId, a.periodId],
    );
    await c.query(
      `INSERT INTO students (id, tenant_id, first_name, last_name, date_of_birth, gender, custom_data)
       VALUES ($1, $2, 'Second', 'Student', '2013-01-01', 'female', '{}'::jsonb)`,
      [studentId, a.tenantId],
    );
    await c.query(
      `INSERT INTO enrollments (id, tenant_id, student_id, institution_id, grade_id, class_id, academic_period_id, status, enrolled_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'ENROLLED', '2026-04-06')`,
      [randomUUID(), a.tenantId, studentId, institutionId, gradeId, classId, a.periodId],
    );
  });
  return { institutionId, classId, studentId };
}

describe('statutory Group A providers (live Postgres, RLS)', () => {
  it.skipIf(!live)('attendance register: tenant rows only, H on holidays, ED as 0.5', async () => {
    const a = await seedSchool('Alpha');
    const b = await seedSchool('Beta');
    const out = await load('attendance_register_monthly', a, {
      classId: a.classId,
      month: '2026-11',
    });
    const rows = out.sheets[0]!.table.rows;
    expect(rows.map((r) => r['studentName'])).toEqual([
      'Alpha0 Student',
      'Alpha1 Student',
      'Alpha2 Student',
    ]);
    expect(rows[0]).toMatchObject({
      d02: 'P',
      d03: 'H',
      d04: 'L',
      present: 2,
      daysMarked: 2,
      attendancePct: 100,
    });
    expect(rows[2]).toMatchObject({ d02: 'ED', present: 0.5, daysMarked: 1, attendancePct: 50 });
    // Tenant A cannot read tenant B's class.
    await expect(
      load('attendance_register_monthly', a, { classId: b.classId, month: '2026-11' }),
    ).rejects.toThrow(/not found/);
  });

  it.skipIf(!live)(
    'tuition certificate: FY by IST date, refunds deducted, tenant rows only',
    async () => {
      const a = await seedSchool('Alpha');
      await seedSchool('Beta');
      const out = await load('tuition_fee_certificate', a, {
        financialYear: '2026-27',
        institutionId: a.institutionId,
      });
      expect(out.sheets[0]!.table.rows).toEqual([
        expect.objectContaining({
          studentId: a.students[0],
          // (3,000 + 2,000 - 500 refund) x 0.6 = 2,700
          tuitionPaidRupees: 2700,
          receiptsCounted: 2,
          componentsCounted: 'Tuition fee',
        }),
      ]);
      const prior = await load('tuition_fee_certificate', a, {
        financialYear: '2025-26',
        studentId: a.students[0],
      });
      expect(prior.sheets[0]!.table.rows[0]).toMatchObject({ tuitionPaidRupees: 600 });
    },
  );

  it.skipIf(!live)(
    'tuition certificate by student: school and class from the FY enrollment; other tenant ids give nothing',
    async () => {
      const a = await seedSchool('Alpha');
      const b = await seedSchool('Beta');
      // The student moves to a second school of the same tenant for 2027-28.
      const annexId = randomUUID();
      await withPgTenant(pool!, a.tenantId, async (c) => {
        const suffix = annexId.slice(0, 8);
        const periodId = randomUUID();
        const gradeId = randomUUID();
        const classId = randomUUID();
        await c.query(
          `INSERT INTO institutions (id, tenant_id, name, code, area_id, type, sector, ownership, status, custom_data)
           SELECT $1, tenant_id, 'Alpha Annex', $3, area_id, 'SCHOOL', 'PRIVATE', 'PRIVATE', 'active', '{"udise":"07049999999"}'::jsonb
             FROM institutions WHERE tenant_id = $2 AND id = $4`,
          [annexId, a.tenantId, `AN-${suffix}`, a.institutionId],
        );
        await c.query(
          `INSERT INTO academic_periods (id, tenant_id, name, code, start_date, end_date, status)
           VALUES ($1, $2, 'AY 2027-28', $3, '2027-04-01', '2028-03-31', 'active')`,
          [periodId, a.tenantId, `AY-${suffix}`],
        );
        await c.query(
          `INSERT INTO grades (id, tenant_id, name, code, "order") VALUES ($1, $2, 'Grade 9', $3, 9)`,
          [gradeId, a.tenantId, `G9-${suffix}`],
        );
        await c.query(
          `INSERT INTO classes (id, tenant_id, institution_id, grade_id, academic_period_id, name, capacity)
           VALUES ($1, $2, $3, $4, $5, '9-A', 40)`,
          [classId, a.tenantId, annexId, gradeId, periodId],
        );
        await c.query(
          `INSERT INTO enrollments (id, tenant_id, student_id, institution_id, grade_id, class_id, academic_period_id, status, enrolled_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'ENROLLED', '2027-04-05')`,
          [randomUUID(), a.tenantId, a.students[0], annexId, gradeId, classId, periodId],
        );
      });
      const fy2627 = await load('tuition_fee_certificate', a, {
        financialYear: '2026-27',
        studentId: a.students[0],
      });
      const expectedSchool = expect.stringMatching(/^Alpha School \(UDISE code UD-[0-9a-f]{8}\)$/);
      expect(fy2627.sheets[0]!.table.rows).toEqual([
        expect.objectContaining({ class: 'Grade 8 / 8-A', school: expectedSchool }),
      ]);
      expect(fy2627.pdfPages![0]!.facts).toContainEqual(['School', expectedSchool]);
      expect(fy2627.pdfPages![0]!.paragraphs[0]).toMatch(/paid to Alpha School \(UDISE code /);
      const fy2728 = await load('tuition_fee_certificate', a, {
        financialYear: '2027-28',
        studentId: a.students[0],
      });
      expect(fy2728.sheets[0]!.table.rows).toEqual([
        expect.objectContaining({
          class: 'Grade 9 / 9-A',
          school: 'Alpha Annex (UDISE code 07049999999)',
          tuitionPaidRupees: 300, // 500 paid on 2027-04-01 IST x 0.6
        }),
      ]);
      // Tenant B's student id from tenant A: no row, no other-tenant school.
      const other = await load('tuition_fee_certificate', a, {
        financialYear: '2026-27',
        studentId: b.students[0],
      });
      expect(other.sheets[0]!.table.rows).toEqual([]);
      expect(other.pdfPages).toEqual([]);
    },
  );

  it.skipIf(!live)('UDISE+ workbook: enrolment and staff of the tenant only', async () => {
    const a = await seedSchool('Alpha');
    const b = await seedSchool('Beta');
    const out = await load('udise_plus_dcf', a, {
      institutionId: a.institutionId,
      academicPeriodId: a.periodId,
    });
    const enrolment = out.sheets.find((s) => s.name === '4 Enrolment summary')!.table.rows;
    expect(enrolment).toEqual([
      {
        class: 'Grade 8',
        category: 'General',
        boys: 1,
        girls: 1,
        transgender: 0,
        genderNotRecorded: 0,
        cwsn: 0,
        total: 2,
      },
      {
        class: 'Grade 8',
        category: 'SC',
        boys: 0,
        girls: 1,
        transgender: 0,
        genderNotRecorded: 0,
        cwsn: 0,
        total: 1,
      },
    ]);
    const teachers = out.sheets.find((s) => s.name === '3.3 Teaching staff')!.table.rows;
    expect(teachers).toEqual([expect.objectContaining({ name: 'PRIYA ALPHA', gender: 'Female' })]);
    await expect(
      load('udise_plus_dcf', a, { institutionId: b.institutionId, academicPeriodId: a.periodId }),
    ).rejects.toThrow(/not found/);
  });

  it.skipIf(!live)('PM POSHAN: school days exclude holidays; tenant rows only', async () => {
    const a = await seedSchool('Alpha');
    const b = await seedSchool('Beta');
    const out = await load('pm_poshan_meal_counts', a, {
      institutionId: a.institutionId,
      month: '2026-11',
    });
    expect(out.sheets[0]!.table.rows).toEqual([
      {
        date: '2026-11-02',
        class: 'Grade 8 / 8-A',
        stage: 'Upper Primary',
        enrolled: 3,
        present: 2,
        marked: 3,
      },
      {
        date: '2026-11-04',
        class: 'Grade 8 / 8-A',
        stage: 'Upper Primary',
        enrolled: 3,
        present: 2,
        marked: 2,
      },
    ]);
    await expect(
      load('pm_poshan_meal_counts', a, { institutionId: b.institutionId, month: '2026-11' }),
    ).rejects.toThrow(/not found/);
  });
  it.skipIf(!live)(
    'school scope (PR-A review S-1): a school-bound caller cannot reach another school of the tenant',
    async () => {
      const a = await seedSchool('Alpha');
      const second = await seedSecondSchool(a);
      const onlyA = [a.institutionId];
      const notFound = /not found/;
      await expect(
        load(
          'attendance_register_monthly',
          a,
          { classId: second.classId, month: '2026-11' },
          onlyA,
        ),
      ).rejects.toThrow(notFound);
      await expect(
        load(
          'udise_plus_dcf',
          a,
          { institutionId: second.institutionId, academicPeriodId: a.periodId },
          onlyA,
        ),
      ).rejects.toThrow(notFound);
      await expect(
        load(
          'pm_poshan_meal_counts',
          a,
          { institutionId: second.institutionId, month: '2026-11' },
          onlyA,
        ),
      ).rejects.toThrow(notFound);
      for (const scope of [
        { institutionId: second.institutionId },
        { classId: second.classId },
        { studentId: second.studentId },
      ]) {
        await expect(
          load('tuition_fee_certificate', a, { financialYear: '2026-27', ...scope }, onlyA),
        ).rejects.toThrow(notFound);
      }
      // The caller's own school still works on the same path.
      const own = await load(
        'tuition_fee_certificate',
        a,
        { financialYear: '2026-27', studentId: a.students[0] },
        onlyA,
      );
      expect(own.sheets[0]!.table.rows).toHaveLength(1);
      // Without the precheck the provider SQL still stays inside the scope.
      const onlySecond = [second.institutionId];
      for (const scope of [{ classId: a.classId }, { studentId: a.students[0] }]) {
        const out = await loadOnly(
          'tuition_fee_certificate',
          a,
          { financialYear: '2026-27', ...scope },
          onlySecond,
        );
        expect(out.sheets[0]!.table.rows).toEqual([]);
      }
      await expect(
        loadOnly(
          'attendance_register_monthly',
          a,
          { classId: a.classId, month: '2026-11' },
          onlySecond,
        ),
      ).rejects.toThrow(notFound);
      // An unrestricted caller (board or tenant admin) reaches the second school.
      const udise = await load('udise_plus_dcf', a, {
        institutionId: second.institutionId,
        academicPeriodId: a.periodId,
      });
      expect(udise.sheets.length).toBeGreaterThan(0);
    },
  );
});
