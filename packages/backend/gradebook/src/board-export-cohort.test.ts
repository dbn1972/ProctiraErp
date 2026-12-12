/**
 * AIT-T13-001: the default board-export cohort is the whole institution.
 *
 * Before the fix the default request scanned only the first 100 enrolled
 * students (national-id order) and silently dropped every board-ready
 * candidate after them (t13: 97 pack rows vs 129 board-ready of 500
 * enrolled). Now the default pack lists every board-ready candidate, an
 * explicit `limit` keeps the first N, and the job's `cohort` metadata says
 * how many were not board-ready or beyond the limit.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { GradebookService } from './gradebook-service.js';
import { InMemoryGradebookRepository } from './in-memory-repository.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const BOARD = '22222222-2222-4222-8222-222222222222';
const INST = '66666666-6666-4666-8666-666666666666';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  delete process.env.SIS_BOARD_EXPORT_DIR;
});

const id = (i: number) => `33333333-3333-4333-8333-${String(i).padStart(12, '0')}`;

/** 150 enrolled candidates; every 3rd is board-ready (all four CBSE subjects graded). */
function setup() {
  const repo = new InMemoryGradebookRepository();
  repo.seedBoard({ id: BOARD, tenantId: TENANT, code: 'CBSE', name: 'CBSE' });
  repo.seedInstitution({
    id: INST,
    tenantId: TENANT,
    boardId: BOARD,
    code: 'CBSE-DEL-01',
    name: 'CBSE Demo',
  });
  const ready: string[] = [];
  for (let i = 1; i <= 150; i += 1) {
    const isReady = i % 3 === 0;
    if (isReady) ready.push(id(i));
    repo.seedExportCandidate({
      studentId: id(i),
      firstName: 'Student',
      lastName: String(i),
      nationalId: `NID-${String(i).padStart(4, '0')}`,
      institutionId: INST,
      grades: (isReady ? ['ENG', 'MATH', 'SCI', 'SST'] : ['ENG']).map((code) => ({
        assessmentCode: code,
        numericScore: 70,
        letterGrade: null,
      })),
      latestTranscript: null,
    });
  }
  const dir = mkdtempSync(join(tmpdir(), 'sis-board-cohort-'));
  dirs.push(dir);
  process.env.SIS_BOARD_EXPORT_DIR = dir;
  return { service: new GradebookService(repo), ready };
}

describe('AIT-T13-001 board export cohort', () => {
  it('the default pack lists every board-ready candidate, including those after the 100th', async () => {
    const { service, ready } = setup();
    const job = await service.createBoardExportJob(TENANT, {
      boardCode: 'CBSE',
      institutionId: INST,
    });
    expect(job.status).toBe('SUCCEEDED');
    expect([...(job.metadata.studentIds as string[])].sort()).toEqual([...ready].sort());
    expect(job.metadata.candidateCount).toBe(50);
    expect(job.metadata.cohort).toEqual({
      enrolledCount: 150,
      consideredCount: 150,
      exportedCount: 50,
      notBoardReadyCount: 100,
      beyondLimitCount: 0,
    });
  });

  it('an explicit limit keeps the first N and reports the candidates beyond it', async () => {
    const { service } = setup();
    const job = await service.createBoardExportJob(TENANT, {
      boardCode: 'CBSE',
      institutionId: INST,
      limit: 100,
    });
    expect(job.metadata.cohort).toEqual({
      enrolledCount: 150,
      consideredCount: 100,
      exportedCount: 33,
      notBoardReadyCount: 67,
      beyondLimitCount: 50,
    });
  });
});
