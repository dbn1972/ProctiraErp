/**
 * AIT-T06-003 live Postgres proof (runtime role proctira_app): a grade-level bulk invoice
 * for a fee structure that names an academic period bills only the students ENROLLED in
 * that period. Before the fix listStudentIdsForScope filtered by class/grade only, and a
 * rollover leaves promoted students' previous-year enrolments ENROLLED, so the grade's
 * students of every year were invoiced. Skips without DATABASE_URL.
 */
import { randomUUID } from 'node:crypto';
import { withPgTenant } from '@proctira/database';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import { describe, expect, it } from 'vitest';
import { FeesService } from './fees-service.js';
import { SandboxPaymentAdapter } from './payment-adapter.js';
import { getSharedFeesPool, PgFeesRepository } from './pg-fees-repository.js';

const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'bulk-invoice-period-scope.live.test' });
const pool = getSharedFeesPool();
const live = Boolean(DATABASE_URL) && pool !== null;

/** Two academic years, one grade, a section per year; `perYear` students enrolled in each. */
async function seedTwoYears(tenantId: string, perYear: [number, number]) {
  const suffix = tenantId.slice(0, 8);
  const ids = {
    area: randomUUID(),
    institution: randomUUID(),
    grade: randomUUID(),
    periods: [randomUUID(), randomUUID()] as const,
    classes: [randomUUID(), randomUUID()] as const,
  };
  await withPgTenant(pool!, tenantId, async (client) => {
    await client.query(
      `INSERT INTO geographic_areas (id, tenant_id, name, code, level, parent_id, path, lft, rgt)
       VALUES ($1, $2, 'Root', $3, 0, NULL, '/', 1, 2)`,
      [ids.area, tenantId, `ROOT-${suffix}`],
    );
    await client.query(
      `INSERT INTO institutions (id, tenant_id, name, code, area_id, type, sector, ownership, status)
       VALUES ($1, $2, 'Scope School', $3, $4, 'SCHOOL', 'PUBLIC', 'GOVERNMENT', 'active')`,
      [ids.institution, tenantId, `SCH-${suffix}`, ids.area],
    );
    await client.query(
      `INSERT INTO grades (id, tenant_id, name, code, "order") VALUES ($1, $2, 'Grade 6', $3, 6)`,
      [ids.grade, tenantId, `G6-${suffix}`],
    );
    const years = [
      ['AY 2026-27', '2026-04-01', '2027-03-31'],
      ['AY 2027-28', '2027-04-01', '2028-03-31'],
    ] as const;
    for (const [i, [name, start, end]] of years.entries()) {
      await client.query(
        `INSERT INTO academic_periods (id, tenant_id, name, code, start_date, end_date, status)
         VALUES ($1, $2, $3, $4, $5::date, $6::date, 'active')`,
        [ids.periods[i], tenantId, name, `AY${i}-${suffix}`, start, end],
      );
      await client.query(
        `INSERT INTO classes (id, tenant_id, institution_id, grade_id, academic_period_id, name, capacity)
         VALUES ($1, $2, $3, $4, $5, '6-A', 40)`,
        [ids.classes[i], tenantId, ids.institution, ids.grade, ids.periods[i]],
      );
      for (let n = 0; n < perYear[i]!; n += 1) {
        const studentId = randomUUID();
        await client.query(
          `INSERT INTO students (id, tenant_id, first_name, last_name, date_of_birth, gender)
           VALUES ($1, $2, 'Scope', 'Student', '2015-01-01', 'female')`,
          [studentId, tenantId],
        );
        await client.query(
          `INSERT INTO enrollments
             (id, tenant_id, student_id, institution_id, grade_id, class_id, academic_period_id, status, enrolled_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'ENROLLED', $8::date)`,
          [
            randomUUID(),
            tenantId,
            studentId,
            ids.institution,
            ids.grade,
            ids.classes[i],
            ids.periods[i],
            start,
          ],
        );
      }
    }
  });
  return ids;
}

describe.skipIf(!live)('AIT-T06-003 bulk invoice roster uses the structure year (live)', () => {
  it('a grade-level structure of one year previews and bills only that year', async () => {
    const tenantId = randomUUID();
    await ensurePgTestTenant(pool!, tenantId);
    const ids = await seedTwoYears(tenantId, [3, 2]);
    const service = new FeesService(new PgFeesRepository(pool!), new SandboxPaymentAdapter());
    const structure = await service.createFeeStructure(tenantId, 'staff-1', {
      name: 'Tuition 2027-28',
      category: 'tuition',
      amountCents: 250_000,
      academicPeriodId: ids.periods[1],
      gradeId: ids.grade,
    });
    const preview = await service.previewBulkInvoice(tenantId, {
      structureId: structure.id,
      gradeId: ids.grade,
    });
    expect(preview).toMatchObject({ studentCount: 2, toCreateCount: 2, totalAmountCents: 500_000 });
    const res = await service.bulkInvoiceClass(tenantId, 'staff-1', {
      structureId: structure.id,
      gradeId: ids.grade,
    });
    expect(res.created).toHaveLength(2);
  });

  it('a structure without an academic period keeps the grade-wide roster', async () => {
    const tenantId = randomUUID();
    await ensurePgTestTenant(pool!, tenantId);
    const ids = await seedTwoYears(tenantId, [3, 2]);
    const service = new FeesService(new PgFeesRepository(pool!), new SandboxPaymentAdapter());
    const structure = await service.createFeeStructure(tenantId, 'staff-1', {
      name: 'Tuition any year',
      category: 'tuition',
      amountCents: 100_000,
      gradeId: ids.grade,
    });
    const preview = await service.previewBulkInvoice(tenantId, {
      structureId: structure.id,
      gradeId: ids.grade,
    });
    expect(preview.studentCount).toBe(5);
  });
});
