/**
 * AIT-T10-009 live proof: consent records are deleted once the D5 retention ends
 * (life of relationship + 3 years), and legal holds win.
 *
 * db/sql/350 adds SECURITY DEFINER privacy_purge_expired_consents(years, limit). It deletes
 * every consent row of the bound tenant's students whose relationship ended (no ENROLLED
 * enrolment; the later of the last exited_at and students.deleted_at) more than `years`
 * years ago, and skips tenant, student and guardian holds. A direct DELETE stays rejected.
 *
 * Skipped unless DATABASE_URL and MIGRATOR_DATABASE_URL are both set.
 */
import { randomUUID } from 'node:crypto';
import { ensurePgTestStudent } from '@proctira/database/test-fixtures';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'consent-retention.live.test' });
const MIGRATOR_DATABASE_URL = process.env['MIGRATOR_DATABASE_URL']?.trim();
const runtimePool = DATABASE_URL ? new pg.Pool({ connectionString: DATABASE_URL, max: 2 }) : null;
const ownerPool = MIGRATOR_DATABASE_URL
  ? new pg.Pool({ connectionString: MIGRATOR_DATABASE_URL, max: 2 })
  : null;
const live = Boolean(runtimePool && ownerPool);
afterAll(async () => {
  await runtimePool?.end();
  await ownerPool?.end();
});
async function sql(
  pool: pg.Pool,
  tenantId: string,
  text: string,
  params: unknown[] = [],
): Promise<Array<Record<string, unknown>>> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_app_tenant_id($1)`, [tenantId]);
    const res = await client.query(text, params);
    await client.query('COMMIT');
    return res.rows as Array<Record<string, unknown>>;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
const owner = (tenantId: string, text: string, params: unknown[] = []) =>
  sql(ownerPool!, tenantId, text, params);
const runtime = (tenantId: string, text: string, params: unknown[] = []) =>
  sql(runtimePool!, tenantId, text, params);
async function codeOf(p: Promise<unknown>): Promise<string | null> {
  try {
    await p;
    return null;
  } catch (err) {
    return String((err as { code?: string }).code);
  }
}
/** Two versions of a parent consent chain plus one student consent. */
async function addConsents(tenantId: string, studentId: string, guardian = 'guardian-7') {
  const first = randomUUID();
  await owner(
    tenantId,
    `INSERT INTO parent_consents
       (id, tenant_id, student_id, parent_user_id, consent_type, title, description, status,
        consent_version, decided_at, created_by, consent_chain_id, version, valid_to)
     VALUES ($1, $2, $3, $4, 'photo_media', 'Photo consent', 'We may publish photos',
             'approved', 'v1', now(), $4, $1, 1, now())`,
    [first, tenantId, studentId, guardian],
  );
  await owner(
    tenantId,
    `INSERT INTO parent_consents
       (id, tenant_id, student_id, parent_user_id, consent_type, title, description, status,
        consent_version, decided_at, created_by, consent_chain_id, version, supersedes_id)
     VALUES ($1, $2, $3, $4, 'photo_media', 'Photo consent', 'We may publish photos',
             'revoked', 'v1', now(), $4, $5, 2, $5)`,
    [randomUUID(), tenantId, studentId, guardian, first],
  );
  await owner(
    tenantId,
    `INSERT INTO student_consents (id, tenant_id, student_id, kind, granted, actor_id)
     VALUES ($1, $2, $3, 'trips', true, 'teacher-9')`,
    [randomUUID(), tenantId, studentId],
  );
}
/** A student whose record was removed `yearsAgo` years ago (relationship end). */
async function leftStudent(tenantId: string, yearsAgo: number | null, guardian?: string) {
  const studentId = randomUUID();
  await ensurePgTestStudent(ownerPool!, tenantId, studentId);
  await addConsents(tenantId, studentId, guardian);
  if (yearsAgo !== null) {
    await owner(
      tenantId,
      `UPDATE students SET deleted_at = now() - make_interval(years => $2) WHERE id = $1`,
      [studentId, yearsAgo],
    );
  }
  return studentId;
}
/** An enrolment chain (area, institution, period, grade) and one enrolment. */
async function enrol(
  tenantId: string,
  studentId: string,
  status: 'ENROLLED' | 'GRADUATED',
  exitedAt: string | null,
) {
  const s = randomUUID().slice(0, 8);
  const [areaId, institutionId, periodId, gradeId, classId] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ];
  await owner(
    tenantId,
    `INSERT INTO geographic_areas (id, tenant_id, name, code, level, parent_id, path, lft, rgt)
     VALUES ($1, $2, 'Root', $3, 0, NULL, '/', 1, 2)`,
    [areaId, tenantId, `R-${s}`],
  );
  await owner(
    tenantId,
    `INSERT INTO institutions (id, tenant_id, name, code, area_id, type, sector, ownership, status)
     VALUES ($1, $2, 'Consent School', $3, $4, 'SCHOOL', 'PUBLIC', 'GOVERNMENT', 'active')`,
    [institutionId, tenantId, `CS-${s}`, areaId],
  );
  await owner(
    tenantId,
    `INSERT INTO academic_periods (id, tenant_id, name, code, start_date, end_date, status)
     VALUES ($1, $2, 'AY 2018-19', $3, '2018-04-01', '2019-03-31', 'active')`,
    [periodId, tenantId, `AY-${s}`],
  );
  await owner(
    tenantId,
    `INSERT INTO grades (id, tenant_id, name, code, "order") VALUES ($1, $2, 'Grade 8', $3, 8)`,
    [gradeId, tenantId, `G8-${s}`],
  );
  await owner(
    tenantId,
    `INSERT INTO classes (id, tenant_id, institution_id, grade_id, academic_period_id, name, capacity)
     VALUES ($1, $2, $3, $4, $5, '8-A', 40)`,
    [classId, tenantId, institutionId, gradeId, periodId],
  );
  await owner(
    tenantId,
    `INSERT INTO enrollments
       (id, tenant_id, student_id, institution_id, grade_id, class_id, academic_period_id,
        status, enrolled_at, exited_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::enrollment_status, '2018-04-01', $9::date)`,
    [
      randomUUID(),
      tenantId,
      studentId,
      institutionId,
      gradeId,
      classId,
      periodId,
      status,
      exitedAt,
    ],
  );
}
async function counts(tenantId: string, studentId: string) {
  const rows = await owner(
    tenantId,
    `SELECT (SELECT count(*)::int FROM parent_consents WHERE student_id = $1) AS parent,
            (SELECT count(*)::int FROM student_consents WHERE student_id = $1) AS student`,
    [studentId],
  );
  return rows[0];
}
const purge = (tenantId: string, years = 3, limit = 100) =>
  runtime(tenantId, `SELECT privacy_purge_expired_consents($1, $2) AS n`, [years, limit]);
describe.skipIf(!live)('AIT-T10-009 consent retention purge (live Postgres)', () => {
  it('deletes the consents of a student who left more than 3 years ago, and keeps the rest', async () => {
    const tenantId = randomUUID();
    const expired = await leftStudent(tenantId, 4);
    const recent = await leftStudent(tenantId, 1);
    const current = await leftStudent(tenantId, null);
    const rows = await purge(tenantId);
    expect(rows[0]?.['n']).toBe(3);
    expect(await counts(tenantId, expired)).toEqual({ parent: 0, student: 0 });
    expect(await counts(tenantId, recent)).toEqual({ parent: 2, student: 1 });
    expect(await counts(tenantId, current)).toEqual({ parent: 2, student: 1 });
    expect((await purge(tenantId))[0]?.['n']).toBe(0);
  });
  it('uses the last enrolment exit as the relationship end and keeps an enrolled student', async () => {
    const tenantId = randomUUID();
    const graduated = await leftStudent(tenantId, null);
    await enrol(tenantId, graduated, 'GRADUATED', '2019-03-31');
    const enrolled = await leftStudent(tenantId, 5);
    await enrol(tenantId, enrolled, 'ENROLLED', null);
    expect((await purge(tenantId))[0]?.['n']).toBe(3);
    expect(await counts(tenantId, graduated)).toEqual({ parent: 0, student: 0 });
    expect(await counts(tenantId, enrolled)).toEqual({ parent: 2, student: 1 });
  });
  it('keeps everything under a tenant, student or guardian legal hold', async () => {
    const heldTenant = randomUUID();
    const a = await leftStudent(heldTenant, 4);
    await owner(heldTenant, `UPDATE tenants SET legal_hold = true WHERE id = $1`, [heldTenant]);
    expect((await purge(heldTenant))[0]?.['n']).toBe(0);
    expect(await counts(heldTenant, a)).toEqual({ parent: 2, student: 1 });
    const tenantId = randomUUID();
    const heldStudent = await leftStudent(tenantId, 4);
    const heldGuardianChild = await leftStudent(tenantId, 4, 'guardian-held');
    await owner(
      tenantId,
      `INSERT INTO privacy_legal_holds (tenant_id, scope, subject_type, subject_id, reason, placed_by)
       VALUES ($1, 'subject', 'student', $2, 'live probe', 'live-test'),
              ($1, 'subject', 'parent', 'guardian-held', 'live probe', 'live-test')`,
      [tenantId, heldStudent],
    );
    expect((await purge(tenantId))[0]?.['n']).toBe(0);
    expect(await counts(tenantId, heldStudent)).toEqual({ parent: 2, student: 1 });
    expect(await counts(tenantId, heldGuardianChild)).toEqual({ parent: 2, student: 1 });
  });
  it('honours the per-call student limit, and refuses bad arguments or no bound tenant', async () => {
    const tenantId = randomUUID();
    await leftStudent(tenantId, 4);
    await leftStudent(tenantId, 4);
    expect((await purge(tenantId, 3, 1))[0]?.['n']).toBe(3);
    expect((await purge(tenantId, 3, 1))[0]?.['n']).toBe(3);
    expect((await purge(tenantId, 3, 1))[0]?.['n']).toBe(0);
    expect(await codeOf(purge(tenantId, 0))).toBe('22023');
    expect(await codeOf(purge(tenantId, 3, 0))).toBe('22023');
    expect(await codeOf(runtimePool!.query(`SELECT privacy_purge_expired_consents(3, 10)`))).toBe(
      '42501',
    );
  });
  it('still rejects a direct DELETE of a consent row', async () => {
    const tenantId = randomUUID();
    const studentId = await leftStudent(tenantId, 4);
    expect(
      await codeOf(
        owner(tenantId, `DELETE FROM parent_consents WHERE student_id = $1`, [studentId]),
      ),
    ).toBe('23000');
    expect(
      await codeOf(
        owner(tenantId, `DELETE FROM student_consents WHERE student_id = $1`, [studentId]),
      ),
    ).toBe('23000');
  });
});
