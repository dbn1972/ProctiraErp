/**
 * AIT-T03-003 (PRC-M515 letter part), multi-board tenants: the stored letter comes from
 * the grading scale of the entry's board (section -> institution -> board). Seed 003
 * gives every tenant a default CBSE, ICSE and MH-STATE scale; before this, a score-only
 * ICSE or MH-STATE entry stored the CBSE band, and board exports printed it.
 */
import { describe, expect, it } from 'vitest';
import type { GradeBand } from './gpa-engine.js';
import { GradebookService } from './gradebook-service.js';
import { InMemoryGradebookRepository } from './in-memory-repository.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const STUDENT = '33333333-3333-4333-8333-333333333333';
const PERIOD = '77777777-7777-4777-8777-777777777777';

const BOARDS = {
  CBSE: {
    board: '22222222-2222-4222-8222-2222222222c1',
    institution: '66666666-6666-4666-8666-6666666666c1',
    section: '44444444-4444-4444-8444-4444444444c1',
    bands: [
      { label: 'A1', minPercent: 91, maxPercent: 100, gradePoints: 10 },
      { label: 'A2', minPercent: 81, maxPercent: 90.99, gradePoints: 9 },
      { label: 'B1', minPercent: 33, maxPercent: 80.99, gradePoints: 5 },
      { label: 'E', minPercent: 0, maxPercent: 32.99, gradePoints: 0 },
    ],
  },
  ICSE: {
    board: '22222222-2222-4222-8222-2222222222c2',
    institution: '66666666-6666-4666-8666-6666666666c2',
    section: '44444444-4444-4444-8444-4444444444c2',
    bands: [
      { label: '1', minPercent: 90, maxPercent: 100, gradePoints: 10 },
      { label: '2', minPercent: 80, maxPercent: 89.99, gradePoints: 9 },
      { label: '3', minPercent: 35, maxPercent: 79.99, gradePoints: 5 },
      { label: '9', minPercent: 0, maxPercent: 34.99, gradePoints: 0 },
    ],
  },
  MH: {
    board: '22222222-2222-4222-8222-2222222222c3',
    institution: '66666666-6666-4666-8666-6666666666c3',
    section: '44444444-4444-4444-8444-4444444444c3',
    bands: [
      { label: 'Distinction', minPercent: 75, maxPercent: 100, gradePoints: 10 },
      { label: 'First', minPercent: 60, maxPercent: 74.99, gradePoints: 8 },
      { label: 'Pass', minPercent: 35, maxPercent: 59.99, gradePoints: 5 },
      { label: 'Fail', minPercent: 0, maxPercent: 34.99, gradePoints: 0 },
    ],
  },
} satisfies Record<
  string,
  { board: string; institution: string; section: string; bands: GradeBand[] }
>;

function setup(): GradebookService {
  const repo = new InMemoryGradebookRepository();
  const now = new Date().toISOString();
  for (const [code, b] of Object.entries(BOARDS)) {
    repo.seedBoard({ id: b.board, tenantId: TENANT, code, name: code });
    repo.seedInstitution({
      id: b.institution,
      tenantId: TENANT,
      boardId: b.board,
      code: `SCH-${code}`,
      name: `School ${code}`,
    });
    repo.seedSection({
      id: b.section,
      tenantId: TENANT,
      institutionId: b.institution,
      academicPeriodId: PERIOD,
      code: `10-${code}`,
      name: `Class 10 ${code}`,
      status: 'PUBLISHED',
    });
    repo.seedScale({
      id: b.board.replace('22222222-2222-4222-8222', '55555555-5555-4555-8555'),
      tenantId: TENANT,
      boardId: b.board,
      code: `${code}-STD`,
      name: `${code} scale`,
      scaleType: 'PERCENT_BAND',
      isDefault: true,
      bands: b.bands,
      createdAt: now,
      updatedAt: now,
    });
  }
  repo.seedStudent(TENANT, STUDENT);
  return new GradebookService(repo);
}

const entry = (
  service: GradebookService,
  sectionId: string | undefined,
  assessmentCode: string,
  grade: { numericScore?: number; letterGrade?: string },
) =>
  service.upsertGradeEntry(TENANT, {
    ...(sectionId ? { sectionId } : {}),
    studentId: STUDENT,
    assessmentCode,
    ...grade,
  });

describe('AIT-T03-003: the stored letter follows the scale of the entry board', () => {
  it('derives each board band from the score', async () => {
    const service = setup();
    expect(
      (await entry(service, BOARDS.CBSE.section, 'MATH', { numericScore: 85 })).letterGrade,
    ).toBe('A2');
    expect(
      (await entry(service, BOARDS.ICSE.section, 'MATH', { numericScore: 85 })).letterGrade,
    ).toBe('2');
    expect(
      (await entry(service, BOARDS.MH.section, 'MATH', { numericScore: 60 })).letterGrade,
    ).toBe('First');
  });

  // PRC-M515 (owner-delegated decision 2026-11-26): a supplied letter is checked, never
  // replaced. Off the entry board's scale is a 400 even with a score; on the scale but
  // not the score's band is a 400 that names the expected band.
  it('refuses another board letter even when a score is sent', async () => {
    const service = setup();
    await expect(
      entry(service, BOARDS.ICSE.section, 'SCI', { numericScore: 85, letterGrade: 'A2' }),
    ).rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });
  });

  it('refuses an on-scale letter that contradicts the score band and names the band', async () => {
    const service = setup();
    const refused = entry(service, BOARDS.ICSE.section, 'SCI', {
      numericScore: 85,
      letterGrade: '3',
    });
    await expect(refused).rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });
    await expect(refused).rejects.toThrow(/expected band .*'2'/);
    expect(await service.listGradeEntries(TENANT, { studentId: STUDENT })).toHaveLength(0);
  });

  it('keeps a supplied letter that is the score band of the entry board', async () => {
    const service = setup();
    expect(
      (await entry(service, BOARDS.MH.section, 'SCI', { numericScore: 60, letterGrade: 'first' }))
        .letterGrade,
    ).toBe('First');
  });

  it('accepts a letter-only entry only when it is a band of the entry board', async () => {
    const service = setup();
    expect(
      (await entry(service, BOARDS.ICSE.section, 'ART', { letterGrade: '2' })).letterGrade,
    ).toBe('2');
    await expect(
      entry(service, BOARDS.ICSE.section, 'MUSIC', { letterGrade: 'A2' }),
    ).rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });
  });

  it('derives no letter when the entry has no board and several boards have a default scale', async () => {
    const service = setup();
    expect((await entry(service, undefined, 'MATH', { numericScore: 85 })).letterGrade).toBeNull();
    // 'A1' is a CBSE band and 85 is CBSE 'A2': refused, not silently dropped.
    await expect(
      entry(service, undefined, 'SCI', { numericScore: 85, letterGrade: 'A1' }),
    ).rejects.toThrow(/contradicts numericScore 85: the expected band is CBSE-STD 'A2'/);
    expect(
      (await entry(service, undefined, 'ENG', { numericScore: 85, letterGrade: '2' })).letterGrade,
    ).toBe('2');
  });
});
