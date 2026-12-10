/**
 * PRC-M514: board-export and transcript artifacts.
 *  - In a deployed environment there is no /opt/cursor default: the directory
 *    must be configured, or writes and downloads fail closed (503).
 *  - The board-export download accepts only paths that resolve inside the
 *    configured export root. The old guard accepted any path containing
 *    'sis-board-exports' or starting with '/tmp/'.
 *  - Reads are asynchronous (fs.promises.readFile).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BusinessRuleError } from '@proctira/common';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEV_BOARD_EXPORT_DIR,
  boardExportArtifactRoot,
  writeBoardExportArtifacts,
} from './board-export-generator.js';
import { getBoardPack } from './board-pack-registry.js';
import { GradebookService } from './gradebook-service.js';
import { InMemoryGradebookRepository } from './in-memory-repository.js';
import { readReportCardArtifact, writeReportCardArtifact } from './report-card-artifact.js';
import {
  DEV_TRANSCRIPT_ARTIFACT_DIR,
  isPathUnderRoot,
  transcriptArtifactRoot,
} from './transcript-artifact.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const BOARD = '22222222-2222-4222-8222-222222222222';
const INST = '66666666-6666-4666-8666-666666666666';
const STUDENT = '33333333-3333-4333-8333-333333333333';
const ENV_KEYS = [
  'NODE_ENV',
  'APP_ENV',
  'DEPLOY_ENV',
  'SIS_BOARD_EXPORT_DIR',
  'SIS_TRANSCRIPT_DIR',
] as const;

let saved: Record<string, string | undefined>;
const cleanup: string[] = [];

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.NODE_ENV = 'test';
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  while (cleanup.length > 0) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
}

describe('artifact roots fail closed when deployed (PRC-M514)', () => {
  it('board exports and transcripts need a configured directory in production', () => {
    process.env.NODE_ENV = 'production';
    expect(() => boardExportArtifactRoot()).toThrow(
      expect.objectContaining({ code: 'ARTIFACT_STORAGE_NOT_CONFIGURED', statusCode: 503 }),
    );
    expect(() => transcriptArtifactRoot()).toThrow(
      expect.objectContaining({ code: 'ARTIFACT_STORAGE_NOT_CONFIGURED', statusCode: 503 }),
    );
  });

  it('APP_ENV=staging is deployed even with NODE_ENV=development', () => {
    process.env.NODE_ENV = 'development';
    process.env.APP_ENV = 'staging';
    expect(() => boardExportArtifactRoot()).toThrow(
      expect.objectContaining({ code: 'ARTIFACT_STORAGE_NOT_CONFIGURED' }),
    );
  });

  it('a board export write in production without SIS_BOARD_EXPORT_DIR writes nothing', () => {
    process.env.NODE_ENV = 'production';
    expect(() =>
      writeBoardExportArtifacts({
        jobId: 'job-1',
        tenantId: TENANT,
        boardId: BOARD,
        institutionId: INST,
        institutionCode: 'C',
        institutionName: 'N',
        affiliationCode: 'A',
        centreCode: 'X',
        pack: getBoardPack('CBSE')!,
        candidates: [],
      }),
    ).toThrow(expect.objectContaining({ statusCode: 503 }));
  });

  it('uses the configured directories when deployed', () => {
    process.env.NODE_ENV = 'production';
    process.env.SIS_BOARD_EXPORT_DIR = '/var/lib/proctira/board-exports';
    process.env.SIS_TRANSCRIPT_DIR = '/var/lib/proctira/transcripts';
    expect(boardExportArtifactRoot()).toBe('/var/lib/proctira/board-exports');
    expect(transcriptArtifactRoot()).toBe('/var/lib/proctira/transcripts');
  });

  it('dev/test keeps the /opt/cursor defaults', () => {
    expect(boardExportArtifactRoot()).toBe(DEV_BOARD_EXPORT_DIR);
    expect(transcriptArtifactRoot()).toBe(DEV_TRANSCRIPT_ARTIFACT_DIR);
  });
});

describe('isPathUnderRoot (PRC-M514)', () => {
  it('accepts only paths strictly inside the root', () => {
    const root = '/var/lib/proctira/board-exports';
    expect(isPathUnderRoot(`${root}/CBSE/job/pack.json`, root)).toBe(true);
    expect(isPathUnderRoot(`${root}/../secrets.json`, root)).toBe(false);
    expect(isPathUnderRoot(`${root}/CBSE/../../x`, root)).toBe(false);
    expect(isPathUnderRoot('/tmp/x', root)).toBe(false);
    expect(isPathUnderRoot(`${root}-evil/pack.json`, root)).toBe(false);
    expect(isPathUnderRoot('/opt/sis-board-exports/pack.json', root)).toBe(false);
    expect(isPathUnderRoot(root, root)).toBe(false);
  });
});

describe('board export download guard (PRC-M514)', () => {
  async function succeededJob() {
    const repo = new InMemoryGradebookRepository();
    repo.seedBoard({ id: BOARD, tenantId: TENANT, code: 'CBSE', name: 'CBSE' });
    repo.seedInstitution({
      id: INST,
      tenantId: TENANT,
      boardId: BOARD,
      code: 'CBSE-DEL-01',
      name: 'CBSE Demo',
    });
    for (const [id, codeType, codeValue] of [
      ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'AFFILIATION', 'CBSE-AFF-M514'],
      ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'CENTRE', 'CBSE-CTR-M514'],
    ] as const) {
      repo.seedBoardCode({
        id,
        tenantId: TENANT,
        boardId: BOARD,
        institutionId: INST,
        codeType,
        codeValue,
        label: codeType,
      });
    }
    repo.seedExportCandidate({
      studentId: STUDENT,
      firstName: 'Student',
      lastName: 'One',
      nationalId: 'NID-M514',
      institutionId: INST,
      grades: [
        { assessmentCode: 'ENG', numericScore: 88, letterGrade: null },
        { assessmentCode: 'MATH', numericScore: 95, letterGrade: null },
        { assessmentCode: 'SCI', numericScore: 84, letterGrade: null },
        { assessmentCode: 'SST', numericScore: 79, letterGrade: null },
      ],
      latestTranscript: { version: 1, checksumSha256: 'abc', issuedAt: new Date().toISOString() },
    });
    const root = tempDir('m514-exports-');
    process.env.SIS_BOARD_EXPORT_DIR = root;
    const service = new GradebookService(repo);
    const job = await service.createBoardExportJob(TENANT, {
      boardId: BOARD,
      institutionId: INST,
      studentIds: [STUDENT],
    });
    expect(job.status).toBe('SUCCEEDED');
    return { repo, service, job, root };
  }

  /** A readable file the old guard accepted: under /tmp/ and named 'sis-board-exports'. */
  function foreignFile(): string {
    const dir = tempDir('sis-board-exports-foreign-');
    mkdirSync(join(dir, 'x'), { recursive: true });
    const file = join(dir, 'x', 'marksheet.csv');
    writeFileSync(file, 'foreign,secret\n');
    return file;
  }

  it('serves an artifact inside the configured root', async () => {
    const { service, job } = await succeededJob();
    const file = await service.downloadBoardExport(TENANT, job.id, 'csv');
    expect(file.body.toString('utf8')).toContain('NID-M514');
  });

  it.each([
    ['a /tmp/ path outside the root', () => foreignFile()],
    ['a ../ path that climbs out of the root', (root: string) => `${root}/CBSE/../../escape.csv`],
  ])('refuses %s', async (_label, pathFor) => {
    const { repo, service, job, root } = await succeededJob();
    const path = pathFor(root);
    await repo.updateExportJob(TENANT, job.id, {
      metadata: { ...job.metadata, marksheetCsvPath: path },
    });
    await expect(service.downloadBoardExport(TENANT, job.id, 'csv')).rejects.toBeInstanceOf(
      BusinessRuleError,
    );
  });
});

describe('report-card artifact read is asynchronous (PRC-M514)', () => {
  it('readReportCardArtifact returns a promise of the stored bytes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sis-report-cards-'));
    const saved = process.env.SIS_REPORT_CARD_DIR;
    process.env.SIS_REPORT_CARD_DIR = root;
    try {
      const jobId = '55555555-5555-4555-8555-555555555555';
      writeReportCardArtifact(TENANT, jobId, '<p>card</p>');
      const pending = readReportCardArtifact(TENANT, jobId);
      // A synchronous readFileSync returned a Buffer and blocked the event loop.
      expect(pending).toBeInstanceOf(Promise);
      expect((await pending).toString('utf8')).toBe('<p>card</p>');
    } finally {
      if (saved === undefined) delete process.env.SIS_REPORT_CARD_DIR;
      else process.env.SIS_REPORT_CARD_DIR = saved;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
