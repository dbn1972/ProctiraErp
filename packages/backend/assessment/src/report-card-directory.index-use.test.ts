/**
 * PRT-T01-1 — every report-card directory lookup must compare the uuid
 * `id` / `tenant_id` columns as uuid. Casting the column (`id::text = $1`)
 * defeats `students_pkey` and made each card a full `students` scan under load
 * (T1 load lane, evidence t01-load-soak/evidence/prt-t01-1/).
 */
import { describe, expect, it } from 'vitest';
import { PgReportCardDirectory } from './report-card-directory.js';
const TENANT = '11111111-1111-4111-8111-111111111111';
const STUDENT = '22222222-2222-4222-8222-222222222222';
const SUBJECT = '33333333-3333-4333-8333-333333333333';
const PERIOD = '44444444-4444-4444-8444-444444444444';
/** Test double without `connect`: withPgTenant binds the GUC and runs on it. */
function recordingPool() {
  const statements: Array<{ text: string; values: unknown[] }> = [];
  return {
    statements,
    async query(text: string, values: unknown[] = []) {
      statements.push({ text, values });
      return { rows: [] };
    },
  };
}
/** Statements that read the directory tables (not the tenant GUC binding). */
function directoryStatements(pool: ReturnType<typeof recordingPool>) {
  return pool.statements.filter((s) =>
    /\bFROM\s+(students|subjects|academic_periods)\b/i.test(s.text),
  );
}
describe('PRT-T01-1 PgReportCardDirectory keeps uuid comparisons index-usable', () => {
  it('no lookup casts an indexed uuid column to text', async () => {
    const pool = recordingPool();
    const dir = new PgReportCardDirectory(pool);
    await dir.findStudentName(TENANT, STUDENT);
    await dir.findExistingStudentIds(TENANT, [STUDENT]);
    await dir.findSubjectNames(TENANT, [SUBJECT]);
    await dir.findAcademicPeriodName(TENANT, PERIOD);
    const sql = directoryStatements(pool);
    expect(sql).toHaveLength(4);
    for (const { text } of sql) {
      const where = text.slice(text.search(/\bWHERE\b/i));
      expect(where, text).not.toMatch(/\b(id|tenant_id)::text\b/);
      expect(where, text).toMatch(/\btenant_id = \$\d+::uuid\b/);
    }
  });
  it('a non-uuid id resolves to not-found without querying (no 22P02 from the uuid cast)', async () => {
    const pool = recordingPool();
    const dir = new PgReportCardDirectory(pool);
    expect(await dir.findStudentName(TENANT, 'not-a-uuid')).toBeNull();
    expect(await dir.findAcademicPeriodName(TENANT, 'x')).toBeNull();
    expect(await dir.findExistingStudentIds(TENANT, ['nope'])).toEqual(new Set());
    expect(await dir.findSubjectNames(TENANT, ['nope'])).toEqual(new Map());
    expect(await dir.findExistingStudentIds(TENANT, [STUDENT, 'nope'])).toEqual(new Set());
    const sql = directoryStatements(pool);
    // Only the mixed list reaches the database, with the invalid id dropped.
    expect(sql).toHaveLength(1);
    expect(sql[0]!.values).toEqual([TENANT, [STUDENT]]);
  });
});
