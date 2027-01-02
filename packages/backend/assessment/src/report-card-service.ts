/**
 * Report Card Service
 *
 * Business logic for report card generation including:
 * - Template management (configurable templates)
 * - Teacher comment management (up to 500 chars per subject)
 * - PDF generation with student results, comments, grade summary, institution branding
 * - Background processing via RabbitMQ task queue
 *
 * Requirements:
 * - 8.7: Generate report cards as PDF using configurable templates with student results
 *         per subject, teacher comments (up to 500 chars), overall grade summary,
 *         and institution logo and name
 */
import { NotFoundError, BusinessRuleError, ConflictError, ForbiddenError } from '@proctira/common';
import { v4 as uuidv4 } from 'uuid';

import {
  NO_AUDIT_ACTOR,
  type AssessmentAuditContext,
  type AssessmentAuditEntry,
  type AssessmentAuditSink,
} from './assessment-audit.js';
import type { AssessmentItemEntity, AssessmentItemRepository } from './assessment-repository.js';
import type { ReportCardArtifactStore } from './report-card-artifact-store.js';
import type { ReportCardDirectory } from './report-card-directory.js';
import type {
  ReportCardTemplateEntity,
  ReportCardTemplateRepository,
  TeacherCommentEntity,
  TeacherCommentRepository,
  InstitutionBrandingRepository,
  ReportCardJobEntity,
  ReportCardJobRepository,
} from './report-card-repository.js';
import type {
  CreateReportCardTemplateInput,
  UpdateReportCardTemplateInput,
  UpsertTeacherCommentInput,
  GenerateReportCardInput,
  BulkGenerateReportCardInput,
} from './report-card-schemas.js';
import { MAX_COMMENT_LENGTH } from './report-card-schemas.js';
import type { AssessmentResultRepository, StudentSubjectResult } from './result-repository.js';
import type { ResultService } from './result-service.js';

/**
 * Interface for the task queue publisher (RabbitMQ).
 * Allows dependency injection for testing.
 */
export interface TaskQueuePublisher {
  publish(task: {
    id: string;
    tenantId: string;
    type: string;
    payload: unknown;
    options: { priority: number; delay: number; maxRetries: number; retryCount: number };
  }): Promise<void>;
}

/**
 * Data assembled for PDF generation.
 */
export interface ReportCardData {
  student: {
    id: string;
    name: string;
  };
  institution: {
    name: string;
    logoUrl: string | null;
    address: string | null;
  };
  academicPeriodId: string;
  /** PRC-H036: resolved academic period display name. */
  academicPeriodName: string;
  subjects: Array<{
    subjectId: string;
    subjectName: string;
    items: Array<{
      name: string;
      score: number;
      maxScore: number;
      weight: number;
      weightedScore: number;
    }>;
    weightedAverage: number;
    grade: string;
    gradeDescriptor: string | null;
    teacherComment: string | null;
  }>;
  overallGradeSummary: {
    /** PRC-H035: percentage (0-100) normalised across subject schemes. */
    averageScore: number;
    totalSubjects: number;
    grade: string;
    /** PRC-H034/H035: subjects not fully entered; the card is not final. */
    incompleteSubjectIds: string[];
    complete: boolean;
  };
  generatedAt: string;
}

/**
 * PRC-H035: scheme-aware overall grade summary. Each subject's weightedAverage
 * is normalised to a percentage of its own grading scheme range before
 * averaging, so subjects on different scales (0-100, 0-10 CGPA, 4.0 GPA) are
 * comparable and an 8.5/10 subject is a passing 85% — not an 'F' from a
 * hard-coded 0-100 A-F mapping. PRC-H034: any un-entered subject makes the
 * card non-final ('Incomplete').
 */
export function computeOverallGradeSummary(
  subjectResults: StudentSubjectResult[],
): ReportCardData['overallGradeSummary'] {
  if (subjectResults.length === 0) {
    return {
      averageScore: 0,
      totalSubjects: 0,
      grade: 'N/A',
      incompleteSubjectIds: [],
      complete: true,
    };
  }

  const percentages = subjectResults.map((r) => {
    const range = r.schemeMaxValue - r.schemeMinValue;
    if (range <= 0) return 0;
    const pct = ((r.weightedAverage - r.schemeMinValue) / range) * 100;
    return Math.min(100, Math.max(0, pct));
  });
  const averageScore =
    Math.round((percentages.reduce((sum, p) => sum + p, 0) / percentages.length) * 100) / 100;

  const incompleteSubjectIds = subjectResults.filter((r) => !r.complete).map((r) => r.subjectId);
  const complete = incompleteSubjectIds.length === 0;

  let grade: string;
  if (!complete) {
    grade = 'Incomplete';
  } else if (averageScore >= 90) grade = 'A';
  else if (averageScore >= 80) grade = 'B';
  else if (averageScore >= 70) grade = 'C';
  else if (averageScore >= 60) grade = 'D';
  else grade = 'F';

  return {
    averageScore,
    totalSubjects: subjectResults.length,
    grade,
    incompleteSubjectIds,
    complete,
  };
}

