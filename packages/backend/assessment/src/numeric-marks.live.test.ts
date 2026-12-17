/**
 * PRC-L350 — marks, weights and grade-scale bounds are exact NUMERIC on a real,
 * migrated Postgres, and the Prisma repositories still return plain numbers.
 *
 * Before the 20261214 Prisma migration these columns were DOUBLE PRECISION:
 * two results of 0.1 and 0.2 summed to 0.30000000000000004 in SQL, so
 * database-side totals and threshold comparisons drifted.
 *
 * Skips without DATABASE_URL; CI `test:live:gate` runs it with REQUIRE_LIVE_TESTS=1.
 */
import { randomUUID } from 'node:crypto';
import { createPrismaClient, getSharedPgPool, withPgTenant } from '@proctira/database';
import type { PrismaClient } from '@proctira/database';
import { ensurePgTestStudent, ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import { afterAll, describe, expect, it } from 'vitest';

import {
  PrismaAssessmentItemRepository,
  PrismaGradingSchemeRepository,
} from './prisma-repository.js';
import { PrismaAssessmentResultRepository } from './prisma-result-repository.js';

const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'numeric-marks.live.test' });
const pool = DATABASE_URL ? getSharedPgPool(DATABASE_URL) : null;
const live = Boolean(DATABASE_URL) && pool !== null;

let prisma: PrismaClient | null = null;
function sharedPrisma(): PrismaClient {
  if (!prisma) prisma = createPrismaClient({ datasourceUrl: DATABASE_URL! });
  return prisma;
}

afterAll(async () => {
  await prisma?.$disconnect();
});

describe.skipIf(!live)('PRC-L350: exact numeric marks', () => {
  it('stores the columns as numeric(10,4)', async () => {
    const { rows } = await pool!.query<{ table_name: string; column_name: string; t: string }>(
      `SELECT table_name, column_name,
              data_type || coalesce('(' || numeric_precision || ',' || numeric_scale || ')', '') AS t
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND (table_name, column_name) IN (
            ('examination_academic_records', 'score'), ('grading_schemes', 'min_value'),
            ('grading_schemes', 'max_value'), ('assessment_items', 'weight'),
            ('assessment_items', 'max_score'), ('assessment_items', 'min_score'),
            ('assessment_results', 'score'))`,
    );
    expect(rows).toHaveLength(7);
    for (const r of rows)
      expect(`${r.table_name}.${r.column_name}=${r.t}`).toMatch(/=numeric\(10,4\)$/);
  });

  it('sums results exactly in SQL and returns numbers from the repositories', async () => {
    const db = sharedPrisma();
    const schemes = new PrismaGradingSchemeRepository(db);
    const items = new PrismaAssessmentItemRepository(db);
    const results = new PrismaAssessmentResultRepository(db);
    const tenantId = randomUUID();
    const subjectId = randomUUID();
    const periodId = randomUUID();
    const students = [randomUUID(), randomUUID()];
    await ensurePgTestTenant(pool!, tenantId);
    for (const s of students) await ensurePgTestStudent(pool!, tenantId, s);

    const scheme = await schemes.create({
      id: randomUUID(),
      tenantId,
      name: `L350 ${tenantId.slice(0, 8)}`,
      type: 'numeric',
      minValue: 0,
      maxValue: 0.3,
      thresholds: [{ grade: 'P', minScore: 0, maxScore: 0.3 }],
    });
    expect(scheme.minValue).toBe(0);
    expect(scheme.maxValue).toBe(0.3);
    expect(typeof (await schemes.findById(scheme.id, tenantId))?.maxValue).toBe('number');
    const [item] = await items.replaceItemsForSubjectPeriod(tenantId, subjectId, periodId, [
      {
        id: randomUUID(),
        tenantId,
        subjectId,
        academicPeriodId: periodId,
        gradingSchemeId: scheme.id,
        name: 'Quiz',
        weight: 33.33,
        maxScore: 0.3,
        minScore: 0,
        outcomeIds: [],
      },
    ]);
    expect(item).toMatchObject({ weight: 33.33, maxScore: 0.3, minScore: 0 });

    await results.upsert({
      id: randomUUID(),
      tenantId,
      studentId: students[0]!,
      assessmentItemId: item!.id,
      subjectId,
      academicPeriodId: periodId,
      score: 0.1,
    });
    const bulk = await results.bulkUpsert([
      {
        id: randomUUID(),
        tenantId,
        studentId: students[1]!,
        assessmentItemId: item!.id,
        subjectId,
        academicPeriodId: periodId,
        score: 0.2,
      },
    ]);
    expect(bulk[0]?.score).toBe(0.2);
    const listed = await results.findByAssessmentItem(tenantId, item!.id);
    expect(listed.map((r) => r.score).sort()).toEqual([0.1, 0.2]);

    const exact = await withPgTenant(pool!, tenantId, (client) =>
      client.query<{ ok: boolean }>(
        `SELECT sum(score) = 0.3 AS ok FROM assessment_results
          WHERE tenant_id = $1 AND assessment_item_id = $2`,
        [tenantId, item!.id],
      ),
    );
    expect(exact.rows[0]?.ok).toBe(true);
  });
});
