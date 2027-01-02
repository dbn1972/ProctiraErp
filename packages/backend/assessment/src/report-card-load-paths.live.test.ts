/**
 * PRT-T01-1/-4/-6 — the report-card load-path SQL on a migrated Postgres
 * (runtime app role, FORCE RLS): typed uuid directory lookups use the indexes,
 * the batch insert honours db/sql/268 and RLS, and the stale sweep is a
 * single-statement CAS.
 *
 * Fails closed when CI=true or REQUIRE_LIVE_TESTS=1 and DATABASE_URL is unset (W3-TEST-03).
 */
import { randomUUID } from 'node:crypto';
import {
  getSharedPgPool,
  withPgTenant,
  type PgPoolWithConnect,
  type PgQueryable,
} from '@proctira/database';
import { ensurePgTestStudent, ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import { describe, expect, it } from 'vitest';
import {
  PgReportCardJobRepository,
  PgReportCardTemplateRepository,
} from './pg-report-card-repository.js';
import { PgReportCardDirectory } from './report-card-directory.js';
const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'report-card-load-paths.live.test' });
const pool = DATABASE_URL ? (getSharedPgPool(DATABASE_URL) as PgPoolWithConnect | null) : null;
const live = pool !== null;
/** Pool wrapper that records every statement the directory sends. */
function recordingPool(inner: PgPoolWithConnect) {
  const statements: Array<{ text: string; values: unknown[] }> = [];
  const wrapped: PgPoolWithConnect = {
    query: (text, values) => inner.query(text, values),
    async connect() {
      const client = await inner.connect();
      return {
        query: (text: string, values?: unknown[]) => {
          statements.push({ text, values: values ?? [] });
          return client.query(text, values);
        },
        release: () => client.release(),
      };
    },
  };
  return { wrapped, statements };
}
async function seedTemplate(tenantId: string): Promise<string> {
  const t = await new PgReportCardTemplateRepository(pool!).create({
    id: randomUUID(),
    tenantId,
    name: 'Card',
    templateContent: '<p/>',
    isDefault: true,
    includeLogo: false,
    includeGradeSummary: true,
    includeComments: false,
  });
  return t.id;
}
describe.skipIf(!live)('PRT-T01 report-card load paths (live Postgres)', () => {
  it('PRT-T01-1: the student-name lookup is an index scan on students', async () => {
    const tenantId = randomUUID();
    const studentId = randomUUID();
    await ensurePgTestStudent(pool!, tenantId, studentId);
    const { wrapped, statements } = recordingPool(pool!);
    const dir = new PgReportCardDirectory(wrapped);
    expect(await dir.findStudentName(tenantId, studentId)).toBe('Test Student');
    const lookup = statements.find((s) => /FROM students/i.test(s.text))!;
    const plan = await withPgTenant(pool!, tenantId, async (c: PgQueryable) => {
      // A text cast can only be a Seq Scan; with seqscan disabled a usable index must win.
      await c.query('SET LOCAL enable_seqscan = off');
      const res = await c.query(`EXPLAIN (FORMAT TEXT) ${lookup.text}`, lookup.values);
      return (res.rows as Array<Record<string, string>>).map((r) => r['QUERY PLAN']).join('\n');
    });
    expect(plan).toMatch(/Index (Only )?Scan using students_/);
    expect(plan).not.toMatch(/Seq Scan on students/);
  });
  it('PRT-T01-4: createMany inserts one statement, skips a queued duplicate, keeps order', async () => {
    const tenantId = randomUUID();
    const other = randomUUID();
    await ensurePgTestTenant(pool!, other);
    const students = [randomUUID(), randomUUID(), randomUUID()];
    for (const s of students) await ensurePgTestStudent(pool!, tenantId, s);
    const templateId = await seedTemplate(tenantId);
    const periodId = randomUUID();
    const institutionId = randomUUID();
    const repo = new PgReportCardJobRepository(pool!);
    const row = (studentId: string) => ({
      id: randomUUID(),
      tenantId,
      studentId,
      academicPeriodId: periodId,
      templateId,
      institutionId,
      status: 'queued' as const,
      errorMessage: null,
      outputUrl: null,
    });
    const existing = await repo.create(row(students[1]!));
    const rows = students.map(row);
    const created = await repo.createMany(rows);
    expect(created.map((j) => j.studentId)).toEqual([students[0], students[2]]);
    expect(created.every((j) => j.status === 'queued' && j.tenantId === tenantId)).toBe(true);
    const queued = await repo.listByStatus(tenantId, 'queued');
    expect(queued.map((j) => j.id).sort()).toEqual(
      [existing.id, created[0]!.id, created[1]!.id].sort(),
    );
    // RLS: another tenant sees none of them.
    expect(await repo.listByStatus(other, 'queued')).toEqual([]);
    // FK: an unknown student rejects the whole batch (no partial insert).
    await expect(
      repo.createMany([
        row(randomUUID()),
        { ...row(students[0]!), academicPeriodId: randomUUID() },
      ]),
    ).rejects.toThrow(/not found/i);
    expect((await repo.listByStatus(tenantId, 'queued')).length).toBe(3);
  });
  it('PRT-T01-6: failStaleProcessing moves only stale processing rows, once', async () => {
    const tenantId = randomUUID();
    const studentId = randomUUID();
    await ensurePgTestStudent(pool!, tenantId, studentId);
    const templateId = await seedTemplate(tenantId);
    const repo = new PgReportCardJobRepository(pool!);
    const mk = async () =>
      repo.create({
        id: randomUUID(),
        tenantId,
        studentId,
        academicPeriodId: randomUUID(),
        templateId,
        institutionId: randomUUID(),
        status: 'queued',
        errorMessage: null,
        outputUrl: null,
      });
    const stale = await mk();
    const fresh = await mk();
    // updated_at is maintained by the database, so take the stale boundary from
    // the database clock between the two claims.
    await repo.claimForProcessing(stale.id, tenantId, new Date());
    await new Promise((r) => setTimeout(r, 20));
    const boundary = await pool!.query('SELECT clock_timestamp() AS now');
    const staleBefore = new Date((boundary.rows[0] as { now: Date }).now);
    await new Promise((r) => setTimeout(r, 20));
    await repo.claimForProcessing(fresh.id, tenantId, new Date());
    const [a, b] = await Promise.all([
      repo.failStaleProcessing(tenantId, staleBefore, 'abandoned'),
      repo.failStaleProcessing(tenantId, staleBefore, 'abandoned'),
    ]);
    expect([...a, ...b].map((j) => j.id)).toEqual([stale.id]);
    expect((await repo.findById(stale.id, tenantId))?.status).toBe('failed');
    expect((await repo.findById(stale.id, tenantId))?.errorMessage).toBe('abandoned');
    expect((await repo.findById(fresh.id, tenantId))?.status).toBe('processing');
    expect((await repo.claimForProcessing(stale.id, tenantId, staleBefore))?.status).toBe(
      'processing',
    );
    expect(await repo.listTenantIdsWithStatus('processing')).toContain(tenantId);
  });
});