/**
 * Interface for PDF generation (allows swapping implementations).
 */
export interface PdfGenerator {
  generateReportCardPdf(templateContent: string, data: ReportCardData): Promise<Buffer>;
}

/** Optional collaborators for the report-card service (G-716). */
export interface ReportCardServiceOptions {
  /** Persists generated PDF bytes so they can be downloaded later. */
  artifactStore?: ReportCardArtifactStore;
  /**
   * Used to discover which subjects a student has results in for the period,
   * so report cards contain every graded subject rather than an empty list.
   */
  resultRepository?: AssessmentResultRepository;
  /**
   * When true (and no task-queue publisher is configured) jobs are processed
   * immediately after being queued instead of waiting for a worker.
   */
  processInline?: boolean;
  /**
   * PRC-H036: resolves student / subject / period names. Without it, jobs fail
   * explicitly rather than issuing report cards with blank names.
   */
  directory?: ReportCardDirectory | null;
  /** PRC-M165: structured logger for publish / processing failures. */
  logger?: ReportCardServiceLogger;
  /** PRC-M495: report-card generation and downloads are audited (no sink: unchanged). */
  auditSink?: AssessmentAuditSink | null;
  /**
   * PRC-M165: a `processing` job untouched for this long is considered abandoned
   * by a crashed worker and may be reclaimed. Default 15 minutes.
   */
  staleProcessingMs?: number;
}

export interface ReportCardServiceLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

/** PRC-M165: options for a single processing attempt. */
export interface ProcessReportCardJobOptions {
  /**
   * Queue workers set this so transient failures propagate and the broker
   * retries / dead-letters the message. Inline (HTTP) callers get the stored
   * `failed` job instead.
   */
  rethrowRetryable?: boolean;
}

/** Default abandonment window for `processing` jobs (PRC-M165). */
export const DEFAULT_STALE_PROCESSING_MS = 15 * 60 * 1000;

/**
 * PRC-M166 (owner decision 2026-11-21): without a task queue, a bulk request
 * generates at most this many report cards inside the request. A larger batch
 * returns its `queued` jobs at once and is processed after the response.
 */
export const INLINE_BULK_REPORT_CARD_LIMIT = 50;

/** PRT-T01-4: broker confirms awaited together when a bulk batch is published. */
export const BULK_PUBLISH_CONCURRENCY = 50;

/** PRT-T01-6: error recorded on a `processing` job the stale sweep re-dispatches. */
export const ABANDONED_PROCESSING_MESSAGE =
  'Abandoned in processing past the stale window; re-dispatched by the stale-job sweep';

/**
 * PRC-M166: a job still generating the same card (same template + institution;
 * callers match student/period) — `queued`, or `processing` and not abandoned.
 */
function isInFlightJobFor(
  job: ReportCardJobEntity,
  templateId: string,
  institutionId: string,
  staleBefore: Date,
): boolean {
  if (job.templateId !== templateId || job.institutionId !== institutionId) return false;
  return job.status === 'queued' || (job.status === 'processing' && job.updatedAt >= staleBefore);
}

/**
 * PRC-M165: client / data errors (4xx AppErrors) will not succeed on retry;
 * everything else (DB, store, network) is treated as transient.
 */
export function isRetryableReportCardError(error: unknown): boolean {
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  return !(typeof status === 'number' && status >= 400 && status < 500);
}

/** A generated report card ready to be streamed to a client. */
export interface ReportCardPdfArtifact {
  filename: string;
  contentType: 'application/pdf';
  bytes: Buffer;
}

/** PRC-M163: authenticated author of a teacher comment. */
export interface TeacherCommentActor {
  userId: string;
  isAdmin: boolean;
}

/**
 * Service handling report card business logic.
 */
export class ReportCardService {
  constructor(
    private readonly templateRepo: ReportCardTemplateRepository,
    private readonly commentRepo: TeacherCommentRepository,
    private readonly brandingRepo: InstitutionBrandingRepository,
    private readonly jobRepo: ReportCardJobRepository,
    private readonly resultService: ResultService,
    private readonly assessmentItemRepo: AssessmentItemRepository,
    private readonly taskQueuePublisher: TaskQueuePublisher | null,
    private readonly pdfGenerator: PdfGenerator | null,
    private readonly options: ReportCardServiceOptions = {},
  ) {}

  /** PRC-M495: emit one domain audit entry when a sink is configured. */
  private async audit(entry: AssessmentAuditEntry): Promise<void> {
    if (this.options.auditSink) await this.options.auditSink(entry);
  }

  // ─── Template Operations ─────────────────────────────────────────────────

  /**
   * Create a new report card template.
   */
  async createTemplate(
    tenantId: string,
    input: CreateReportCardTemplateInput,
  ): Promise<ReportCardTemplateEntity> {
    const entity: Omit<ReportCardTemplateEntity, 'createdAt' | 'updatedAt'> = {
      id: uuidv4(),
      tenantId,
      name: input.name,
      templateContent: input.templateContent,
      isDefault: input.isDefault ?? false,
      includeLogo: input.includeLogo ?? true,
      includeGradeSummary: input.includeGradeSummary ?? true,
      includeComments: input.includeComments ?? true,
    };

    return this.templateRepo.create(entity);
  }

