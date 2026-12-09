import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { inspectPdf } from '@proctira/pdf-lite';
import { describe, expect, it } from 'vitest';

import { assertGradebookAccess, hasGradebookAccess } from './gradebook-access.js';
import { InMemoryGradebookRepository } from './in-memory-repository.js';
import { GradebookService } from './gradebook-service.js';
import { upsertApprovedGrade } from './gradebook-test-setup.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const TENANT_B = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BOARD = '22222222-2222-4222-8222-222222222222';
const STUDENT = '33333333-3333-4333-8333-333333333333';
const SECTION = '44444444-4444-4444-8444-444444444444';
const SCALE = '55555555-5555-4555-8555-555555555555';

describe('GradebookService', () => {
  function setup() {
    process.env.SIS_TRANSCRIPT_DIR = mkdtempSync(join(tmpdir(), 'sis-transcripts-'));
    process.env.TRANSCRIPT_SIGNING_SECRET = 'gradebook-test-transcript-signing-secret';
    process.env.TRANSCRIPT_SIGNING_KMS_KEY_REF = 'env:TRANSCRIPT_SIGNING_SECRET';
    const repo = new InMemoryGradebookRepository();
    repo.seedSection({
      id: SECTION,
      tenantId: TENANT,
      institutionId: '66666666-6666-4666-8666-666666666666',
      academicPeriodId: '77777777-7777-4777-8777-777777777777',
      code: '10-A',
      name: 'Class 10-A',
      status: 'PUBLISHED',
    });
    repo.seedBoard({ id: BOARD, tenantId: TENANT, code: 'CBSE', name: 'CBSE' });
    repo.seedStudent(TENANT, STUDENT);
    repo.seedScale({
      id: SCALE,
      tenantId: TENANT,
      boardId: BOARD,
      code: 'CBSE-9PT',
      name: 'CBSE 9-point',
      scaleType: 'PERCENT_BAND',
      isDefault: true,
      bands: [
        { label: 'A1', minPercent: 91, maxPercent: 100, gradePoints: 10 },
        { label: 'A2', minPercent: 81, maxPercent: 90.99, gradePoints: 9 },
        { label: 'E', minPercent: 0, maxPercent: 32.99, gradePoints: 0 },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    return new GradebookService(repo);
  }

  it('upserts grades, computes GPA, issues versioned transcripts', async () => {
    const service = setup();
    await service.createCreditRule(TENANT, {
      code: 'CORE-1',
      name: 'Core subject',
      credits: 1,
      boardId: BOARD,
    });

    await upsertApprovedGrade(service, TENANT, {
      sectionId: SECTION,
      studentId: STUDENT,
      assessmentCode: 'MATH',
      numericScore: 95,
      creditRuleCode: 'CORE-1',
    });
    await upsertApprovedGrade(service, TENANT, {
      sectionId: SECTION,
      studentId: STUDENT,
      assessmentCode: 'SCI',
      numericScore: 85,
      creditRuleCode: 'CORE-1',
    });

    const { snapshot } = await service.computeGpa(TENANT, {
      studentId: STUDENT,
      boardId: BOARD,
    });
    expect(snapshot.unweightedGpa).toBe(9.5);
    expect(snapshot.weightedGpa).toBe(9.5);
    expect(snapshot.creditsEarned).toBe(2);

    const t1 = await service.issueTranscript(TENANT, {
      studentId: STUDENT,
      gpaSnapshotId: snapshot.id,
    });
    expect(t1.version).toBe(1);
    expect(t1.status).toBe('ISSUED');
    expect(t1.checksumSha256).toHaveLength(64);
    expect(t1.artifactUri).toMatch(/transcript\.pdf$/);
    expect(t1.metadata.artifactKind).toBe('pdf');
    expect(t1.metadata.signingKeyId).toBeTruthy();
    expect(t1.metadata.kmsKeyRef).toBe('env:TRANSCRIPT_SIGNING_SECRET');
    expect(t1.metadata.pdfLitePath).toBeTruthy();
    const pdfBytes = readFileSync(t1.artifactUri!);
    expect(pdfBytes.subarray(0, 8).toString('latin1')).toBe('%PDF-1.4');
    const pdfInfo = inspectPdf(pdfBytes);
    expect(pdfInfo.pageCount).toBe(1);
    expect(pdfInfo.startXrefValid).toBe(true);
    expect(pdfInfo.literalStrings).toContain('Official Transcript');
    expect(pdfInfo.literalStrings).toContain(t1.checksumSha256);
    const download = await service.downloadTranscript(TENANT, t1.id);
    expect(download.contentType).toBe('application/pdf');
    expect(download.body.equals(pdfBytes)).toBe(true);
    expect(download.filename).toBe(`transcript-${STUDENT}-v1.pdf`);

    const t2 = await service.issueTranscript(TENANT, { studentId: STUDENT });
    expect(t2.version).toBe(2);
    expect(t1.checksumSha256).not.toBe(t2.checksumSha256);

    const listed = await service.listTranscripts(TENANT, { studentId: STUDENT });
    expect(listed.map((t) => t.version)).toEqual([2, 1]);

    const audits = service.listAudits(TENANT);
    expect(audits.some((a) => a.action === 'grade.upsert')).toBe(true);
    expect(audits.some((a) => a.action === 'transcript.issue')).toBe(true);
  });

  it('creates report-card job with SUCCEEDED status metadata', async () => {
    const service = setup();
    await upsertApprovedGrade(service, TENANT, {
      sectionId: SECTION,
      studentId: STUDENT,
      assessmentCode: 'ENG',
      numericScore: 92,
    });
    await service.computeGpa(TENANT, { studentId: STUDENT, boardId: BOARD });
    const job = await service.createReportCardJob(TENANT, {
      studentId: STUDENT,
      boardId: BOARD,
    });
    expect(job.jobType).toBe('REPORT_CARD');
    expect(job.status).toBe('SUCCEEDED');
    expect(job.artifactUri).toContain('report-cards');
    expect(job.metadata.checksumSha256).toBeTruthy();
  });

  it('isolates grade entries and transcripts across tenants', async () => {
    const service = setup();
    await upsertApprovedGrade(service, TENANT, {
      sectionId: SECTION,
      studentId: STUDENT,
      assessmentCode: 'MATH',
      numericScore: 90,
    });
    const entriesB = await service.listGradeEntries(TENANT_B, { studentId: STUDENT });
    expect(entriesB).toEqual([]);

    await service.computeGpa(TENANT, { studentId: STUDENT, boardId: BOARD });
    const t = await service.issueTranscript(TENANT, { studentId: STUDENT });
    const listedB = await service.listTranscripts(TENANT_B, { studentId: STUDENT });
    expect(listedB).toEqual([]);
    expect(service.listAudits(TENANT_B)).toEqual([]);
    expect(t.tenantId).toBe(TENANT);
  });
});

describe('gradebook access', () => {
  it('allows teacher grade entry and denies transcript issue', () => {
    expect(hasGradebookAccess(['teacher'], 'grade.entry')).toBe(true);
    expect(hasGradebookAccess(['teacher'], 'transcript.issue')).toBe(false);
    expect(() => assertGradebookAccess(['teacher'], 'transcript.issue')).toThrow(/Forbidden/);
  });

  it('allows registrar transcript issue', () => {
    expect(hasGradebookAccess([{ roleId: 'registrar' }], 'transcript.issue')).toBe(true);
    expect(hasGradebookAccess(['super-admin'], 'transcript.issue')).toBe(true);
  });

  it('allows teacher submit but denies moderate/lock', () => {
    expect(hasGradebookAccess(['teacher'], 'grade.entry')).toBe(true);
    expect(hasGradebookAccess(['teacher'], 'grade.moderate')).toBe(false);
    expect(hasGradebookAccess(['registrar'], 'grade.moderate')).toBe(true);
  });
});

describe('GradebookService G-303 workflow + signing', () => {
  function setup() {
    process.env.SIS_TRANSCRIPT_DIR = mkdtempSync(join(tmpdir(), 'sis-transcripts-'));
    const repo = new InMemoryGradebookRepository();
    repo.seedSection({
      id: SECTION,
      tenantId: TENANT,
      institutionId: '66666666-6666-4666-8666-666666666666',
      academicPeriodId: '77777777-7777-4777-8777-777777777777',
      code: '10-A',
      name: 'Class 10-A',
      status: 'PUBLISHED',
    });
    repo.seedScale({
      id: SCALE,
      tenantId: TENANT,
      boardId: BOARD,
      code: 'CBSE-9PT',
      name: 'CBSE 9-point',
      scaleType: 'PERCENT_BAND',
      isDefault: true,
      bands: [
        { label: 'A1', minPercent: 91, maxPercent: 100, gradePoints: 10 },
        { label: 'A2', minPercent: 81, maxPercent: 90.99, gradePoints: 9 },
        { label: 'E', minPercent: 0, maxPercent: 32.99, gradePoints: 0 },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    return { service: new GradebookService(repo), repo };
  }

  it('runs draft → submit → approve → lock and blocks edits while locked', async () => {
    const { service } = setup();
    const entry = await service.upsertGradeEntry(TENANT, {
      sectionId: SECTION,
      studentId: STUDENT,
      assessmentCode: 'MATH',
      numericScore: 95,
    });
    expect(entry.metadata.workflowStatus).toBe('DRAFT');

    const submitted = await service.transitionGradeEntry(TENANT, entry.id, 'submit');
    expect(submitted.metadata.workflowStatus).toBe('SUBMITTED');

    await expect(
      service.upsertGradeEntry(TENANT, {
        sectionId: SECTION,
        studentId: STUDENT,
        assessmentCode: 'MATH',
        numericScore: 90,
      }),
    ).rejects.toThrow(/SUBMITTED/);

    const approved = await service.transitionGradeEntry(TENANT, entry.id, 'approve');
    expect(approved.metadata.workflowStatus).toBe('APPROVED');

    const locked = await service.transitionGradeEntry(TENANT, entry.id, 'lock');
    expect(locked.metadata.workflowStatus).toBe('LOCKED');
    expect(locked.lockedAt).toBeTruthy();

    await expect(
      service.upsertGradeEntry(TENANT, {
        sectionId: SECTION,
        studentId: STUDENT,
        assessmentCode: 'MATH',
        numericScore: 88,
      }),
    ).rejects.toThrow(/locked/i);

    const audits = service.listAudits(TENANT);
    expect(audits.some((a) => a.action === 'grade.submit')).toBe(true);
    expect(audits.some((a) => a.action === 'grade.lock')).toBe(true);
  });

  it('embeds HMAC signature on issued transcripts', async () => {
    const { service } = setup();
    await upsertApprovedGrade(service, TENANT, {
      sectionId: SECTION,
      studentId: STUDENT,
      assessmentCode: 'MATH',
      numericScore: 95,
    });
    await service.computeGpa(TENANT, { studentId: STUDENT, boardId: BOARD });
    const t = await service.issueTranscript(TENANT, { studentId: STUDENT });
    expect(t.metadata.signatureAlg).toBe('HMAC-SHA256');
    expect(typeof t.metadata.signature).toBe('string');
    expect(String(t.metadata.signature)).toHaveLength(64);
  });
});

describe('GradebookService G-907 rank / comments / publish / audit', () => {
  function setup(repo = new InMemoryGradebookRepository()) {
    repo.seedSection({
      id: SECTION,
      tenantId: TENANT,
      institutionId: '66666666-6666-4666-8666-666666666666',
      academicPeriodId: '77777777-7777-4777-8777-777777777777',
      code: '10-A',
      name: 'Class 10-A',
      status: 'PUBLISHED',
    });
    repo.seedScale({
      id: SCALE,
      tenantId: TENANT,
      boardId: BOARD,
      code: 'CBSE-9PT',
      name: 'CBSE 9-point',
      scaleType: 'PERCENT_BAND',
      isDefault: true,
      bands: [
        { label: 'A1', minPercent: 91, maxPercent: 100, gradePoints: 10 },
        { label: 'A2', minPercent: 81, maxPercent: 90.99, gradePoints: 9 },
        { label: 'E', minPercent: 0, maxPercent: 32.99, gradePoints: 0 },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    return new GradebookService(repo);
  }

  it('publishes grades and lists them for parent reads', async () => {
    const service = setup();
    const entry = await service.upsertGradeEntry(TENANT, {
      sectionId: SECTION,
      studentId: STUDENT,
      assessmentCode: 'MATH',
      numericScore: 95,
      remark: 'Excellent work',
    });
    await service.transitionGradeEntry(TENANT, entry.id, 'submit');
    await service.transitionGradeEntry(TENANT, entry.id, 'approve');
    await service.transitionGradeEntry(TENANT, entry.id, 'lock');
    const published = await service.transitionGradeEntry(TENANT, entry.id, 'publish');
    expect(published.metadata.published).toBe(true);
    expect(published.publishedAt).toBeTruthy();
    const visible = await service.listPublishedGradeEntries(TENANT, { studentId: STUDENT });
    expect(visible).toHaveLength(1);
    expect(visible[0]!.id).toBe(entry.id);
    const audits = await service.listGradeChangeAudits(TENANT, entry.id);
    expect(audits.some((a) => a.action === 'grade.publish')).toBe(true);
  });

  it('CRUD comments bank and ranks a section with CGPA', async () => {
    const service = setup();
    const comment = await service.createCommentsBank(TENANT, {
      gradeBand: 'A1',
      label: 'Outstanding',
      body: 'Consistently exceeds expectations.',
    });
    const listed = await service.listCommentsBank(TENANT, { gradeBand: 'A1' });
    expect(listed.map((c) => c.id)).toContain(comment.id);

    const other = '88888888-8888-4888-8888-888888888888';
    await upsertApprovedGrade(service, TENANT, {
      sectionId: SECTION,
      studentId: STUDENT,
      assessmentCode: 'MATH',
      numericScore: 95,
    });
    await upsertApprovedGrade(service, TENANT, {
      sectionId: SECTION,
      studentId: other,
      assessmentCode: 'MATH',
      numericScore: 85,
    });
    const ranked = await service.computeClassRank(TENANT, { sectionId: SECTION, boardId: BOARD });
    expect(ranked.ranks).toHaveLength(2);
    expect(ranked.ranks[0]!.studentId).toBe(STUDENT);
    expect(ranked.ranks[0]!.classRank).toBe(1);
    expect(ranked.ranks[0]!.cgpa).toBe(10);
    expect(ranked.ranks[1]!.classRank).toBe(2);
    const stored = await service.listClassRanks(TENANT, SECTION);
    expect(stored).toHaveLength(2);
  });

  describe('AIT-T03-003: the stored letter follows the configured scale', () => {
    it('refuses a supplied letter that contradicts the score, naming the score band', async () => {
      const service = setup();
      await expect(
        service.upsertGradeEntry(TENANT, {
          sectionId: SECTION,
          studentId: STUDENT,
          assessmentCode: 'MATH',
          numericScore: 0,
          letterGrade: 'A1',
        }),
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: expect.stringMatching(/contradicts numericScore 0: .*'E'/),
      });
    });

    it('derives the letter from the score when none is supplied', async () => {
      const service = setup();
      const entry = await service.upsertGradeEntry(TENANT, {
        sectionId: SECTION,
        studentId: STUDENT,
        assessmentCode: 'MATH',
        numericScore: 85,
      });
      expect(entry.letterGrade).toBe('A2');
    });

    it('accepts a letter-only entry that is a band label and refuses an unknown one', async () => {
      const service = setup();
      const known = await service.upsertGradeEntry(TENANT, {
        sectionId: SECTION,
        studentId: STUDENT,
        assessmentCode: 'ART',
        letterGrade: 'a2',
      });
      expect(known.letterGrade).toBe('A2');
      await expect(
        service.upsertGradeEntry(TENANT, {
          sectionId: SECTION,
          studentId: STUDENT,
          assessmentCode: 'MUSIC',
          letterGrade: 'ZZ',
        }),
      ).rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });
    });

    it('computes GPA from the score band, not a contradicting letter', async () => {
      // The write path now refuses a contradicting letter, so this is a row stored
      // before that rule: the letter is patched in through the repository.
      const repo = new InMemoryGradebookRepository();
      const service = setup(repo);
      const entry = await upsertApprovedGrade(service, TENANT, {
        sectionId: SECTION,
        studentId: STUDENT,
        assessmentCode: 'MATH',
        numericScore: 0,
      });
      await repo.updateGradeEntry(TENANT, entry.id, { letterGrade: 'A1' });
      const { snapshot } = await service.computeGpa(TENANT, {
        studentId: STUDENT,
        boardId: BOARD,
      });
      expect(snapshot.unweightedGpa).toBe(0);
    });
  });
});
