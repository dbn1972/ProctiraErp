import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import {
  AppError,
  BusinessRuleError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
  isProductionLike,
  isSchoolBoundPrincipal,
  principalInstitutions,
} from '@proctira/common';

import { boardExportArtifactRoot, writeBoardExportArtifacts } from './board-export-generator.js';
import {
  assertBoardExportCompleteness,
  validateBoardExportCompleteness,
} from './board-export-validation.js';
import { getBoardPack, listBoardPacks, type BoardPackCode } from './board-pack-registry.js';
import {
  InMemoryGradebookExtrasStore,
  type CommentsBankRecord,
  type GradebookExtrasStore,
} from './extras-store.js';
import {
  computeClassRanks,
  computeGpaSnapshot,
  resolveBandFromLetter,
  resolveBandFromPercent,
  type CourseGradeInput,
  type GpaPolicy,
} from './gpa-engine.js';
import {
  isGradePublished,
  readGradeWorkflowStatus,
  transitionGradeWorkflow,
  type GradeWorkflowAction,
} from './grade-workflow.js';
import { hasInstitutionWideGradeWriteRole } from './gradebook-access.js';
import { GradeLockedError, ReferenceNotFoundError } from './gradebook-errors.js';
import type {
  CreditRuleEntity,
  ExportJobEntity,
  GpaSnapshotEntity,
  GradeEntryEntity,
  GradebookRepository,
  GradebookSectionMembership,
  ListGradeEntriesFilter,
  ListSectionsFilter,
  ListTranscriptsFilter,
  SectionSummary,
  TranscriptIssuanceEntity,
} from './gradebook-repository.js';
import {
  escapeReportCardHtml,
  readReportCardArtifact,
  writeReportCardArtifact,
} from './report-card-artifact.js';
import type {
  ComputeGpaInput,
  CreateBoardExportJobInput,
  CreateCreditRuleInput,
  CreateReportCardJobInput,
  ComputeClassRankInput,
  IssueTranscriptInput,
  UpsertCommentsBankInput,
  UpsertGradeEntryInput,
} from './schemas.js';
import {
  createBoardExportDownloadToken,
  signTranscriptChecksumWithMaterial,
  verifyBoardExportDownloadToken,
  type BoardExportSignedDownload,
} from './signed-download.js';
import {
  isPathUnderRoot,
  transcriptArtifactRoot,
  buildTranscriptArtifacts,
  persistTranscriptArtifacts,
  transcriptArtifactPaths,
} from './transcript-artifact.js';

export interface GradebookAuditEntry {
  id: string;
  tenantId: string;
  action: string;
  entityType: string;
  entityId: string;
  actorId: string | null;
  at: string;
  details: Record<string, unknown>;
}

/** PRC-M268: a grade counts toward GPA once approved (approved, locked or published). */
function isApprovedGradeEntry(entry: GradeEntryEntity): boolean {
  const status = readGradeWorkflowStatus(entry.metadata, entry.lockedAt, entry.publishedAt);
  return status === 'APPROVED' || status === 'LOCKED' || status === 'PUBLISHED';
}

function nowIso(): string {
  return new Date().toISOString();
}

function actorId(requestUser?: { id?: string; sub?: string }): string | null {
  return requestUser?.id ?? requestUser?.sub ?? null;
}

const BOARD_EXPORT_JOB_TYPE = 'MARKSHEET_PACK';
/** PRC-M270: a RUNNING board export older than this is considered abandoned and re-claimable. */
const BOARD_EXPORT_LEASE_MS = 10 * 60 * 1000;

/**
 * PRC-H065: `metadata.prep.candidates` holds the full export cohort (names, national IDs, marks)
 * so an async worker can build the pack. It is internal worker state and must never leave the
 * service through list/get/create responses.
 */
export function toPublicBoardExportJob(job: ExportJobEntity): ExportJobEntity {
  if (!job.metadata || !('prep' in job.metadata)) return job;
  const { prep: _prep, ...metadata } = job.metadata;
  return { ...job, metadata };
}

/**
 * PRC-M266: durable writer for gradebook audit events (transcript issue,
 * board export create/download, report cards, grade workflow). Wired by the
 * gateway to the shared hash-chained audit log; awaited so a failed write
 * surfaces as an error instead of being silently dropped.
 */
export type GradebookAuditSink = (entry: GradebookAuditEntry) => Promise<void>;

/** In-process mirror cap (listAudits) — the durable sink is the system of record. */
export const GRADEBOOK_AUDIT_MEMORY_CAP = 1000;

/**
 * PRC-H066: the authenticated caller of a grade write. Routes pass `request.user`; the
 * section-scope checks run whenever an actor is supplied. Internal/system callers that pass no
 * actor (tests, workers) keep the legacy unscoped behaviour.
 */
export type GradeWriteActor = {
  id?: string;
  sub?: string;
  roles?: unknown;
  institutions?: unknown;
};

/** PRC-H066: optional staff→institution assignment check (staff_assignments, active today). */
export type StaffActiveAssignmentCheck = (
  tenantId: string,
  staffId: string,
  institutionId: string,
) => Promise<boolean>;

export interface GradebookServiceOptions {
  auditSink?: GradebookAuditSink | null;
  /** PRC-H066: teacher-section / student-enrollment lookups for grade writes. */
  sectionMembership?: GradebookSectionMembership | null;
  /** PRC-H066: when set, a section teacher must also hold an active assignment at the school. */
  staffHasActiveAssignmentAt?: StaffActiveAssignmentCheck | null;
  /** Defaults to `process.env.NODE_ENV`; production-like envs fail closed without membership. */
  nodeEnv?: string;
}

type GradeWriteKind = 'entry' | 'submit' | 'moderate';

export class GradebookService {
  private auditLog: GradebookAuditEntry[] = [];
  private readonly extras: GradebookExtrasStore;
  private readonly auditSink: GradebookAuditSink | null;
  private readonly sectionMembership: GradebookSectionMembership | null;
  private readonly staffHasActiveAssignmentAt: StaffActiveAssignmentCheck | null;
  private readonly nodeEnv: string | undefined;

  constructor(
    private readonly repo: GradebookRepository,
    extras?: GradebookExtrasStore,
    options: GradebookServiceOptions = {},
  ) {
    this.extras = extras ?? new InMemoryGradebookExtrasStore();
    this.auditSink = options.auditSink ?? null;
    this.sectionMembership = options.sectionMembership ?? null;
    this.staffHasActiveAssignmentAt = options.staffHasActiveAssignmentAt ?? null;
    this.nodeEnv = 'nodeEnv' in options ? options.nodeEnv : process.env.NODE_ENV;
  }