  /**
   * Get a template by ID.
   *
   * @throws NotFoundError if not found
   */
  async getTemplate(tenantId: string, id: string): Promise<ReportCardTemplateEntity> {
    const template = await this.templateRepo.findById(id, tenantId);
    if (!template) {
      throw new NotFoundError(`Report card template with id '${id}' not found`);
    }
    return template;
  }

  /**
   * List all templates for a tenant.
   */
  async listTemplates(tenantId: string): Promise<ReportCardTemplateEntity[]> {
    return this.templateRepo.list(tenantId);
  }

  /**
   * Update a template.
   *
   * @throws NotFoundError if not found
   */
  async updateTemplate(
    tenantId: string,
    id: string,
    input: UpdateReportCardTemplateInput,
  ): Promise<ReportCardTemplateEntity> {
    const updated = await this.templateRepo.update(id, tenantId, input);
    if (!updated) {
      throw new NotFoundError(`Report card template with id '${id}' not found`);
    }
    return updated;
  }

  /**
   * Delete a template.
   *
   * @throws NotFoundError if not found
   */
  async deleteTemplate(tenantId: string, id: string): Promise<void> {
    const deleted = await this.templateRepo.delete(id, tenantId);
    if (!deleted) {
      throw new NotFoundError(`Report card template with id '${id}' not found`);
    }
  }

  // ─── Teacher Comment Operations ──────────────────────────────────────────

  /**
   * Create or update a teacher comment for a student on a subject.
   * `actor` is the authenticated caller (PRC-M163).
   *
   * Requirement 8.7: Teacher comments up to 500 characters per subject.
   *
   * @throws BusinessRuleError if comment exceeds 500 characters
   */
  async upsertComment(
    tenantId: string,
    input: UpsertTeacherCommentInput,
    actor: TeacherCommentActor,
  ): Promise<TeacherCommentEntity> {
    // Validate comment length
    if (input.comment.length > MAX_COMMENT_LENGTH) {
      throw new BusinessRuleError(
        `Teacher comment must not exceed ${MAX_COMMENT_LENGTH} characters. Current length: ${input.comment.length}`,
      );
    }
    // PRC-M163: only the original author (or an admin) may overwrite a comment.
    const existing = await this.commentRepo.findByStudentSubjectPeriod(
      tenantId,
      input.studentId,
      input.subjectId,
      input.academicPeriodId,
    );
    if (existing && existing.teacherId !== actor.userId && !actor.isAdmin) {
      throw new ForbiddenError('Only the comment author or an administrator can change it');
    }

    const entity: Omit<TeacherCommentEntity, 'createdAt' | 'updatedAt'> = {
      id: uuidv4(),
      tenantId,
      studentId: input.studentId,
      subjectId: input.subjectId,
      academicPeriodId: input.academicPeriodId,
      // PRC-M163: author is always the authenticated actor, never the request body.
      teacherId: actor.userId,
      comment: input.comment,
    };

    return this.commentRepo.upsert(entity);
  }

  /**
   * Get all teacher comments for a student in an academic period.
   */
  async getComments(
    tenantId: string,
    studentId: string,
    academicPeriodId: string,
  ): Promise<TeacherCommentEntity[]> {
    return this.commentRepo.findByStudentAndPeriod(tenantId, studentId, academicPeriodId);
  }

  // ─── Report Card Generation ──────────────────────────────────────────────

