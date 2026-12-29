/**
 * Statutory PR-CBSE: CBSE registration / LOC providers against the real
 * migrated schema under RLS (withPgTenant as the app role). Two tenants hold
 * look-alike CBSE schools; each export returns only the caller tenant's
 * candidates. Also pins: a Class 8 student (and one moved from Class 9 to 8) is
 * never exported, the class level comes from the grade name, the seeded
 * national id never appears, and a non-CBSE school is refused.
 */
import { randomUUID } from 'node:crypto';
import { getSharedPgPool, withPgTenant } from '@proctira/database';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import { describe, expect, it } from 'vitest';
import { withStatutoryClient } from '../fetch.js';
import { STATUTORY_REPORTS } from '../registry.js';
import type { StatutoryReportKey, StatutorySchoolScope } from '../types.js';

const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'cbse-candidates.live.test' });
const pool = DATABASE_URL ? getSharedPgPool(DATABASE_URL) : null;
const live = Boolean(DATABASE_URL) && pool !== null;

interface CbseSchool {
  tenantId: string;
  institutionId: string;
  icseInstitutionId: string;
  periodId: string;
  label: string;
}

/** Grades 8, 9 and "Class X" (code without a number); students in each, plus a mover 9 -> 8. */
async function seedCbseSchool(label: string): Promise<CbseSchool> {
  const tenantId = randomUUID();
  const areaId = randomUUID();
  const institutionId = randomUUID();
  const icseInstitutionId = randomUUID();
  const periodId = randomUUID();
  const suffix = tenantId.slice(0, 8);
  const grades = { g8: randomUUID(), g9: randomUUID(), g10: randomUUID() };
  const classes: Record<string, string> = {};
  await ensurePgTestTenant(pool!, tenantId);
  await withPgTenant(pool!, tenantId, async (c) => {
    await c.query(
      `INSERT INTO geographic_areas (id, tenant_id, name, code, level, parent_id, path, lft, rgt)
       VALUES ($1, $2, 'Root', 'ROOT', 0, NULL, '/', 1, 2)`,
      [areaId, tenantId],
    );
    const boards: Record<string, string> = {};
    for (const code of ['CBSE', 'ICSE']) {
      boards[code] = randomUUID();
      await c.query(
        `INSERT INTO boards (id, tenant_id, name, code, type, status) VALUES ($1, $2, $3, $3, 'NATIONAL', 'active')`,
        [boards[code], tenantId, code],
      );
    }
    for (const [id, board, name] of [
      [institutionId, 'CBSE', `${label} CBSE School`],
      [icseInstitutionId, 'ICSE', `${label} ICSE School`],
    ] as const) {
      await c.query(
        `INSERT INTO institutions (id, tenant_id, name, code, area_id, board_id, type, sector, ownership, status, custom_data)
         VALUES ($1, $2, $3, $4, $5, $6, 'SCHOOL', 'PRIVATE', 'PRIVATE', 'active', $7::jsonb)`,
        [
          id,
          tenantId,
          name,
          `${board}-${suffix}`,
          areaId,
          boards[board],
          JSON.stringify({ cbseAffiliationNo: `27${suffix.slice(0, 5)}` }),
        ],
      );
    }
    await c.query(
      `INSERT INTO academic_periods (id, tenant_id, name, code, start_date, end_date, status)
       VALUES ($1, $2, 'AY 2026-27', $3, '2026-04-01', '2027-03-31', 'active')`,
      [periodId, tenantId, `AY-${suffix}`],
    );
    for (const [id, name, code, order] of [
      // Grade codes are unique per tenant and each school has its own tenant.
      [grades.g8, 'Grade 8', 'G8', 8],
      [grades.g9, 'Grade 9', 'G9', 9],
      [grades.g10, 'Class X', 'SEC', 10],
    ] as const) {
      await c.query(
        `INSERT INTO grades (id, tenant_id, name, code, "order") VALUES ($1, $2, $3, $4, $5)`,
        [id, tenantId, name, code, order],
      );
      const classId = randomUUID();
      classes[id] = classId;
      await c.query(
        `INSERT INTO classes (id, tenant_id, institution_id, grade_id, academic_period_id, name, capacity)
         VALUES ($1, $2, $3, $4, $5, $6, 40)`,
        [classId, tenantId, institutionId, id, periodId, `${code}-A`],
      );
    }
    // [grade, enrolled_at, status]; one ENROLLED row per student and period (uq index).
    const students: Array<[string, string, Array<[string, string, string]>]> = [
      [`${label}Nine`, 'complete', [[grades.g9, '2026-04-06', 'ENROLLED']]],
      [`${label}Gap`, 'gaps', [[grades.g9, '2026-04-06', 'ENROLLED']]],
      [`${label}Eight`, 'complete', [[grades.g8, '2026-04-06', 'ENROLLED']]],
      [
        `${label}Mover`,
        'complete',
        [
          [grades.g9, '2026-04-06', 'TRANSFERRED'],
          [grades.g8, '2026-06-01', 'ENROLLED'],
        ],
      ],
      [`${label}Ten`, 'complete', [[grades.g10, '2026-04-06', 'ENROLLED']]],
    ];
    for (const [first, kind, enrolments] of students) {
      const id = randomUUID();
      await c.query(
        `INSERT INTO students (id, tenant_id, first_name, last_name, date_of_birth, gender, national_id, custom_data)
         VALUES ($1, $2, $3, 'Student', '2011-05-04', 'female', $4, $5::jsonb)`,
        [
          id,
          tenantId,
          first,
          `NID-${label}-${first}`,
          JSON.stringify(
            kind === 'complete'
              ? {
                  motherName: `${first} Mother`,
                  fatherName: `${first} Father`,
                  category: 'General',
                  cbseSubjectCodes: '184,085,041',
                  cbseRegistrationNo: `R-${first}`,
                }
              : { motherName: `${first} Mother`, cbseSubjectCodes: '184,12A' },
          ),
        ],
      );
      for (const [gradeId, enrolledAt, status] of enrolments) {
        await c.query(
          `INSERT INTO enrollments (id, tenant_id, student_id, institution_id, grade_id, class_id, academic_period_id, status, enrolled_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::enrollment_status, $9::date)`,
          [
            randomUUID(),
            tenantId,
            id,
            institutionId,
            gradeId,
            classes[gradeId],
            periodId,
            status,
            enrolledAt,
          ],
        );
      }
    }
  });
  return { tenantId, institutionId, icseInstitutionId, periodId, label };
}