  /**
   * PRC-H066: authorise a grade write against the grade's section.
   *  1. School-bound principals may only write grades of sections in their institutions.
   *  2. Teacher-only roles must be the section's assigned teacher (primary teacher or active
   *     meeting teacher) and, when wired, hold an active staff assignment at that school.
   *     Registrar/principal/admin-class roles (roleId match) are institution-wide.
   *  3. Entry upsert and submit require the student to be enrolled in the section.
   * Returns the section so callers do not re-read it.
   */
  private async assertGradeWriteScope(
    tenantId: string,
    actor: GradeWriteActor,
    sectionId: string | null,
    studentId: string,
    kind: GradeWriteKind,
  ): Promise<SectionSummary | null> {
    const institutionWide = hasInstitutionWideGradeWriteRole(actor.roles);
    const schoolBound = isSchoolBoundPrincipal(actor);
    if (!sectionId) {
      if (kind === 'entry') {
        throw new ValidationError('sectionId is required for grade entry');
      }
      // Legacy section-less rows: only tenant-wide (not school-bound) institution-wide roles
      // may move them, since no school or teacher binding can be established.
      if (institutionWide && !schoolBound) return null;
      throw new ForbiddenError(
        'Grade entry has no section; it cannot be transitioned by this role',
      );
    }
    const section = await this.repo.getSection(tenantId, sectionId);
    if (!section) {
      throw new NotFoundError(`Section ${sectionId} not found`);
    }
    if (schoolBound && !principalInstitutions(actor).includes(section.institutionId)) {
      throw new ForbiddenError('Forbidden: section belongs to an institution outside your scope');
    }
    const needsTeacher = !institutionWide;
    const needsEnrollment = kind === 'entry' || kind === 'submit';
    if (!needsTeacher && !needsEnrollment) return section;

    const membership = this.sectionMembership;
    if (!membership) {
      if (isProductionLike(this.nodeEnv)) {
        throw new AppError(
          'Grade write scope lookup is not configured; grade writes are unavailable',
          'SERVICE_UNAVAILABLE',
          503,
        );
      }
      return section;
    }

    if (needsTeacher) {
      const principalIds = [actor.id, actor.sub].filter(
        (id): id is string => typeof id === 'string' && id.length > 0,
      );
      const staffIds = principalIds.length
        ? await membership.listTeacherStaffIdsForSection(tenantId, section.id, principalIds)
        : [];
      if (staffIds.length === 0) {
        throw new ForbiddenError('Forbidden: you are not an assigned teacher of this section');
      }
      const assignmentCheck = this.staffHasActiveAssignmentAt;
      if (assignmentCheck) {
        let assigned = false;
        for (const staffId of staffIds) {
          if (await assignmentCheck(tenantId, staffId, section.institutionId)) {
            assigned = true;
            break;
          }
        }
        if (!assigned) {
          throw new ForbiddenError(
            'Forbidden: no active staff assignment at the institution of this section',
          );
        }
      }
    }

    if (needsEnrollment) {
      const enrolled = await membership.isStudentEnrolledInSection(tenantId, section.id, studentId);
      if (!enrolled) {
        throw new BusinessRuleError(
          `Student ${studentId} is not enrolled in section ${section.id}`,
        );
      }
    }
    return section;
  }

  private async assertTransitionScope(
    tenantId: string,
    entry: GradeEntryEntity,
    action: GradeWorkflowAction,
    actor: GradeWriteActor,
  ): Promise<void> {
    await this.assertGradeWriteScope(
      tenantId,
      actor,
      entry.sectionId,
      entry.studentId,
      action === 'submit' ? 'submit' : 'moderate',
    );
  }

  listAudits(tenantId: string): GradebookAuditEntry[] {
    return this.auditLog.filter((row) => row.tenantId === tenantId);
  }

  async listGradeChangeAudits(tenantId: string, gradeEntryId?: string) {
    return this.extras.listAudits(tenantId, gradeEntryId);
  }

  private async recordAudit(entry: Omit<GradebookAuditEntry, 'id' | 'at'>): Promise<void> {
    const row: GradebookAuditEntry = { id: randomUUID(), at: nowIso(), ...entry };
    this.auditLog.push(row);
    if (this.auditLog.length > GRADEBOOK_AUDIT_MEMORY_CAP) {
      this.auditLog = this.auditLog.slice(-GRADEBOOK_AUDIT_MEMORY_CAP);
    }
    if (this.auditSink) await this.auditSink(row);
  }

  private persistGradeChange(entry: {
    tenantId: string;
    gradeEntryId: string;
    action: string;
    fromStatus?: string | null;
    toStatus?: string | null;
    fromNumericScore?: number | null;
    toNumericScore?: number | null;
    fromLetterGrade?: string | null;
    toLetterGrade?: string | null;
    actorId: string | null;
    details?: Record<string, unknown>;
  }): void {
    // W1-DATA-14: Postgres trigger writes grade_change_audit; skip app INSERT.
    if (this.repo.writesAuditViaDatabase || this.extras.writesAuditViaDatabase) {
      return;
    }
    const row = {
      id: randomUUID(),
      tenantId: entry.tenantId,
      gradeEntryId: entry.gradeEntryId,
      action: entry.action,
      fromStatus: entry.fromStatus ?? null,
      toStatus: entry.toStatus ?? null,
      fromNumericScore: entry.fromNumericScore ?? null,
      toNumericScore: entry.toNumericScore ?? null,
      fromLetterGrade: entry.fromLetterGrade ?? null,
      toLetterGrade: entry.toLetterGrade ?? null,
      actorId: entry.actorId,
      details: entry.details ?? {},
      createdAt: nowIso(),
    };
    void this.extras.appendAudit(row).catch(() => {
      // In-memory listAudits remains the fallback when 032 is not applied.
    });
  }

  listSections(tenantId: string, filter?: ListSectionsFilter) {
    return this.repo.listSections(tenantId, filter);
  }

  listGradeEntries(tenantId: string, filter?: ListGradeEntriesFilter) {
    return this.repo.listGradeEntries(tenantId, filter);
  }

  async listPublishedGradeEntries(tenantId: string, filter?: ListGradeEntriesFilter) {
    const rows = await this.repo.listGradeEntries(tenantId, filter);
    return rows.filter((row) => isGradePublished(row.metadata, row.publishedAt));
  }

  listCreditRules(tenantId: string, boardId?: string) {
    return this.repo.listCreditRules(tenantId, boardId);
  }

  listGradingScales(tenantId: string, boardId?: string) {
    return this.repo.listGradingScales(tenantId, boardId);
  }

  listGpaSnapshots(tenantId: string, studentId: string) {
    return this.repo.listGpaSnapshots(tenantId, studentId);
  }

  listTranscripts(tenantId: string, filter?: ListTranscriptsFilter) {
    return this.repo.listTranscripts(tenantId, filter);
  }

  listReportCardJobs(tenantId: string) {
    return this.repo.listExportJobs(tenantId, 'REPORT_CARD');
  }

  async getReportCardJob(tenantId: string, id: string) {
    const job = await this.repo.getExportJob(tenantId, id);
    // Only REPORT_CARD jobs are served here (other job types carry other payloads).
    return job && job.jobType === 'REPORT_CARD' ? job : null;
  }