  /**
   * Queue a report card generation job for background processing.
   *
   * Requirement 8.7: Generate report cards as PDF using configurable templates.
   *
   * @throws NotFoundError if template not found
   */
  async queueReportCardGeneration(
    tenantId: string,
    input: GenerateReportCardInput,
    auditContext: AssessmentAuditContext = NO_AUDIT_ACTOR,
  ): Promise<ReportCardJobEntity> {
    // Resolve template
    let templateId = input.templateId;
    if (!templateId) {
      const defaultTemplate = await this.templateRepo.findDefault(tenantId);
      if (!defaultTemplate) {
        throw new NotFoundError(
          'No default report card template configured. Please specify a templateId or set a default template.',
        );
      }
      templateId = defaultTemplate.id;
    } else {
      const template = await this.templateRepo.findById(templateId, tenantId);
      if (!template) {
        throw new NotFoundError(`Report card template with id '${templateId}' not found`);
      }
    }

    await this.assertStudentsInTenant(tenantId, [input.studentId]);

    // PRC-M166: reuse an in-flight job for the same card instead of duplicating it.
    const staleBefore = this.staleBefore();
    const inFlight = (
      await this.jobRepo.findByStudentAndPeriod(tenantId, input.studentId, input.academicPeriodId)
    ).find((existing) => isInFlightJobFor(existing, templateId, input.institutionId, staleBefore));
    if (inFlight?.status === 'processing') {
      return inFlight;
    }

    // Create job record (durable source of truth — W2-JOB-02). A reused `queued`
    // job is dispatched again below (as reclaimQueuedJobs does) so a job whose
    // earlier publish failed still progresses; the claim CAS dedupes delivery.
    const newJobId = uuidv4();
    const job =
      inFlight ??
      (await this.createQueuedJobOrReuse(
        {
          id: newJobId,
          tenantId,
          studentId: input.studentId,
          academicPeriodId: input.academicPeriodId,
          templateId,
          institutionId: input.institutionId,
          status: 'queued',
          errorMessage: null,
          outputUrl: null,
        },
        staleBefore,
      ));
    if (job.status === 'processing') {
      return job;
    }
    await this.audit({
      tenantId,
      action: 'report_card.generate',
      entityType: 'report_card_job',
      entityId: job.id,
      actorId: auditContext.actorId,
      operation: 'CREATE',
      before: null,
      after: { status: job.status },
      metadata: {
        studentId: input.studentId,
        academicPeriodId: input.academicPeriodId,
        templateId,
        institutionId: input.institutionId,
        reusedQueuedJob: job.id !== newJobId,
      },
    });

    // Publish to durable queue for background processing. On publish failure the
    // job row stays `queued` so reclaimQueuedJobs / worker start can recover
    // (no silent orphan after create→dispatch dual-write crash).
    if (this.taskQueuePublisher) {
      try {
        await this.taskQueuePublisher.publish({
          id: job.id,
          tenantId,
          type: 'report-card.generate',
          payload: {
            jobId: job.id,
            studentId: input.studentId,
            academicPeriodId: input.academicPeriodId,
            templateId,
            institutionId: input.institutionId,
          },
          options: {
            priority: 5,
            delay: 0,
            maxRetries: 3,
            retryCount: 0,
          },
        });
      } catch (error: unknown) {
        // Leave status=queued for reclaim — do not fail the API create (PRC-M165: but log it).
        this.logPublishFailure(tenantId, job.id, error);
      }
    } else if (this.options.processInline) {
      return this.processReportCardJob(tenantId, job.id);
    }

    return job;
  }

  /**
   * Queue bulk report card generation for multiple students.
   *
   * @throws NotFoundError if template not found
   */
  async queueBulkReportCardGeneration(
    tenantId: string,
    input: BulkGenerateReportCardInput,
    auditContext: AssessmentAuditContext = NO_AUDIT_ACTOR,
  ): Promise<{ totalStudents: number; jobsCreated: number; jobs: ReportCardJobEntity[] }> {
    // Resolve template
    let templateId = input.templateId;
    if (!templateId) {
      const defaultTemplate = await this.templateRepo.findDefault(tenantId);
      if (!defaultTemplate) {
        throw new NotFoundError(
          'No default report card template configured. Please specify a templateId or set a default template.',
        );
      }
      templateId = defaultTemplate.id;
    } else {
      const template = await this.templateRepo.findById(templateId, tenantId);
      if (!template) {
        throw new NotFoundError(`Report card template with id '${templateId}' not found`);
      }
    }

    // FKB-082: one unknown student rejects the whole batch before any job is created.
    await this.assertStudentsInTenant(tenantId, input.studentIds);

    const jobs: ReportCardJobEntity[] = [];
    // PRC-M166: over the inline limit, queued jobs are processed after the response.
    const processAfterResponse =
      !this.taskQueuePublisher &&
      this.options.processInline === true &&
      input.studentIds.length > INLINE_BULK_REPORT_CARD_LIMIT;
    const deferredJobIds: string[] = [];

    // PRC-M166: in-flight jobs for this period/template/institution, by student.
    const staleBefore = this.staleBefore();
    const inFlightByStudent = new Map<string, ReportCardJobEntity>();
    for (const status of ['queued', 'processing'] as const) {
      for (const existing of await this.jobRepo.listByStatus(tenantId, status)) {
        if (
          existing.academicPeriodId === input.academicPeriodId &&
          isInFlightJobFor(existing, templateId, input.institutionId, staleBefore)
        ) {
          inFlightByStudent.set(existing.studentId, existing);
        }
      }
    }

    // PRT-T01-4: create every missing job in one statement (not one insert per
    // student), then publish with overlapping broker confirms, so a batch of 500
    // returns well inside the ingress read timeout.
    const toCreate: Array<Omit<ReportCardJobEntity, 'createdAt' | 'updatedAt' | 'completedAt'>> =
      [];
    for (const studentId of input.studentIds) {
      if (inFlightByStudent.has(studentId)) continue;
      toCreate.push({
        id: uuidv4(),
        tenantId,
        studentId,
        academicPeriodId: input.academicPeriodId,
        templateId,
        institutionId: input.institutionId,
        status: 'queued',
        errorMessage: null,
        outputUrl: null,
      });
    }
    for (const job of await this.createQueuedJobs(toCreate, staleBefore)) {
      inFlightByStudent.set(job.studentId, job);
    }
    const toPublish: ReportCardJobEntity[] = [];
    for (const studentId of input.studentIds) {
      // A reused `queued` job is dispatched again, as in the single-job path.
      const job = inFlightByStudent.get(studentId)!;
      if (job.status === 'processing') {
        jobs.push(job);
        continue;
      }
      if (this.taskQueuePublisher) {
        toPublish.push(job);
      } else if (processAfterResponse) {
        deferredJobIds.push(job.id);
      } else if (this.options.processInline) {
        jobs.push(await this.processReportCardJob(tenantId, job.id));
        continue;
      }
      jobs.push(job);
    }
    // Publish to durable queue (W2-JOB-02: publish failure leaves job queued)
    await this.publishBulkJobs(tenantId, toPublish);
    await this.audit({
      tenantId,
      action: 'report_card.bulk_generate',
      entityType: 'report_card_batch',
      entityId: uuidv4(),
      actorId: auditContext.actorId,
      operation: 'CREATE',
      before: null,
      after: { jobsCreated: jobs.length },
      metadata: {
        academicPeriodId: input.academicPeriodId,
        templateId,
        institutionId: input.institutionId,
        studentIds: input.studentIds,
        jobIds: jobs.map((j) => j.id),
      },
    });

    if (deferredJobIds.length > 0) {
      this.processJobsAfterResponse(tenantId, deferredJobIds);
    }

    return {
      totalStudents: input.studentIds.length,
      jobsCreated: jobs.length,
      jobs,
    };
  }

