/**
 * AI test program t14 (mutation testing): kills surviving mutants in result
 * entry, grade assignment and grading-scheme validation. Each case pins one
 * grade rule the existing tests left unchecked: scores on the item min/max are
 * accepted, an empty scheme is ungraded, descriptors pass through, and a
 * scheme with inverted or out-of-range thresholds is refused.
 */
import { describe, expect, it } from 'vitest';

import { AssessmentService } from './assessment-service.js';
import {
  InMemoryAssessmentItemRepository,
  InMemoryGradingSchemeRepository,
  InMemoryOutcomeRepository,
} from './in-memory-repository.js';
import { InMemoryAssessmentResultRepository } from './in-memory-result-repository.js';
import { assignGradeForScore, ResultService } from './result-service.js';

const tenantId = 'tenant-t14';
const subjectId = '11111111-1111-4111-8111-111111111111';
const academicPeriodId = '22222222-2222-4222-8222-222222222222';
const studentId = '33333333-3333-4333-8333-333333333333';

async function setup() {
  const schemes = new InMemoryGradingSchemeRepository();
  const itemsRepo = new InMemoryAssessmentItemRepository();
  const assessment = new AssessmentService(schemes, itemsRepo, new InMemoryOutcomeRepository());
  const results = new ResultService(new InMemoryAssessmentResultRepository(), itemsRepo, schemes);
  const scheme = await assessment.createGradingScheme(tenantId, {
    name: 'Pct',
    type: 'numeric',
    minValue: 0,
    maxValue: 100,
    thresholds: [
      { grade: 'P', minScore: 40, maxScore: 100 },
      { grade: 'F', minScore: 0, maxScore: 39.99 },
    ],
  });
  const items = await assessment.defineAssessmentItems(tenantId, {
    subjectId,
    academicPeriodId,
    gradingSchemeId: scheme.id,
    items: [{ name: 'Lab', weight: 100, minScore: 10, maxScore: 50 }],
  });
  return { assessment, results, item: items[0]! };
}

describe('t14 bulk result entry', () => {
  it('accepts scores exactly on the item minimum and maximum', async () => {
    const { results, item } = await setup();
    const student2 = '44444444-4444-4444-8444-444444444444';
    const response = await results.enterBulkResults(tenantId, {
      subjectId,
      academicPeriodId,
      results: [
        { studentId, assessmentItemId: item.id, score: 10 },
        { studentId: student2, assessmentItemId: item.id, score: 50 },
      ],
    });
    expect(response.errorCount).toBe(0);
    expect(response.successCount).toBe(2);
  });
});

describe('t14 assignGradeForScore', () => {
  it('returns Ungraded for an empty scheme and passes the descriptor through', () => {
    expect(assignGradeForScore(50, [])).toEqual({ grade: 'Ungraded', descriptor: null });
    expect(
      assignGradeForScore(95, [
        { grade: 'A', minScore: 90, maxScore: 100, descriptor: 'Excellent' },
      ]),
    ).toEqual({ grade: 'A', descriptor: 'Excellent' });
    expect(assignGradeForScore(95, [{ grade: 'A', minScore: 90, maxScore: 100 }])).toEqual({
      grade: 'A',
      descriptor: null,
    });
  });
});

describe('t14 grading scheme threshold validation', () => {
  const create = async (
    thresholds: Array<{ grade: string; minScore: number; maxScore: number }>,
  ) => {
    const { assessment } = await setup();
    return assessment.createGradingScheme(tenantId, {
      name: `S-${Math.random()}`,
      type: 'numeric',
      minValue: 0,
      maxValue: 100,
      thresholds,
    });
  };

  it('refuses a threshold whose min is above its max', async () => {
    await expect(
      create([
        { grade: 'A', minScore: 60, maxScore: 50 },
        { grade: 'F', minScore: 0, maxScore: 59 },
      ]),
    ).rejects.toThrow(/must be less than or equal to maxScore/);
  });

  it('refuses thresholds outside the scheme range', async () => {
    await expect(
      create([
        { grade: 'A', minScore: 50, maxScore: 110 },
        { grade: 'F', minScore: 0, maxScore: 49 },
      ]),
    ).rejects.toThrow();
    await expect(
      create([
        { grade: 'A', minScore: 50, maxScore: 100 },
        { grade: 'F', minScore: -10, maxScore: 49 },
      ]),
    ).rejects.toThrow();
  });

  it('accepts bands that cover the range end to end', async () => {
    await expect(
      create([
        { grade: 'A', minScore: 50, maxScore: 100 },
        { grade: 'F', minScore: 0, maxScore: 49.99 },
      ]),
    ).resolves.toBeTruthy();
  });
});