  /** PRC-M265: authorised download of a persisted report-card artifact. */
  async downloadReportCard(
    tenantId: string,
    jobId: string,
  ): Promise<{ job: ExportJobEntity; filename: string; contentType: string; body: Buffer }> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobId)) {
      throw new NotFoundError('Report card job not found');
    }
    const job = await this.getReportCardJob(tenantId, jobId);
    if (!job) throw new NotFoundError('Report card job not found');
    if (job.status !== 'SUCCEEDED') {
      throw new BusinessRuleError(`Report card job is ${job.status}; download needs SUCCEEDED`);
    }
    let body: Buffer;
    try {
      body = await readReportCardArtifact(tenantId, jobId);
    } catch {
      throw new NotFoundError('Report card artifact missing');
    }
    const checksum = createHash('sha256').update(body).digest('hex');
    if (checksum !== job.metadata.checksumSha256) {
      throw new BusinessRuleError('Report card artifact checksum mismatch');
    }
    return {
      job,
      filename: `report-card-${jobId}.html`,
      contentType: 'text/html; charset=utf-8',
      body,
    };
  }

  getTranscript(tenantId: string, id: string) {
    return this.repo.getTranscript(tenantId, id);
  }

  /**
   * Returns the issued transcript artifact (G-716). `pdf` is the default and
   * the canonical artifact; `html` and `json` remain for compatibility.
   */
  async downloadTranscript(
    tenantId: string,
    id: string,
    format: 'pdf' | 'html' | 'json' = 'pdf',
    opts?: { actorId?: string | null },
  ): Promise<{ filename: string; contentType: string; body: Buffer; checksumSha256: string }> {
    const row = await this.repo.getTranscript(tenantId, id);
    if (!row) throw new NotFoundError(`Transcript ${id} not found`);
    const meta = row.metadata ?? {};
    const pick = (key: string): string | null => (typeof meta[key] === 'string' ? meta[key] : null);
    const target =
      format === 'html'
        ? { path: pick('pdfLitePath'), ext: 'html', contentType: 'text/html; charset=utf-8' }
        : format === 'json'
          ? { path: pick('jsonPath'), ext: 'json', contentType: 'application/json; charset=utf-8' }
          : {
              path: pick('pdfPath') ?? row.artifactUri,
              ext: 'pdf',
              contentType: 'application/pdf',
            };
    if (!target.path) throw new NotFoundError(`Transcript ${format} artifact missing`);
    // PRC-M514: only paths inside the configured artifact root (no /tmp/ allowance).
    if (!isPathUnderRoot(target.path, transcriptArtifactRoot())) {
      throw new BusinessRuleError('Artifact path rejected');
    }
    let body: Buffer;
    try {
      body = await readFile(target.path);
    } catch {
      throw new NotFoundError(`Transcript ${format} artifact missing on disk`);
    }
    // PRC-M266: every transcript download is audited with actor + format.
    await this.recordAudit({
      tenantId,
      action: 'transcript.download',
      entityType: 'transcript_issuance',
      entityId: row.id,
      actorId: opts?.actorId ?? null,
      details: { studentId: row.studentId, version: row.version, format },
    });
    return {
      filename: `transcript-${row.studentId}-v${row.version}.${target.ext}`,
      contentType: target.contentType,
      body,
      checksumSha256: row.checksumSha256 ?? '',
    };
  }

  listBoardPackRegistry() {
    return listBoardPacks();
  }

  listBoards(tenantId: string) {
    return this.repo.listBoards(tenantId);
  }

  listInstitutionsByBoard(tenantId: string, boardId: string) {
    return this.repo.listInstitutionsByBoard(tenantId, boardId);
  }

  async listBoardExportJobs(tenantId: string) {
    const rows = await this.repo.listExportJobs(tenantId, BOARD_EXPORT_JOB_TYPE);
    return rows.map(toPublicBoardExportJob);
  }

  async getBoardExportJob(tenantId: string, id: string) {
    const job = await this.repo.getExportJob(tenantId, id);
    return job ? toPublicBoardExportJob(job) : null;
  }

  async createCreditRule(tenantId: string, input: CreateCreditRuleInput) {
    // FKB-015: the board must be this tenant's; another tenant's board and an unknown id
    // give the same 404 (the id-only FK would accept another tenant's board).
    if (input.boardId && !(await this.repo.getBoard(tenantId, input.boardId))) {
      throw new NotFoundError(`Board with id '${input.boardId}' not found`);
    }
    const existing = await this.repo.getCreditRuleByCode(tenantId, input.code);
    if (existing) {
      throw new ValidationError(`Credit rule code ${input.code} already exists`);
    }
    const now = nowIso();
    const row: CreditRuleEntity = {
      id: randomUUID(),
      tenantId,
      boardId: input.boardId ?? null,
      code: input.code,
      name: input.name,
      credits: input.credits,
      metadata: (input.metadata as Record<string, unknown>) ?? {},
      createdAt: now,
      updatedAt: now,
    };
    return this.repo.createCreditRule(row);
  }

  /** AIT-T03-003: board of a grade entry, from section -> institution -> board. */
  private async entryBoardId(tenantId: string, sectionId: string | null): Promise<string | null> {
    if (!sectionId) return null;
    const section = await this.repo.getSection(tenantId, sectionId);
    if (!section) return null;
    const institution = await this.repo.getInstitution(tenantId, section.institutionId);
    // institutions.board_id is nullable; the row mapper turns NULL into 'null'.
    const boardId = institution?.boardId;
    return boardId && boardId !== 'null' ? boardId : null;
  }

  /**
   * AIT-T03-003 / PRC-M515 letter rule (owner-delegated decision 2026-11-26). The scale is
   * the entry board's default scale (section -> institution -> board); with no board, the
   * tenant's only scale or only default scale. upsertGradeEntry first runs
   * assertLetterGradeOnTenantScale, so a letter on none of the tenant's scales is already
   * a 400. On the entry's scale:
   *   - a supplied letter that is not a band label of that scale is refused (400), with or
   *     without a score;
   *   - a supplied letter that is a band label but not the band containing the score is
   *     refused (400, naming the expected band); it is never replaced;
   *   - a score with no letter stores the band that contains the score;
   *   - a letter-only entry stores the band label.
   * With no board and several default scales, no letter is derived from a score; a
   * supplied letter is kept only if it is the score's band on a tenant scale where it is a
   * band, and refused (400, naming the expected bands) otherwise. A tenant, or a board,
   * with no scale bands keeps the supplied letter unchanged (no rule is invented).
   */
  private async resolveEntryLetter(
    tenantId: string,
    sectionId: string | null,
    numericScore: number | null,
    letterGrade: string | null,
  ): Promise<string | null> {
    const scales = (await this.repo.listGradingScales(tenantId)).filter(
      (scale) => scale.bands.length > 0,
    );
    if (scales.length === 0) return letterGrade;
    const boardId = await this.entryBoardId(tenantId, sectionId);
    let scale: (typeof scales)[number] | null = null;
    if (boardId) {
      const boardScales = scales.filter((row) => row.boardId === boardId);
      if (boardScales.length === 0) return letterGrade;
      scale = boardScales.find((row) => row.isDefault) ?? boardScales[0]!;
    } else {
      const defaults = scales.filter((row) => row.isDefault);
      if (scales.length === 1) scale = scales[0]!;
      else if (defaults.length === 1) scale = defaults[0]!;
    }
    if (scale) {
      const supplied = letterGrade ? resolveBandFromLetter(letterGrade, scale.bands) : null;
      if (letterGrade && !supplied) {
        throw new ValidationError(
          `letterGrade '${letterGrade}' is not a band of the configured grading scale`,
        );
      }
      if (numericScore == null) return supplied?.label ?? null;
      const expected = resolveBandFromPercent(numericScore, scale.bands);
      if (supplied && supplied.label !== expected?.label) {
        throw new ValidationError(
          `letterGrade '${letterGrade ?? ''}' contradicts numericScore ${numericScore}: the expected band on grading scale ${scale.code} is ${expected ? `'${expected.label}'` : 'none'}`,
        );
      }
      return expected?.label ?? null;
    }
    if (numericScore != null) {
      if (!letterGrade) return null;
      const expected: string[] = [];
      for (const candidate of scales) {
        const supplied = resolveBandFromLetter(letterGrade, candidate.bands);
        if (!supplied) continue;
        const band = resolveBandFromPercent(numericScore, candidate.bands);
        if (band?.label === supplied.label) return supplied.label;
        expected.push(`${candidate.code} '${band?.label ?? 'none'}'`);
      }
      throw new ValidationError(
        expected.length > 0
          ? `letterGrade '${letterGrade}' contradicts numericScore ${numericScore}: the expected band is ${expected.join(', ')}`
          : `letterGrade '${letterGrade}' is not a band of the configured grading scale`,
      );
    }
    for (const candidate of scales) {
      const band = resolveBandFromLetter(letterGrade ?? '', candidate.bands);
      if (band) return band.label;
    }
    throw new ValidationError(
      `letterGrade '${letterGrade ?? ''}' is not a band of the configured grading scale`,
    );
  }

  /**
   * PRC-M515: a letter grade must be a band label on one of the tenant's grading scales
   * when the tenant has configured any. With no scale bands the free-text behaviour is
   * kept (no default rule is invented).
   */
  private async assertLetterGradeOnTenantScale(
    tenantId: string,
    letterGrade: string,
  ): Promise<void> {
    const scales = await this.repo.listGradingScales(tenantId);
    const labels = new Set(
      scales.flatMap((scale) => scale.bands.map((band) => band.label.trim().toLowerCase())),
    );
    if (labels.size === 0) return;
    if (!labels.has(letterGrade.trim().toLowerCase())) {
      throw new ValidationError(
        `letterGrade ${letterGrade} is not a band on this school's grading scales`,
      );
    }
  }

  async upsertGradeEntry(
    tenantId: string,
    input: UpsertGradeEntryInput,
    user?: GradeWriteActor,
  ): Promise<GradeEntryEntity> {
    if (input.numericScore == null && !input.letterGrade) {
      throw new ValidationError('numericScore or letterGrade is required');
    }
    if (input.letterGrade) await this.assertLetterGradeOnTenantScale(tenantId, input.letterGrade);
    if (user) {
      // PRC-H066: sectionId required; teacher must teach it; student must be enrolled in it.
      await this.assertGradeWriteScope(
        tenantId,
        user,
        input.sectionId ?? null,
        input.studentId,
        'entry',
      );
    } else if (input.sectionId) {
      const section = await this.repo.getSection(tenantId, input.sectionId);
      if (!section) {
        throw new NotFoundError(`Section ${input.sectionId} not found`);
      }
    }

    const letterGrade = await this.resolveEntryLetter(
      tenantId,
      input.sectionId ?? null,
      input.numericScore ?? null,
      input.letterGrade ?? null,
    );

    const existing = await this.repo.findGradeEntry(tenantId, {
      studentId: input.studentId,
      sectionId: input.sectionId ?? null,
      assessmentCode: input.assessmentCode ?? null,
    });

    if (existing?.lockedAt) {
      throw new GradeLockedError(`Grade entry ${existing.id} is locked`);
    }
    if (existing) {
      const workflow = readGradeWorkflowStatus(
        existing.metadata,
        existing.lockedAt,
        existing.publishedAt,
      );
      if (
        workflow === 'SUBMITTED' ||
        workflow === 'APPROVED' ||
        workflow === 'LOCKED' ||
        workflow === 'PUBLISHED'
      ) {
        throw new BusinessRuleError(
          `Grade entry ${existing.id} is ${workflow}; reopen or wait for moderation before editing`,
        );
      }
    }

    const now = nowIso();
    const priorWorkflow = existing
      ? readGradeWorkflowStatus(existing.metadata, existing.lockedAt, existing.publishedAt)
      : 'DRAFT';
    const metadata: Record<string, unknown> = {
      ...(existing?.metadata ?? {}),
      ...((input.metadata as Record<string, unknown>) ?? {}),
      ...(input.creditRuleCode ? { creditRuleCode: input.creditRuleCode } : {}),
      ...(input.remark != null ? { remark: input.remark } : {}),
      ...(input.commentBankId != null ? { commentBankId: input.commentBankId } : {}),
      workflowStatus: priorWorkflow === 'REJECTED' || !existing ? 'DRAFT' : priorWorkflow,
      published: false,
    };

    if (existing) {
      const updated = await this.repo.updateGradeEntry(
        tenantId,
        existing.id,
        {
          numericScore: input.numericScore ?? null,
          letterGrade,
          sectionId: input.sectionId ?? existing.sectionId,
          assessmentCode: input.assessmentCode ?? existing.assessmentCode,
          enteredBy: actorId(user),
          enteredAt: now,
          metadata,
          updatedAt: now,
        },
        { action: 'grade.upsert', actorId: actorId(user) },
        // PRC-M264: lost-update / lock-race guard (409 if changed or locked meanwhile).
        { expectedUpdatedAt: existing.updatedAt, requireUnlocked: true },
      );
      if (!updated) throw new NotFoundError(`Grade entry ${existing.id} not found`);
      await this.recordAudit({
        tenantId,
        action: 'grade.upsert',
        entityType: 'grade_entry',
        entityId: updated.id,
        actorId: actorId(user),
        details: { studentId: input.studentId, mode: 'update' },
      });
      this.persistGradeChange({
        tenantId,
        gradeEntryId: updated.id,
        action: 'grade.upsert',
        fromStatus: priorWorkflow,
        toStatus: String(metadata.workflowStatus),
        fromNumericScore: existing.numericScore,
        toNumericScore: updated.numericScore,
        fromLetterGrade: existing.letterGrade,
        toLetterGrade: updated.letterGrade,
        actorId: actorId(user),
        details: { mode: 'update' },
      });
      return updated;
    }

    const created = await this.repo.createGradeEntry(
      {
        id: randomUUID(),
        tenantId,
        sectionId: input.sectionId ?? null,
        studentId: input.studentId,
        assessmentCode: input.assessmentCode ?? null,
        numericScore: input.numericScore ?? null,
        letterGrade,
        enteredBy: actorId(user),
        enteredAt: now,
        lockedAt: null,
        publishedAt: null,
        metadata,
        createdAt: now,
        updatedAt: now,
      },
      { action: 'grade.upsert', actorId: actorId(user) },
    );
    await this.recordAudit({
      tenantId,
      action: 'grade.upsert',
      entityType: 'grade_entry',
      entityId: created.id,
      actorId: actorId(user),
      details: { studentId: input.studentId, mode: 'create' },
    });
    this.persistGradeChange({
      tenantId,
      gradeEntryId: created.id,
      action: 'grade.upsert',
      fromStatus: null,
      toStatus: 'DRAFT',
      toNumericScore: created.numericScore,
      toLetterGrade: created.letterGrade,
      actorId: actorId(user),
      details: { mode: 'create' },
    });
    return created;
  }

  /**
   * G-303 — publish/moderation/lock transitions for a grade entry.
   */
  async transitionGradeEntry(
    tenantId: string,
    entryId: string,
    action: GradeWorkflowAction,
    user?: GradeWriteActor,
    reason?: string | null,
  ): Promise<GradeEntryEntity> {
    const entry = await this.repo.getGradeEntry(tenantId, entryId);
    if (!entry) {
      throw new NotFoundError(`Grade entry ${entryId} not found`);
    }
    // PRC-H066: the caller must be in scope for the entry's section (and, on submit, the
    // student must still be enrolled in it).
    if (user) await this.assertTransitionScope(tenantId, entry, action, user);
    const current = readGradeWorkflowStatus(entry.metadata, entry.lockedAt, entry.publishedAt);
    const next = transitionGradeWorkflow(current, action);
    const now = nowIso();
    const published = next === 'PUBLISHED';
    const trimmedReason = reason?.trim() ?? '';
    const metadata = {
      ...entry.metadata,
      workflowStatus: next,
      lastWorkflowAction: action,
      lastWorkflowAt: now,
      lastWorkflowBy: actorId(user),
      published,
      ...(action === 'reject' && trimmedReason
        ? { remark: trimmedReason, rejectionReason: trimmedReason }
        : {}),
      ...(action === 'reopen' ? { published: false } : {}),
    };
    const lockedAt =
      next === 'LOCKED' || next === 'PUBLISHED'
        ? (entry.lockedAt ?? now)
        : action === 'reopen'
          ? null
          : entry.lockedAt;
    const publishedAt = published
      ? (entry.publishedAt ?? now)
      : action === 'reopen'
        ? null
        : entry.publishedAt;
    const updated = await this.repo.updateGradeEntry(
      tenantId,
      entryId,
      {
        metadata,
        lockedAt,
        publishedAt,
        updatedAt: now,
      },
      { action: `grade.${action}`, actorId: actorId(user) },
      // PRC-M264: the transition applies to the state it was computed from.
      { expectedUpdatedAt: entry.updatedAt },
    );
    if (!updated) throw new NotFoundError(`Grade entry ${entryId} not found`);
    await this.recordAudit({
      tenantId,
      action: `grade.${action}`,
      entityType: 'grade_entry',
      entityId: entryId,
      actorId: actorId(user),
      details: { from: current, to: next },
    });
    this.persistGradeChange({
      tenantId,
      gradeEntryId: entryId,
      action: `grade.${action}`,
      fromStatus: current,
      toStatus: next,
      fromNumericScore: entry.numericScore,
      toNumericScore: entry.numericScore,
      fromLetterGrade: entry.letterGrade,
      toLetterGrade: entry.letterGrade,
      actorId: actorId(user),
      details: { from: current, to: next },
    });
    return updated;
  }

  async bulkTransitionGradeEntries(
    tenantId: string,
    ids: string[],
    action: GradeWorkflowAction,
    user?: GradeWriteActor,
  ): Promise<GradeEntryEntity[]> {
    if (user) {
      // PRC-H066: authorise every entry before mutating any, so an out-of-scope id in the
      // batch cannot leave a partially applied bulk transition behind.
      for (const id of ids) {
        const entry = await this.repo.getGradeEntry(tenantId, id);
        if (!entry) throw new NotFoundError(`Grade entry ${id} not found`);
        await this.assertTransitionScope(tenantId, entry, action, user);
      }
    }
    const out: GradeEntryEntity[] = [];
    for (const id of ids) {
      out.push(await this.transitionGradeEntry(tenantId, id, action, user));
    }
    return out;
  }

  async listCommentsBank(
    tenantId: string,
    filter?: { subjectId?: string; gradeBand?: string; institutionId?: string },
  ) {
    return this.extras.listComments(tenantId, filter);
  }

  async createCommentsBank(
    tenantId: string,
    input: UpsertCommentsBankInput,
  ): Promise<CommentsBankRecord> {
    const now = nowIso();
    return this.extras.createComment({
      id: randomUUID(),
      tenantId,
      institutionId: input.institutionId ?? null,
      subjectId: input.subjectId ?? null,
      gradeBand: input.gradeBand ?? null,
      label: input.label,
      body: input.body,
      createdAt: now,
      updatedAt: now,
    });
  }

  async updateCommentsBank(
    tenantId: string,
    id: string,
    input: UpsertCommentsBankInput,
  ): Promise<CommentsBankRecord> {
    const updated = await this.extras.updateComment(tenantId, id, {
      institutionId: input.institutionId ?? null,
      subjectId: input.subjectId ?? null,
      gradeBand: input.gradeBand ?? null,
      label: input.label,
      body: input.body,
      updatedAt: nowIso(),
    });
    if (!updated) throw new NotFoundError(`Comments bank item ${id} not found`);
    return updated;
  }

  async deleteCommentsBank(tenantId: string, id: string): Promise<void> {
    const ok = await this.extras.deleteComment(tenantId, id);
    if (!ok) throw new NotFoundError(`Comments bank item ${id} not found`);
  }

  async computeClassRank(tenantId: string, input: ComputeClassRankInput) {
    const entries = await this.repo.listGradeEntries(tenantId, { sectionId: input.sectionId });
    if (entries.length === 0) {
      throw new ValidationError('No grade entries in section; enter grades before ranking');
    }
    const studentIds = [...new Set(entries.map((e) => e.studentId))];
    // PRC-M268: the term is the requested period, else the section's own period.
    const termPeriodId =
      input.academicPeriodId ??
      (await this.repo.getSection(tenantId, input.sectionId))?.academicPeriodId ??
      null;
    // PRC-M269: one batched entries query + one context load; pure calculation,
    // no gpa_snapshots written by ranking.
    const ctx = await this.loadGpaContext(tenantId, {
      studentId: '',
      boardId: input.boardId ?? null,
    });
    // PRC-M268: only approved (or locked / published) grades count toward GPA.
    const allEntries = (await this.repo.listGradeEntries(tenantId, { studentIds })).filter(
      isApprovedGradeEntry,
    );
    const termSections = termPeriodId
      ? await this.sectionIdsInPeriod(tenantId, allEntries, termPeriodId)
      : null;
    const byStudent = new Map<string, GradeEntryEntity[]>();
    for (const e of allEntries) {
      const list = byStudent.get(e.studentId) ?? [];
      list.push(e);
      byStudent.set(e.studentId, list);
    }
    const rankInputs = [];
    for (const studentId of studentIds) {
      const studentEntries = byStudent.get(studentId) ?? [];
      // PRC-M268: term GPA uses the term's sections only; CGPA uses every period.
      const termEntries = termSections
        ? studentEntries.filter((e) => e.sectionId != null && termSections.has(e.sectionId))
        : studentEntries;
      const { detail: term } = await this.calculateGpa(
        tenantId,
        { studentId, boardId: input.boardId ?? null },
        termEntries,
        ctx,
      );
      const { detail: cumulative } = termSections
        ? await this.calculateGpa(
            tenantId,
            { studentId, boardId: input.boardId ?? null },
            studentEntries,
            ctx,
          )
        : { detail: term };
      rankInputs.push({
        studentId,
        weightedGpa: term.weightedGpa,
        unweightedGpa: term.unweightedGpa,
        cgpa: cumulative.weightedGpa,
        creditsEarned: term.creditsEarned,
      });
    }
    const ranked = computeClassRanks(rankInputs);
    const now = nowIso();
    const batchId = randomUUID();
    const persist = input.persist !== false;
    if (persist) {
      await this.extras.saveRankBatch(
        ranked.map((row) => ({
          id: randomUUID(),
          tenantId,
          sectionId: input.sectionId,
          academicPeriodId: input.academicPeriodId ?? null,
          batchId,
          studentId: row.studentId,
          classRank: row.classRank,
          tieCount: row.tieCount,
          weightedGpa: row.weightedGpa,
          unweightedGpa: row.unweightedGpa ?? null,
          cgpa: row.cgpa,
          creditsEarned: row.creditsEarned ?? null,
          computedAt: now,
          metadata: { batchId },
        })),
      );
    }
    return { batchId, computedAt: now, ranks: ranked };
  }

  listClassRanks(tenantId: string, sectionId: string) {
    return this.extras.listLatestRanks(tenantId, sectionId);
  }

  /** PRC-M268: ids of the sections (among `entries`) that belong to `academicPeriodId`. */
  private async sectionIdsInPeriod(
    tenantId: string,
    entries: GradeEntryEntity[],
    academicPeriodId: string,
  ): Promise<Set<string>> {
    const sectionIds = [...new Set(entries.map((e) => e.sectionId).filter(Boolean))] as string[];
    const inPeriod = new Set<string>();
    for (const sid of sectionIds) {
      const section = await this.repo.getSection(tenantId, sid);
      if (section?.academicPeriodId === academicPeriodId) inPeriod.add(sid);
    }
    return inPeriod;
  }

  /** PRC-M269: grading context (scale + credit rules) loaded once per computation batch. */
  private async loadGpaContext(tenantId: string, input: ComputeGpaInput) {
    let scale = input.gradingScaleId
      ? await this.repo.getGradingScale(tenantId, input.gradingScaleId)
      : null;
    if (!scale && input.boardId) {
      scale = await this.repo.getDefaultGradingScale(tenantId, input.boardId);
    }
    if (!scale) {
      const scales = await this.repo.listGradingScales(tenantId);
      scale = scales.find((s) => s.isDefault) ?? scales[0] ?? null;
    }
    if (!scale || scale.bands.length === 0) {
      throw new ValidationError(
        'No grading scale bands available; seed board scales (003_sis_timetable_board_scales.sql)',
      );
    }
    const creditRules = await this.repo.listCreditRules(tenantId, input.boardId ?? undefined);
    // Cache of out-of-board rule lookups so a batch does at most one query per code.
    const ruleCache = new Map<string, CreditRuleEntity | null>();
    return { scale, creditRules, ruleCache };
  }

  /** PRC-M269: pure GPA calculation (no persistence) from preloaded entries + context. */
  private async calculateGpa(
    tenantId: string,
    input: ComputeGpaInput,
    entries: GradeEntryEntity[],
    ctx: Awaited<ReturnType<GradebookService['loadGpaContext']>>,
  ) {
    const { scale, creditRules, ruleCache } = ctx;
    const lookupRule = async (code: string) => {
      const inBoard = creditRules.find((r) => r.code === code);
      if (inBoard) return inBoard;
      if (!ruleCache.has(code)) {
        ruleCache.set(code, await this.repo.getCreditRuleByCode(tenantId, code));
      }
      return ruleCache.get(code) ?? null;
    };
    const defaultCredits = 1;
    const courses: CourseGradeInput[] = [];
    for (const entry of entries) {
      const ruleCode =
        typeof entry.metadata.creditRuleCode === 'string'
          ? entry.metadata.creditRuleCode
          : entry.assessmentCode;
      const rule = ruleCode ? await lookupRule(ruleCode) : null;
      courses.push({
        courseCode: entry.assessmentCode ?? entry.id.slice(0, 8),
        numericScore: entry.numericScore,
        letterGrade: entry.letterGrade,
        credits: rule?.credits ?? defaultCredits,
        includeInGpa: entry.metadata.includeInGpa !== false,
      });
    }
    // PRC-M268: the grade-point cap comes from the scale (10 for CBSE bands, 4 for a
    // US scale), not a hard-coded 10.
    const scaleMax = Math.max(
      0,
      ...scale.bands.map((b) =>
        b.gradePoints != null && Number.isFinite(b.gradePoints) ? b.gradePoints : 0,
      ),
    );
    const policy: GpaPolicy = {
      passingPercent: input.passingPercent ?? 33,
      weightMode: input.weightMode ?? 'CREDITS',
      maxGradePoints: scaleMax > 0 ? scaleMax : 10,
      roundTo: 3,
    };
    return { detail: computeGpaSnapshot(courses, scale.bands, policy), policy, scale };
  }

  async computeGpa(
    tenantId: string,
    input: ComputeGpaInput,
  ): Promise<{ snapshot: GpaSnapshotEntity; detail: ReturnType<typeof computeGpaSnapshot> }> {
    // PRC-M268: approved (or locked / published) grades only, restricted to the
    // requested period when one is given.
    let entries = (
      await this.repo.listGradeEntries(tenantId, { studentId: input.studentId })
    ).filter(isApprovedGradeEntry);
    if (input.academicPeriodId) {
      const inPeriod = await this.sectionIdsInPeriod(tenantId, entries, input.academicPeriodId);
      entries = entries.filter((e) => e.sectionId != null && inPeriod.has(e.sectionId));
    }
    if (entries.length === 0) {
      throw new ValidationError(
        'No approved grade entries for student in scope; approve grades before computing GPA',
      );
    }
    const ctx = await this.loadGpaContext(tenantId, input);
    const { detail, policy, scale } = await this.calculateGpa(tenantId, input, entries, ctx);
    const now = nowIso();
    const snapshot = await this.repo.createGpaSnapshot({
      id: randomUUID(),
      tenantId,
      studentId: input.studentId,
      academicPeriodId: input.academicPeriodId ?? null,
      weightedGpa: detail.weightedGpa,
      unweightedGpa: detail.unweightedGpa,
      creditsEarned: detail.creditsEarned,
      computedAt: now,
      metadata: {
        gradingScaleId: scale.id,
        gradingScaleCode: scale.code,
        boardId: input.boardId ?? scale.boardId,
        policy,
        courses: detail.courses,
      },
      createdAt: now,
    });
    return { snapshot, detail };
  }

  async createReportCardJob(
    tenantId: string,
    input: CreateReportCardJobInput,
    user?: { id?: string; sub?: string },
  ): Promise<ExportJobEntity> {
    // PRC-M265: the board must exist in this tenant (404, not an FK 400/500).
    if (!(await this.repo.getBoard(tenantId, input.boardId))) {
      throw new NotFoundError('Board not found');
    }
    // M4-P2: the student and the institution must belong to this tenant. Another tenant's id
    // and an unknown id get the same 422, so the response is no existence oracle.
    if (!(await this.repo.studentExists(tenantId, input.studentId))) {
      throw new ReferenceNotFoundError();
    }
    if (input.institutionId && !(await this.repo.getInstitution(tenantId, input.institutionId))) {
      throw new ReferenceNotFoundError();
    }
    const now = nowIso();
    let job = await this.repo.createExportJob({
      id: randomUUID(),
      tenantId,
      boardId: input.boardId,
      institutionId: input.institutionId ?? null,
      jobType: 'REPORT_CARD',
      status: 'QUEUED',
      requestedBy: actorId(user),
      startedAt: null,
      finishedAt: null,
      artifactUri: null,
      errorMessage: null,
      metadata: {
        // PRC-M263: client metadata first; server-owned keys always win.
        ...((input.metadata as Record<string, unknown>) ?? {}),
        studentId: input.studentId,
        academicPeriodId: input.academicPeriodId ?? null,
      },
      createdAt: now,
      updatedAt: now,
    });

    const started = nowIso();
    job =
      (await this.repo.updateExportJob(tenantId, job.id, {
        status: 'RUNNING',
        startedAt: started,
        updatedAt: started,
      })) ?? job;

    try {
      // PRC-M265: only PUBLISHED grades, restricted to the requested period.
      const published = (
        await this.repo.listGradeEntries(tenantId, { studentId: input.studentId })
      ).filter((row) => isGradePublished(row.metadata, row.publishedAt));
      let entries = published;
      if (input.academicPeriodId) {
        const sectionIds = [...new Set(published.map((e) => e.sectionId).filter(Boolean))];
        const inPeriod = new Set<string>();
        for (const sid of sectionIds) {
          const section = await this.repo.getSection(tenantId, sid as string);
          if (section?.academicPeriodId === input.academicPeriodId) inPeriod.add(section.id);
        }
        entries = published.filter((e) => e.sectionId != null && inPeriod.has(e.sectionId));
      }
      const snapshots = await this.repo.listGpaSnapshots(tenantId, input.studentId);
      const latest = input.academicPeriodId
        ? (snapshots.find((s) => s.academicPeriodId === input.academicPeriodId) ?? null)
        : (snapshots[0] ?? null);
      const esc = escapeReportCardHtml;
      const html = [
        '<!DOCTYPE html><html><head><meta charset="utf-8"/><title>Report Card</title></head><body>',
        `<h1>Report Card</h1>`,
        `<p>Student: ${esc(input.studentId)}</p>`,
        `<p>Period: ${esc(input.academicPeriodId ?? 'n/a')}</p>`,
        `<p>Weighted GPA: ${esc(latest?.weightedGpa ?? 'n/a')}</p>`,
        `<p>Unweighted GPA: ${esc(latest?.unweightedGpa ?? 'n/a')}</p>`,
        `<ul>${entries
          .map(
            (e) =>
              `<li>${esc(e.assessmentCode ?? 'course')}: ${esc(e.numericScore ?? e.letterGrade ?? '—')}</li>`,
          )
          .join('')}</ul>`,
        `</body></html>`,
      ].join('');
      const checksum = createHash('sha256').update(html).digest('hex');
      // PRC-M265: persist before reporting SUCCEEDED; a write failure marks the job FAILED.
      const artifactUri = writeReportCardArtifact(tenantId, job.id, html);
      const finished = nowIso();
      job =
        (await this.repo.updateExportJob(tenantId, job.id, {
          status: 'SUCCEEDED',
          finishedAt: finished,
          artifactUri,
          metadata: {
            ...job.metadata,
            checksumSha256: checksum,
            htmlLength: html.length,
            gradeCount: entries.length,
            gpaSnapshotId: latest?.id ?? null,
          },
          updatedAt: finished,
        })) ?? job;
      return job;
    } catch (error) {
      const finished = nowIso();
      const message = error instanceof Error ? error.message : 'Report card failed';
      job =
        (await this.repo.updateExportJob(tenantId, job.id, {
          status: 'FAILED',
          finishedAt: finished,
          errorMessage: message,
          updatedAt: finished,
        })) ?? job;
      return job;
    }
  }

  async issueTranscript(
    tenantId: string,
    input: IssueTranscriptInput,
    user?: { id?: string; sub?: string },
  ): Promise<TranscriptIssuanceEntity> {
    const snapshots = await this.repo.listGpaSnapshots(tenantId, input.studentId);
    const snapshot = input.gpaSnapshotId
      ? await this.repo.getGpaSnapshot(tenantId, input.gpaSnapshotId)
      : (snapshots[0] ?? null);
    if (input.gpaSnapshotId && !snapshot) {
      throw new NotFoundError(`GPA snapshot ${input.gpaSnapshotId} not found`);
    }
    // PRC-M267: a transcript may only carry the student's own GPA snapshot.
    if (snapshot && snapshot.studentId !== input.studentId) {
      throw new BusinessRuleError('GPA snapshot does not belong to this student');
    }

    const nextVersion = (await this.repo.getLatestTranscriptVersion(tenantId, input.studentId)) + 1;
    const now = nowIso();
    // PRC-M263: client metadata is namespaced so it can never overwrite the
    // signed, server-computed transcript values.
    const payload = {
      studentId: input.studentId,
      version: nextVersion,
      issuedAt: now,
      gpaSnapshotId: snapshot?.id ?? null,
      weightedGpa: snapshot?.weightedGpa ?? null,
      unweightedGpa: snapshot?.unweightedGpa ?? null,
      creditsEarned: snapshot?.creditsEarned ?? null,
      clientMetadata: (input.metadata as Record<string, unknown>) ?? {},
    };
    const body = JSON.stringify(payload);
    const checksum = createHash('sha256').update(body).digest('hex');
    const institutionId = input.institutionId ?? null;
    const { signature, material } = signTranscriptChecksumWithMaterial(checksum, {
      tenantId,
      institutionId,
    });
    // PRC-M267: build bytes in memory, insert the row (UNIQUE version -> 409),
    // and only then write files, so a lost version race leaves no orphan files.
    const artifacts = transcriptArtifactPaths(tenantId, input.studentId, nextVersion);
    const built = buildTranscriptArtifacts({
      tenantId,
      studentId: input.studentId,
      version: nextVersion,
      issuedAt: now,
      weightedGpa: snapshot?.weightedGpa ?? null,
      unweightedGpa: snapshot?.unweightedGpa ?? null,
      creditsEarned: snapshot?.creditsEarned ?? null,
      checksumSha256: checksum,
      signature,
    });
    const pdfSha256 = createHash('sha256').update(built.pdf).digest('hex');
    const artifactUri = artifacts.pdfPath;

    const row = await this.repo.createTranscript({
      id: randomUUID(),
      tenantId,
      studentId: input.studentId,
      version: nextVersion,
      status: 'ISSUED',
      issuedAt: now,
      issuedBy: actorId(user),
      artifactUri,
      checksumSha256: checksum,
      signatureHmac: signature,
      // PRC-L292: sealed with the dedicated transcript key (provenance in metadata).
      sealStatus: 'KMS_HMAC',
      metadata: {
        ...payload,
        immutable: true,
        pdfPath: artifacts.pdfPath,
        pdfLitePath: artifacts.pdfLitePath,
        jsonPath: artifacts.jsonPath,
        artifactKind: 'pdf',
        pdfSha256,
        signatureAlg: material.algorithm,
        signature,
        signedAt: now,
        signingKeyId: material.keyId,
        kmsKeyRef: material.kmsKeyRef,
        signatureScope: {
          tenantId,
          institutionId: institutionId ?? 'tenant',
        },
      },
      createdAt: now,
      updatedAt: now,
    });
    persistTranscriptArtifacts(artifacts, built);
    await this.recordAudit({
      tenantId,
      action: 'transcript.issue',
      entityType: 'transcript_issuance',
      entityId: row.id,
      actorId: actorId(user),
      details: {
        studentId: input.studentId,
        version: nextVersion,
        artifactUri,
        signature,
        signingKeyId: material.keyId,
        kmsKeyRef: material.kmsKeyRef,
      },
    });
    return row;
  }

  async createBoardExportJob(
    tenantId: string,
    input: CreateBoardExportJobInput,
    user?: { id?: string; sub?: string },
  ): Promise<ExportJobEntity> {
    if (!input.boardId && !input.boardCode) {
      throw new ValidationError('boardId or boardCode is required');
    }

    const institution = await this.repo.getInstitution(tenantId, input.institutionId);
    if (!institution) {
      throw new NotFoundError(`Institution ${input.institutionId} not found`);
    }

    let board = input.boardId ? await this.repo.getBoard(tenantId, input.boardId) : null;
    if (!board && input.boardCode) {
      board = await this.repo.getBoardByCode(tenantId, input.boardCode.toUpperCase());
    }
    if (!board) {
      throw new NotFoundError('Board not found for export pack');
    }
    if (institution.boardId !== board.id) {
      throw new BusinessRuleError(
        `Institution ${institution.code} is affiliated to a different board than ${board.code}`,
      );
    }

    const pack = getBoardPack(board.code);
    if (!pack) {
      throw new BusinessRuleError(
        `No compliance pack registered for board ${board.code}. Supported: CBSE, ICSE, MH-STATE`,
      );
    }

    // AIT-T13-001: the default cohort is every ENROLLED student of the institution
    // (it used to stop silently at the first 100). An explicit `limit` keeps the
    // first N in national-id order, and the job's `cohort` metadata reports what
    // was left out and why.
    const enrolled = await this.repo.listBoardExportCandidates(tenantId, {
      institutionId: input.institutionId,
      boardId: board.id,
      studentIds: input.studentIds,
    });
    const candidates = input.limit === undefined ? enrolled : enrolled.slice(0, input.limit);

    // Explicit studentIds → strict gate (any incomplete → 422).
    // Default cohort → export only complete candidates; 422 if none are ready.
    let exportCohort = candidates;
    if (!input.studentIds || input.studentIds.length === 0) {
      const complete = candidates.filter((c) => validateBoardExportCompleteness(pack, [c]).ok);
      if (complete.length === 0) {
        assertBoardExportCompleteness(pack, candidates);
      }
      exportCohort = complete;
    } else {
      assertBoardExportCompleteness(pack, candidates);
    }
    const cohort = {
      enrolledCount: enrolled.length,
      consideredCount: candidates.length,
      exportedCount: exportCohort.length,
      notBoardReadyCount: candidates.length - exportCohort.length,
      beyondLimitCount: enrolled.length - candidates.length,
    };

    const boardCodes = await this.repo.listBoardCodes(tenantId, {
      institutionId: input.institutionId,
      boardId: board.id,
    });
    const affiliationCode =
      boardCodes.find((c) => c.codeType === 'AFFILIATION')?.codeValue ??
      `${board.code}-AFF-${institution.code}`;
    const centreCode =
      boardCodes.find((c) => c.codeType === 'CENTRE')?.codeValue ??
      `${board.code}-CTR-${institution.code}`;

    const now = nowIso();
    const job = await this.repo.createExportJob({
      id: randomUUID(),
      tenantId,
      boardId: board.id,
      institutionId: input.institutionId,
      jobType: BOARD_EXPORT_JOB_TYPE,
      status: 'QUEUED',
      requestedBy: actorId(user),
      startedAt: null,
      finishedAt: null,
      artifactUri: null,
      errorMessage: null,
      metadata: {
        // Client metadata first so it cannot override server-owned keys — notably `prep`, which
        // would otherwise let a caller inject arbitrary candidates into the generated pack.
        ...((input.metadata as Record<string, unknown>) ?? {}),
        boardCode: board.code as BoardPackCode,
        packVersion: pack.version,
        securityMark: pack.securityMark,
        studentIds: exportCohort.map((c) => c.studentId),
        cohort,
        asyncQueued: Boolean(input.async),
        prep: {
          institutionCode: institution.code,
          institutionName: institution.name,
          affiliationCode,
          centreCode,
          candidates: exportCohort,
        },
      },
      createdAt: now,
      updatedAt: now,
    });

    await this.recordAudit({
      tenantId,
      action: 'board_export.create',
      entityType: 'board_export_job',
      entityId: job.id,
      actorId: actorId(user),
      details: {
        boardCode: board.code,
        institutionId: input.institutionId,
        async: Boolean(input.async),
        candidateCount: exportCohort.length,
        cohort,
      },
    });

    // Async mode: leave QUEUED for a worker / follow-up process call.
    // PRC-H065: the stored job keeps `prep` for the worker, but the API response must not.
    if (input.async) {
      return toPublicBoardExportJob(job);
    }
    return this.processBoardExportJob(tenantId, job.id);
  }

  /** Process a QUEUED board export (sync runner or deferred worker). */
  async processBoardExportJob(tenantId: string, jobId: string): Promise<ExportJobEntity> {
    const job = await this.repo.getExportJob(tenantId, jobId);
    if (!job) {
      throw new NotFoundError(`Board export job ${jobId} not found`);
    }
    if (job.jobType !== BOARD_EXPORT_JOB_TYPE) {
      throw new NotFoundError(`Job ${jobId} is not a board marksheet pack`);
    }
    if (job.status !== 'QUEUED' && job.status !== 'RUNNING') {
      // PRC-H065: terminal rows written before prep was purged at rest may still carry it.
      return toPublicBoardExportJob(job);
    }

    const prep = job.metadata.prep as
      | {
          institutionCode: string;
          institutionName: string;
          affiliationCode: string;
          centreCode: string;
          candidates: Parameters<typeof writeBoardExportArtifacts>[0]['candidates'];
        }
      | undefined;
    if (!prep) {
      throw new BusinessRuleError('Board export job is missing prep metadata');
    }

    const packCode = String(job.metadata.boardCode ?? '');
    const pack = getBoardPack(packCode);
    if (!pack) {
      throw new BusinessRuleError(`No compliance pack for board ${packCode}`);
    }

    // PRC-M270: atomic claim with a lease so concurrent /process calls cannot both generate.
    const started = nowIso();
    const staleBefore = new Date(Date.now() - BOARD_EXPORT_LEASE_MS).toISOString();
    const claimed = await this.repo.claimExportJob(tenantId, job.id, started, staleBefore);
    if (!claimed) {
      const latest = await this.repo.getExportJob(tenantId, job.id);
      if (latest && latest.status !== 'QUEUED' && latest.status !== 'RUNNING') {
        return toPublicBoardExportJob(latest);
      }
      throw new ConflictError(`Board export job ${jobId} is already being processed`);
    }
    let running = claimed;

    try {
      const artifacts = writeBoardExportArtifacts({
        jobId: job.id,
        tenantId,
        boardId: job.boardId,
        institutionId: job.institutionId ?? '',
        institutionCode: prep.institutionCode,
        institutionName: prep.institutionName,
        affiliationCode: prep.affiliationCode,
        centreCode: prep.centreCode,
        pack,
        candidates: prep.candidates,
      });
      const finished = nowIso();
      const { prep: _drop, ...restMeta } = running.metadata;
      running =
        (await this.repo.updateExportJob(tenantId, job.id, {
          status: 'SUCCEEDED',
          finishedAt: finished,
          artifactUri: artifacts.packJsonPath,
          metadata: {
            ...restMeta,
            checksumSha256: artifacts.checksumSha256,
            artifactDir: artifacts.artifactDir,
            marksheetCsvPath: artifacts.marksheetCsvPath,
            examResultsJsonPath: artifacts.examResultsJsonPath,
            pdfLitePath: artifacts.pdfLitePath,
            candidateCount: artifacts.candidateCount,
            packVersion: pack.version,
            boardCode: pack.code,
            securityMark: pack.securityMark,
          },
          updatedAt: finished,
        })) ?? running;
      await this.recordAudit({
        tenantId,
        action: 'board_export.succeeded',
        entityType: 'board_export_job',
        entityId: job.id,
        actorId: job.requestedBy,
        details: { checksumSha256: artifacts.checksumSha256 },
      });
      // If the update returned null we fall back to `running`, which still has prep.
      return toPublicBoardExportJob(running);
    } catch (error) {
      const finished = nowIso();
      const message = error instanceof Error ? error.message : 'Board export failed';
      // PRC-H065: FAILED is terminal (never reprocessed), so purge the candidate snapshot
      // (national IDs, names, marks) instead of leaving it in board_export_jobs.metadata.
      const { prep: _dropFailed, ...failedMeta } = running.metadata;
      await this.repo.updateExportJob(tenantId, job.id, {
        status: 'FAILED',
        finishedAt: finished,
        errorMessage: message,
        metadata: failedMeta,
        updatedAt: finished,
      });
      await this.recordAudit({
        tenantId,
        action: 'board_export.failed',
        entityType: 'board_export_job',
        entityId: job.id,
        actorId: job.requestedBy,
        details: { error: message },
      });
      throw error;
    }
  }

  /** G-305 — short-lived signed download stub (tenant-bound HMAC). */
  issueBoardExportDownloadToken(
    tenantId: string,
    jobId: string,
    expiresInSeconds = 300,
  ): BoardExportSignedDownload {
    return createBoardExportDownloadToken(tenantId, jobId, expiresInSeconds);
  }

  async downloadBoardExport(
    tenantId: string,
    jobId: string,
    format: 'pack' | 'csv' | 'json' | 'html' = 'pack',
    opts?: { downloadToken?: string; actorId?: string | null },
  ): Promise<{
    job: ExportJobEntity;
    filename: string;
    contentType: string;
    body: Buffer;
  }> {
    // Tenant check: getExportJob filters by tenantId — cross-tenant → not found.
    const job = await this.repo.getExportJob(tenantId, jobId);
    if (!job) {
      throw new NotFoundError(`Board export job ${jobId} not found`);
    }
    if (job.jobType !== BOARD_EXPORT_JOB_TYPE) {
      throw new NotFoundError(`Job ${jobId} is not a board marksheet pack`);
    }
    if (opts?.downloadToken) {
      const verified = verifyBoardExportDownloadToken(tenantId, jobId, opts.downloadToken);
      if (!verified.ok) {
        throw new BusinessRuleError(`Signed download rejected: ${verified.reason}`);
      }
    }
    if (job.status !== 'SUCCEEDED') {
      throw new BusinessRuleError(
        `Export job is ${job.status}; download available only when SUCCEEDED`,
      );
    }

    const meta = job.metadata ?? {};
    const pathForFormat = (): { path: string; filename: string; contentType: string } => {
      if (format === 'csv') {
        const p = typeof meta.marksheetCsvPath === 'string' ? meta.marksheetCsvPath : null;
        if (!p) throw new NotFoundError('Marksheet CSV artifact missing');
        return {
          path: p,
          filename: `marksheet-${jobId}.csv`,
          contentType: 'text/csv; charset=utf-8',
        };
      }
      if (format === 'json') {
        const p = typeof meta.examResultsJsonPath === 'string' ? meta.examResultsJsonPath : null;
        if (!p) throw new NotFoundError('Exam results JSON artifact missing');
        return {
          path: p,
          filename: `exam-results-${jobId}.json`,
          contentType: 'application/json; charset=utf-8',
        };
      }
      if (format === 'html') {
        const p = typeof meta.pdfLitePath === 'string' ? meta.pdfLitePath : null;
        if (!p) throw new NotFoundError('PDF-lite HTML artifact missing');
        return {
          path: p,
          filename: `marksheet-${jobId}.html`,
          contentType: 'text/html; charset=utf-8',
        };
      }
      const p = job.artifactUri;
      if (!p) throw new NotFoundError('Pack artifact missing');
      return {
        path: p,
        filename: `board-pack-${jobId}.json`,
        contentType: 'application/json; charset=utf-8',
      };
    };

    const resolved = pathForFormat();
    // PRC-M514: only paths inside the configured export root (no substring or /tmp/ match).
    if (!isPathUnderRoot(resolved.path, boardExportArtifactRoot())) {
      throw new BusinessRuleError('Artifact path rejected');
    }
    const body = await readFile(resolved.path);
    await this.recordAudit({
      tenantId,
      action: 'board_export.download',
      entityType: 'board_export_job',
      entityId: jobId,
      actorId: opts?.actorId ?? null,
      details: { format, viaToken: Boolean(opts?.downloadToken) },
    });
    return {
      job,
      filename: resolved.filename,
      contentType: resolved.contentType,
      body,
    };
  }
}