  /**
   * FKB-082: every student must belong to this tenant. Another tenant's student and an
   * unknown id give the same 404 (the id-only FK would accept another tenant's student).
   */
  private async assertStudentsInTenant(
    tenantId: string,
    studentIds: readonly string[],
  ): Promise<void> {
    const existing = await this.jobRepo.findExistingStudentIds(tenantId, studentIds);
    const missing = studentIds.find((id) => !existing.has(id));
    if (missing !== undefined) {
      throw new NotFoundError(`Student with id '${missing}' not found`);
    }
  }

  /**
   * PRC-M166: create the `queued` job, or, when a concurrent request won the race to the
   * db/sql/268 partial unique index (ConflictError from the repository), re-read and reuse
   * the in-flight job for the same card.
   */
  private async createQueuedJobOrReuse(
    data: Omit<ReportCardJobEntity, 'createdAt' | 'updatedAt' | 'completedAt'>,
    staleBefore: Date,
  ): Promise<ReportCardJobEntity> {
    try {
      return await this.jobRepo.create(data);
    } catch (error: unknown) {
      if (!(error instanceof ConflictError)) throw error;
      const existing = (
        await this.jobRepo.findByStudentAndPeriod(
          data.tenantId,
          data.studentId,
          data.academicPeriodId,
        )
      ).find((job) => isInFlightJobFor(job, data.templateId, data.institutionId, staleBefore));
      if (!existing) throw error;
      return existing;
    }
  }

  /**
   * PRT-T01-4: batch create through `createMany` when the repository has it. A row
   * skipped for an existing `queued` job (db/sql/268) goes through the
   * single-row reuse path, as does every row on a repository without batching.
   */
  private async createQueuedJobs(
    rows: ReadonlyArray<Omit<ReportCardJobEntity, 'createdAt' | 'updatedAt' | 'completedAt'>>,
    staleBefore: Date,
  ): Promise<ReportCardJobEntity[]> {
    if (rows.length === 0) return [];
    if (!this.jobRepo.createMany) {
      const out: ReportCardJobEntity[] = [];
      for (const row of rows) out.push(await this.createQueuedJobOrReuse(row, staleBefore));
      return out;
    }
    const created = await this.jobRepo.createMany(rows);
    const createdIds = new Set(created.map((j) => j.id));
    const out = [...created];
    for (const row of rows) {
      if (!createdIds.has(row.id)) out.push(await this.createQueuedJobOrReuse(row, staleBefore));
    }
    return out;
  }

  /**
   * PRT-T01-4: publish bulk jobs with up to {@link BULK_PUBLISH_CONCURRENCY}
   * confirms in flight. A failed publish is logged and leaves its job `queued`
   * for reclaim (W2-JOB-02); it does not fail the batch.
   */
  private async publishBulkJobs(
    tenantId: string,
    jobsToPublish: readonly ReportCardJobEntity[],
  ): Promise<void> {
    const publisher = this.taskQueuePublisher;
    if (!publisher) return;
    for (let i = 0; i < jobsToPublish.length; i += BULK_PUBLISH_CONCURRENCY) {
      const chunk = jobsToPublish.slice(i, i + BULK_PUBLISH_CONCURRENCY);
      const results = await Promise.allSettled(
        chunk.map((job) =>
          publisher.publish({
            id: job.id,
            tenantId,
            type: 'report-card.generate',
            payload: {
              jobId: job.id,
              studentId: job.studentId,
              academicPeriodId: job.academicPeriodId,
              templateId: job.templateId,
              institutionId: job.institutionId,
            },
            options: {
              priority: 3, // Lower priority for bulk operations
              delay: 0,
              maxRetries: 3,
              retryCount: 0,
            },
          }),
        ),
      );
      results.forEach((result, index) => {
        // Leave status=queued for reclaimQueuedJobs (PRC-M165: but log it).
        if (result.status === 'rejected') {
          this.logPublishFailure(tenantId, chunk[index]!.id, result.reason);
        }
      });
    }
  }