async function load(
  key: StatutoryReportKey,
  school: CbseSchool,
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

describe('CBSE registration / LOC providers (live Postgres, RLS)', () => {
  it.skipIf(!live)(
    'registration IX: own tenant only, Class 8 and the mover never exported, gaps listed',
    async () => {
      const a = await seedCbseSchool('Alpha');
      const b = await seedCbseSchool('Beta');
      const filters = {
        institutionId: a.institutionId,
        academicPeriodId: a.periodId,
        classLevel: 'IX',
      };
      const out = await load('cbse_registration_ix_xi', a, filters);
      const rows = out.sheets[0]!.table.rows;
      expect(rows.map((r) => r['candidate_name'])).toEqual([
        'AlphaGap Student',
        'AlphaNine Student',
      ]);
      expect(rows[1]).toMatchObject({
        mother_name: 'AlphaNine Mother',
        father_name: 'AlphaNine Father',
        date_of_birth: '04/05/2011',
        gender: 'Female',
        category: 'General',
        subject_codes: '184, 085, 041',
      });
      const gaps = out
        .gaps!.rows.filter((g) => g['studentId'] !== '')
        .map((g) => [g['field'], g['problem']]);
      expect(gaps).toEqual([
        ["Father's name", 'Missing'],
        ['Category (General/SC/ST/OBC)', 'Missing'],
        ['Subject codes (in order)', 'Invalid'],
      ]);
      const dump = JSON.stringify(out);
      expect(dump).not.toMatch(/NID-/);
      expect(dump).not.toMatch(/Beta/);
      // Tenant A cannot read tenant B's school.
      await expect(
        load('cbse_registration_ix_xi', a, {
          ...filters,
          institutionId: b.institutionId,
          academicPeriodId: b.periodId,
        }),
      ).rejects.toThrow(/not found/);
    },
  );

  it.skipIf(!live)('LOC X: class level from the grade name, registration no first', async () => {
    const a = await seedCbseSchool('Gamma');
    await seedCbseSchool('Delta');
    const out = await load('cbse_loc_x_xii', a, {
      institutionId: a.institutionId,
      academicPeriodId: a.periodId,
      classLevel: 'X',
    });
    const rows = out.sheets[0]!.table.rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      registration_no: 'R-GammaTen',
      candidate_name: 'GammaTen Student',
    });
    // No grade reads as XII.
    await expect(
      load('cbse_loc_x_xii', a, {
        institutionId: a.institutionId,
        academicPeriodId: a.periodId,
        classLevel: 'XII',
      }),
    ).rejects.toThrow(/No grade reads as class XII/);
  });

  it.skipIf(!live)('refuses a non-CBSE school and an out-of-scope school', async () => {
    const a = await seedCbseSchool('Epsilon');
    const filters = {
      institutionId: a.icseInstitutionId,
      academicPeriodId: a.periodId,
      classLevel: 'IX',
    };
    await expect(load('cbse_registration_ix_xi', a, filters)).rejects.toThrow(
      /not affiliated to CBSE/,
    );
    await expect(
      load('cbse_registration_ix_xi', a, { ...filters, institutionId: a.institutionId }, [
        a.icseInstitutionId,
      ]),
    ).rejects.toThrow(/not found/);
  });
});