  /**
   * Get the status of a report card generation job.
   *
   * @throws NotFoundError if job not found
   */
  async getJobStatus(tenantId: string, jobId: string): Promise<ReportCardJobEntity> {
    const job = await this.jobRepo.findById(jobId, tenantId);
    if (!job) {
      throw new NotFoundError(`Report card job with id '${jobId}' not found`);
    }
    return job;
  }

  /**
   * W2-JOB-02: re-dispatch (or inline-process) jobs left in `queued` after a
   * create→publish dual-write crash. Returns the number of jobs touched.
   */
  /**
   * PRC-H039: boot reclaim across tenants — enumerate tenants with `queued`
   * jobs (platform scope), then reclaim each under its own tenant context.
   * A failing tenant does not block the others.
   */
  async reclaimQueuedJobsAllTenants(): Promise<{
    tenants: number;
    reclaimed: number;
    failedTenants: string[];
  }> {
    const tenantIds = (await this.jobRepo.listTenantIdsWithStatus?.('queued')) ?? [];
    let reclaimed = 0;
    const failedTenants: string[] = [];
    for (const tenantId of tenantIds) {
      try {
        reclaimed += await this.reclaimQueuedJobs(tenantId);
      } catch {
        failedTenants.push(tenantId);
      }
    }
    return { tenants: tenantIds.length, reclaimed, failedTenants };
  }

  /**
   * PRT-T01-6: periodic recovery for `processing` jobs whose worker or broker
   * message is gone (for example the `failed` write itself timed out, so the
   * redelivery found a fresh `processing` row and was acked as a no-op). Each
   * job past the stale window is moved to `failed` in one CAS statement, so one
   * sweeper takes it, then re-dispatched; the consumer claims `failed` jobs.
   * Tenants with no stale job are untouched. A failing tenant does not block
   * the others.
   */
  async reclaimStaleProcessingJobsAllTenants(): Promise<{
    tenants: number;
    reclaimed: number;
    failedTenants: string[];
  }> {
    const repo = this.jobRepo;
    if (!repo.failStaleProcessing || !repo.listTenantIdsWithStatus) {
      return { tenants: 0, reclaimed: 0, failedTenants: [] };
    }
    const staleBefore = this.staleBefore();
    const tenantIds = await repo.listTenantIdsWithStatus('processing');
    let tenants = 0;
    let reclaimed = 0;
    const failedTenants: string[] = [];
    for (const tenantId of tenantIds) {
      try {
        const stale = await repo.failStaleProcessing(
          tenantId,
          staleBefore,
          ABANDONED_PROCESSING_MESSAGE,
        );
        if (stale.length === 0) continue;
        tenants += 1;
        let dispatchFailed = false;
        for (const job of stale) {
          this.options.logger?.warn(
            { tenantId, jobId: job.id },
            'report-card job abandoned in processing; re-dispatching',
          );
          try {
            await this.redispatch(job);
            reclaimed += 1;
          } catch (error: unknown) {
            // The job stays `failed` with the abandonment reason (reprocess route).
            dispatchFailed = true;
            this.options.logger?.error(
              {
                tenantId,
                jobId: job.id,
                err: error instanceof Error ? error.message : String(error),
              },
              'report-card stale job re-dispatch failed; left failed',
            );
          }
        }
        if (dispatchFailed) failedTenants.push(tenantId);
      } catch {
        failedTenants.push(tenantId);
      }
    }
    return { tenants, reclaimed, failedTenants };
  }

  async reclaimQueuedJobs(tenantId: string): Promise<number> {
    // PRC-M165: also reclaim `processing` rows abandoned by a crashed worker.
    const staleBefore = this.staleBefore();
    const orphaned = [
      ...(await this.jobRepo.listByStatus(tenantId, 'queued')),
      ...(await this.jobRepo.listByStatus(tenantId, 'processing')).filter(
        (job) => job.updatedAt < staleBefore,
      ),
    ];
    let count = 0;
    for (const job of orphaned) {
      await this.redispatch(job);
      count += 1;
    }
    return count;
  }

  /** Publish (or inline-process) an existing job again; the claim CAS dedupes. */
  private async redispatch(job: ReportCardJobEntity): Promise<void> {
    if (this.taskQueuePublisher) {
      await this.taskQueuePublisher.publish({
        id: job.id,
        tenantId: job.tenantId,
        type: 'report-card.generate',
        payload: {
          jobId: job.id,
          studentId: job.studentId,
          academicPeriodId: job.academicPeriodId,
          templateId: job.templateId,
          institutionId: job.institutionId,
        },
        options: {
          priority: 5,
          delay: 0,
          maxRetries: 3,
          retryCount: 0,
        },
      });
    } else if (this.options.processInline) {
      await this.processReportCardJob(job.tenantId, job.id);
    }
  }

  /**
   * Process a report card generation job (called by the background worker).
   *
   * Assembles all data and generates the PDF:
   * - Student results per subject
   * - Teacher comments (up to 500 chars)
   * - Overall grade summary
   * - Institution logo and name
   *
   * Requirement 8.7: Full report card generation.
   */
  async processReportCardJob(
    tenantId: string,
    jobId: string,
    processOptions: ProcessReportCardJobOptions = {},
  ): Promise<ReportCardJobEntity> {
    const current = await this.jobRepo.findById(jobId, tenantId);
    if (!current) {
      throw new NotFoundError(`Report card job with id '${jobId}' not found`);
    }
    // Idempotent: completed jobs survive redelivery after worker crash/ack loss.
    if (current.status === 'completed') {
      return current;
    }
    // PRC-M165: compare-and-set claim; a concurrent/duplicate delivery is a no-op.
    const job = await this.jobRepo.claimForProcessing(jobId, tenantId, this.staleBefore());
    if (!job) {
      return (await this.jobRepo.findById(jobId, tenantId)) ?? current;
    }
    try {
      // Get template
      const template = await this.templateRepo.findById(job.templateId, tenantId);
      if (!template) {
        throw new NotFoundError(`Template '${job.templateId}' not found`);
      }

      // PRC-H036: resolve names first — never issue a card for an unknown student.
      const directory = this.options.directory;
      if (!directory) {
        throw new BusinessRuleError(
          'Report card directory is not configured; cannot resolve student and subject names',
        );
      }
      const studentName = await directory.findStudentName(tenantId, job.studentId);
      if (!studentName) {
        throw new NotFoundError(`Student '${job.studentId}' not found in this tenant`);
      }
      const academicPeriodName = await directory.findAcademicPeriodName(
        tenantId,
        job.academicPeriodId,
      );
      if (!academicPeriodName) {
        throw new NotFoundError(
          `Academic period '${job.academicPeriodId}' not found in this tenant`,
        );
      }

      // Get institution branding
      const branding = await this.brandingRepo.findByInstitutionId(job.institutionId, tenantId);

      // Get all assessment items for the student's subjects in this period
      const subjectResults = await this.assembleStudentResults(
        tenantId,
        job.studentId,
        job.academicPeriodId,
      );

      const subjectNames = await directory.findSubjectNames(
        tenantId,
        subjectResults.map((r) => r.subjectId),
      );
      const unresolved = subjectResults
        .map((r) => r.subjectId)
        .filter((id) => !subjectNames.has(id));
      if (unresolved.length > 0) {
        throw new NotFoundError(`Subject name(s) not found for: ${unresolved.join(', ')}`);
      }

      // Get teacher comments
      const comments = template.includeComments
        ? await this.commentRepo.findByStudentAndPeriod(
            tenantId,
            job.studentId,
            job.academicPeriodId,
          )
        : [];

      // Build comment map (subjectId -> comment)
      const commentMap = new Map<string, string>();
      for (const comment of comments) {
        commentMap.set(comment.subjectId, comment.comment);
      }

      // Calculate overall grade summary
      const overallSummary = this.calculateOverallSummary(subjectResults);

      // Resolve assessment item names / max scores for every item referenced.
      const itemIds = new Set<string>();
      for (const result of subjectResults) {
        for (const item of result.itemScores) itemIds.add(item.assessmentItemId);
      }
      const itemsById = new Map<string, AssessmentItemEntity>();
      for (const itemId of itemIds) {
        const entity = await this.assessmentItemRepo.findById(itemId, tenantId);
        if (entity) itemsById.set(itemId, entity);
      }

      // Assemble report card data
      const reportCardData: ReportCardData = {
        student: {
          id: job.studentId,
          name: studentName,
        },
        institution: {
          name: branding?.name ?? '',
          logoUrl: template.includeLogo ? (branding?.logoUrl ?? null) : null,
          address: branding?.address ?? null,
        },
        academicPeriodId: job.academicPeriodId,
        academicPeriodName,
        subjects: subjectResults.map((result) => ({
          subjectId: result.subjectId,
          subjectName: subjectNames.get(result.subjectId)!,
          items: result.itemScores.map((item) => {
            const entity = itemsById.get(item.assessmentItemId);
            return {
              name: entity?.name ?? item.assessmentItemId,
              score: item.score,
              maxScore: entity?.maxScore ?? 0,
              weight: item.weight,
              weightedScore: item.weightedScore,
            };
          }),
          weightedAverage: result.weightedAverage,
          grade: result.grade,
          gradeDescriptor: result.gradeDescriptor,
          teacherComment: commentMap.get(result.subjectId) ?? null,
        })),
        overallGradeSummary: overallSummary,
        generatedAt: new Date().toISOString(),
      };

      // Generate PDF and persist the bytes under a tenant-scoped key.
      let outputUrl: string | null = null;
      if (this.pdfGenerator) {
        const pdfBuffer = await this.pdfGenerator.generateReportCardPdf(
          template.templateContent,
          reportCardData,
        );
        outputUrl = ReportCardService.artifactKey(tenantId, job);
        if (this.options.artifactStore) {
          await this.options.artifactStore.put(outputUrl, pdfBuffer);
        }
      }

      // Mark as completed
      const completedJob = await this.jobRepo.updateStatus(jobId, tenantId, 'completed', {
        outputUrl: outputUrl ?? undefined,
        completedAt: new Date(),
      });

      return completedJob!;
    } catch (error: unknown) {
      // Mark as failed
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error during PDF generation';
      const failedJob = await this.jobRepo.updateStatus(jobId, tenantId, 'failed', {
        errorMessage,
      });
      const retryable = isRetryableReportCardError(error);
      this.options.logger?.error(
        { tenantId, jobId, retryable, err: errorMessage },
        'report-card job failed',
      );
      // PRC-M165: `failed` is claimable again, so a broker redelivery retries it;
      // after maxRetries the broker dead-letters the message.
      if (retryable && processOptions.rethrowRetryable) {
        throw error;
      }
      return failedJob!;
    }
  }

  private staleBefore(): Date {
    return new Date(Date.now() - (this.options.staleProcessingMs ?? DEFAULT_STALE_PROCESSING_MS));
  }

  /**
   * PRC-M166: process queued jobs one at a time after the bulk response has been
   * returned (no task queue configured). Each job keeps its own queued / failed /
   * completed status for polling; a failure is logged and the next job still runs.
   */
  private processJobsAfterResponse(tenantId: string, jobIds: readonly string[]): void {
    setImmediate(() => {
      void (async () => {
        for (const jobId of jobIds) {
          try {
            await this.processReportCardJob(tenantId, jobId);
          } catch (error: unknown) {
            this.options.logger?.error(
              { tenantId, jobId, err: error instanceof Error ? error.message : String(error) },
              'report-card bulk job failed after the response',
            );
          }
        }
      })();
    });
  }

  private logPublishFailure(tenantId: string, jobId: string, error: unknown): void {
    this.options.logger?.warn(
      { tenantId, jobId, err: error instanceof Error ? error.message : String(error) },
      'report-card job publish failed; left queued for reclaim',
    );
  }

  /** Storage key for a job's PDF: `report-cards/<tenant>/<student>/<period>/<job>.pdf`. */
  static artifactKey(
    tenantId: string,
    job: Pick<ReportCardJobEntity, 'id' | 'studentId' | 'academicPeriodId'>,
  ): string {
    return `report-cards/${tenantId}/${job.studentId}/${job.academicPeriodId}/${job.id}.pdf`;
  }

  /**
   * Returns the generated PDF for a completed job.
   *
   * @throws NotFoundError when the job or its artifact does not exist
   * @throws BusinessRuleError when the job has not completed successfully
   */
  async getReportCardPdf(
    tenantId: string,
    jobId: string,
    auditContext: AssessmentAuditContext = NO_AUDIT_ACTOR,
  ): Promise<ReportCardPdfArtifact> {
    const job = await this.jobRepo.findById(jobId, tenantId);
    if (!job) {
      throw new NotFoundError(`Report card job with id '${jobId}' not found`);
    }
    if (job.status !== 'completed' || !job.outputUrl) {
      throw new BusinessRuleError(
        `Report card job '${jobId}' is ${job.status}; the PDF is not available yet`,
      );
    }
    const store = this.options.artifactStore;
    const bytes = store ? await store.get(job.outputUrl) : null;
    if (!bytes) {
      throw new NotFoundError(`Report card artifact for job '${jobId}' is not available`);
    }
    await this.audit({
      tenantId,
      action: 'report_card.download',
      entityType: 'report_card_job',
      entityId: job.id,
      actorId: auditContext.actorId,
      operation: 'CREATE',
      metadata: {
        read: true,
        studentId: job.studentId,
        academicPeriodId: job.academicPeriodId,
      },
    });
    return {
      filename: `report-card-${job.studentId}-${job.academicPeriodId}.pdf`,
      contentType: 'application/pdf',
      bytes,
    };
  }

  // ─── Private Helpers ─────────────────────────────────────────────────────

  /**
   * Assemble student results across all subjects for a given academic period.
   */
  private async assembleStudentResults(
    tenantId: string,
    studentId: string,
    academicPeriodId: string,
  ): Promise<StudentSubjectResult[]> {
    const resultRepo = this.options.resultRepository;
    if (!resultRepo) return [];

    const rows = await resultRepo.findByStudentPeriod(tenantId, studentId, academicPeriodId);
    const subjectIds = [...new Set(rows.map((r) => r.subjectId))].sort();

    const results: StudentSubjectResult[] = [];
    for (const subjectId of subjectIds) {
      try {
        results.push(
          await this.resultService.calculateStudentGrade(
            tenantId,
            studentId,
            subjectId,
            academicPeriodId,
          ),
        );
      } catch (error) {
        // A subject whose assessment items or grading scheme were removed
        // cannot be graded; skip it rather than failing the whole card.
        if (!(error instanceof NotFoundError)) throw error;
      }
    }
    return results;
  }

  /**
   * Calculate overall grade summary from subject results.
   */
  private calculateOverallSummary(
    subjectResults: StudentSubjectResult[],
  ): ReportCardData['overallGradeSummary'] {
    return computeOverallGradeSummary(subjectResults);
  }
}
