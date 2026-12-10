/**
 * LMS service — assignments, homework, quizzes and Spiral PAL (Wave 8).
 *
 * Tenancy rules enforced here (not only in the gateway):
 *  - Content is `board` (shared across all schools of a board) or `school`.
 *  - A school-bound actor (JWT `institutions` non-empty, not tenant admin) may
 *    only author or read school-scoped rows for its own institutions.
 *  - Student actors can only submit / practise as themselves (`sub` binding).
 */
import { randomInt, randomUUID } from 'node:crypto';

import {
  AppError,
  BusinessRuleError,
  ConflictError,
  ErrorCode,
  isProductionLike,
  NotFoundError,
  ValidationError,
  type PaginatedResult,
  type PaginationOptions,
} from '@proctira/common';

import {
  gradeEssay,
  gradeObjectiveItem,
  gradeObjectiveQuiz,
  itemDifficulty,
  mean,
  median,
  type QuizAnalytics,
  type QuestionType,
} from './grading-engine.js';
import { LMS_STAFF_ROLES } from './lms-access.js';
import {
  assertAllowedUpload,
  createLmsFileDownloadToken,
  decodeBase64Payload,
  putLmsFile,
  verifyLmsFileDownloadToken,
} from './lms-file-store.js';
import type {
  AssignmentEntity,
  AssignmentFileEntity,
  AssignmentFilter,
  BankQuestionEntity,
  BankQuestionFilter,
  ContentItemEntity,
  DiscussionEntity,
  DiscussionPostEntity,
  LessonEntity,
  LessonResourceEntity,
  LmsModuleEntity,
  LmsRepository,
  PracticeAttemptEntity,
  QuizAttemptStartEntity,
  QuizQuestionEntity,
  RubricCriterionEntity,
  SkillEntity,
  SkillFilter,
  SkillMasteryEntity,
  SubmissionEntity,
  SubmissionFilter,
} from './lms-repository.js';
import type {
  CreateAssignmentInput,
  CreateBankQuestionInput,
  CreateContentItemInput,
  CreateDiscussionInput,
  CreateLessonInput,
  CreateLessonResourceInput,
  CreatePostInput,
  CreateRubricInput,
  CreateSkillInput,
  CreateSubmissionInput,
  GradeRubricInput,
  GradeSubmissionInput,
  IssuePracticeItemInput,
  PlanQuery,
  QuizQuestionInput,
  RecordAttemptInput,
  StartQuizAttemptInput,
  UpdateAssignmentInput,
  UploadFileInput,
} from './schemas.js';
import { applyAttempt, buildSpiralPlan, INITIAL_MASTERY, type SpiralPlan } from './spiral-pal.js';

export class ForbiddenError extends AppError {
  constructor(message = 'Forbidden') {
    super(message, ErrorCode.FORBIDDEN, 403);
  }
}

/** Minimal actor context derived from the gateway JWT. */
export interface LmsActor {
  userId: string | null;
  roles: string[];
  institutions: string[];
}

export const ANONYMOUS_ACTOR: LmsActor = { userId: null, roles: [], institutions: [] };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** PRC-L132: practice items a student may be issued per rolling hour. */
export const PAL_PRACTICE_ITEMS_PER_HOUR = 60;
/** PRC-L132: an issued practice item must be answered within this window. */
export const PAL_PRACTICE_ITEM_TTL_MS = 30 * 60_000;

/** PRC-L132: what a learner sees of an issued practice item (no answer key). */
export interface IssuedPracticeItem {
  id: string;
  skillId: string;
  issuedAt: Date;
  expiresAt: Date;
  question: {
    prompt: string;
    questionType: string;
    options: string[];
    points: number;
    payload: Record<string, unknown>;
  };
}

/** PRC-M301: network/clock slack allowed after a timed quiz's deadline. */
export const QUIZ_TIME_LIMIT_GRACE_MS = 60_000;

/**
 * PRC-M301: points earned on the quiz questions, on the assignment's scale
 * (2 decimals). Unscaled when the questions carry no points.
 */
function scaleToAssignment(points: number, questionMax: number, assignmentMax: number): number {
  if (questionMax <= 0) return Math.round(points * 100) / 100;
  return Math.round((points / questionMax) * assignmentMax * 100) / 100;
}

/**
 * `created_by` / `graded_by` are UUID columns; IdP subjects are not guaranteed
 * to be UUIDs (Keycloak yes, service accounts / legacy IdPs no). Non-UUID
 * subjects are stored as NULL rather than failing the write.
 */
export function uuidOrNull(value: string | null | undefined): string | null {
  return value && UUID_RE.test(value) ? value : null;
}

const TENANT_ADMIN_ROLES = new Set(['admin', 'platform_admin', 'super-admin', 'board_admin']);
/**
 * PRC-H069: positive staff allowlist shared with the HTTP guard
 * (`LMS_STAFF_ROLES`). Any role not listed here (parent, guardian, generic
 * `staff`, custom roles) is a restricted principal, never a staff reader.
 */
const AUTHOR_ROLES = new Set<string>([...TENANT_ADMIN_ROLES, ...LMS_STAFF_ROLES]);
const LEARNER_ROLES = new Set(['student']);

export function isTenantAdmin(actor: LmsActor): boolean {
  return actor.roles.some((r) => TENANT_ADMIN_ROLES.has(r));
}

export function canAuthor(actor: LmsActor): boolean {
  return actor.roles.some((r) => AUTHOR_ROLES.has(r));
}

/**
 * Restricted (learner-like) principal: every authenticated actor that is not
 * on the staff allowlist. Deny-by-default — unknown roles never inherit staff
 * visibility (PRC-H069).
 */
export function isLearner(actor: LmsActor): boolean {
  return !canAuthor(actor);
}
/** Actual student principal (may read / act on their own learner records). */
export function isStudent(actor: LmsActor): boolean {
  return actor.roles.some((r) => LEARNER_ROLES.has(r)) && !canAuthor(actor);
}

/** School-bound = has an institution list and is not a tenant/board admin. */
function isSchoolBound(actor: LmsActor): boolean {
  return actor.institutions.length > 0 && !isTenantAdmin(actor);
}

function assertInstitutionAllowed(actor: LmsActor, institutionId: string | null | undefined) {
  if (!institutionId) return;
  if (isSchoolBound(actor) && !actor.institutions.includes(institutionId)) {
    throw new ForbiddenError('Institution is outside the caller scope');
  }
}

/**
 * PRC-M298: the server-derived institution fence for list queries. School-bound
 * callers may only see school-scoped rows for their own institutions (plus
 * board-scoped rows). Applied even when the caller passes no institutionId, so
 * omitting the filter can no longer leak other schools' rows. Tenant/board
 * admins are unfenced (undefined). Derived from the actor, never client input.
 */
function scopeFenceFor(actor: LmsActor): string[] | undefined {
  return isSchoolBound(actor) ? actor.institutions : undefined;
}

function assertScopeTarget(scope: 'board' | 'school', boardId?: string, institutionId?: string) {
  if (scope === 'board' && !boardId) {
    throw new ValidationError('boardId is required for board-scoped content', [
      { field: 'boardId', rule: 'required', message: 'boardId is required when scope=board' },
    ]);
  }
  if (scope === 'school' && !institutionId) {
    throw new ValidationError('institutionId is required for school-scoped content', [
      {
        field: 'institutionId',
        rule: 'required',
        message: 'institutionId is required when scope=school',
      },
    ]);
  }
}

function normaliseQuestions(
  tenantId: string,
  assignmentId: string,
  questions: QuizQuestionInput[],
): Omit<QuizQuestionEntity, 'createdAt'>[] {
  return questions.map((q, index) => {
    const questionType: QuestionType = q.questionType ?? 'mcq';
    const options = q.options ?? [];
    if (questionType === 'mcq') {
      if (options.length < 2) {
        throw new ValidationError('MCQ questions need at least two options', [
          {
            field: `questions[${index}].options`,
            rule: 'min',
            message: 'Provide at least two options',
          },
        ]);
      }
      // PRC-M297: correctOptionIndex is REQUIRED for an MCQ. Previously a missing
      // index defaulted to 0 for the range check but was then stored as -1,
      // silently marking every answer wrong. Fail closed instead.
      if (q.correctOptionIndex === undefined || q.correctOptionIndex === null) {
        throw new ValidationError('correctOptionIndex is required for MCQ questions', [
          {
            field: `questions[${index}].correctOptionIndex`,
            rule: 'required',
            message: 'An MCQ must declare which option is correct',
          },
        ]);
      }
      const idx = q.correctOptionIndex;
      if (idx < 0 || idx >= options.length) {
        throw new ValidationError('correctOptionIndex is out of range', [
          {
            field: `questions[${index}].correctOptionIndex`,
            rule: 'range',
            message: 'correctOptionIndex must reference one of the options',
          },
        ]);
      }
    }
    return {
      id: randomUUID(),
      tenantId,
      assignmentId,
      position: index,
      prompt: q.prompt,
      options,
      correctOptionIndex: q.correctOptionIndex ?? -1,
      points: q.points ?? 1,
      skillId: q.skillId ?? null,
      explanation: q.explanation ?? null,
      questionType,
      bankId: q.bankId ?? null,
      payload: (q.payload as Record<string, unknown> | undefined) ?? {},
    };
  });
}

/**
 * PRC-H023: an MCQ bank item's answer key must reference one of its options; an
 * out-of-range index would silently mis-grade every attempt.
 */
function assertBankAnswerKeyInRange(questionType: string, payload: unknown): void {
  if (questionType !== 'mcq' || !payload || typeof payload !== 'object') return;
  const record = payload as Record<string, unknown>;
  const options = Array.isArray(record.options) ? record.options : null;
  const idx = record.correctOptionIndex;
  if (options === null || idx === undefined) return;
  if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx >= options.length) {
    throw new ValidationError('correctOptionIndex is out of range', [
      {
        field: 'payload.correctOptionIndex',
        rule: 'range',
        message: 'correctOptionIndex must reference one of the options',
      },
    ]);
  }
}

function bankToQuizQuestion(
  tenantId: string,
  assignmentId: string,
  bank: BankQuestionEntity,
  position: number,
): Omit<QuizQuestionEntity, 'createdAt'> {
  const rawOptions = bank.payload.options;
  const options = Array.isArray(rawOptions)
    ? rawOptions.filter((item): item is string => typeof item === 'string')
    : [];
  const correctOptionIndex =
    typeof bank.payload.correctOptionIndex === 'number' ? bank.payload.correctOptionIndex : -1;
  return {
    id: randomUUID(),
    tenantId,
    assignmentId,
    position,
    prompt: bank.prompt,
    options,
    correctOptionIndex,
    points: bank.points,
    skillId: bank.skillId,
    explanation: typeof bank.payload.explanation === 'string' ? bank.payload.explanation : null,
    questionType: bank.questionType,
    bankId: bank.id,
    payload: {
      ...bank.payload,
      tags: bank.tags,
      rubricId:
        bank.rubricId ??
        (typeof bank.payload.rubricId === 'string' ? bank.payload.rubricId : undefined),
    },
  };
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const item of items) {
    const list = grouped.get(key(item)) ?? [];
    list.push(item);
    grouped.set(key(item), list);
  }
  return grouped;
}

function toBankLike(q: QuizQuestionEntity) {
  return {
    id: q.id,
    questionType: q.questionType ?? 'mcq',
    points: q.points,
    skillId: q.skillId,
    correctOptionIndex: q.correctOptionIndex,
    payload: q.payload ?? {},
  };
}

function stripAnswerKey(q: QuizQuestionEntity): QuizQuestionEntity {
  const payload = { ...(q.payload ?? {}) };
  delete payload.correctOptionIndex;
  delete payload.correctOptionIndexes;
  delete payload.correctValue;
  delete payload.pairs;
  return {
    ...q,
    correctOptionIndex: -1,
    explanation: null,
    payload,
  };
}

export interface AssignmentWithQuestions extends AssignmentEntity {
  questions: QuizQuestionEntity[];
  submissionCount?: number;
}

export interface StudentProgress {
  studentId: string;
  skills: Array<{
    skill: SkillEntity;
    mastery: SkillMasteryEntity | null;
  }>;
  summary: { mastered: number; inProgress: number; notStarted: number; averageMastery: number };
}

/**
 * PRC-M527: one domain audit event for a regulated LMS mutation (grades, rubric scores,
 * deletes, publish/close) or a file download (read audit, `operation: 'CREATE'` with
 * `metadata.read: true`, as gradebook does).
 */
export interface LmsAuditEntry {
  tenantId: string;
  action: string;
  entityType: string;
  entityId: string;
  actorId: string | null;
  operation: 'CREATE' | 'UPDATE' | 'DELETE';
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  metadata?: Record<string, unknown>;
}

/**
 * PRC-M527: durable writer for LMS audit events, wired by the gateway to the shared
 * hash-chained audit log. Awaited after the mutation so a failed write surfaces as an error.
 */
export type LmsAuditSink = (entry: LmsAuditEntry) => Promise<void>;

/**
 * PRC-M299: learner -> enrolment (topic 3 Option A). Answers whether a learner
 * principal (JWT sub) is ENROLLED in a section or an institution. The gateway
 * wires a Postgres directory over section_enrollments / enrollments.
 */
export interface LmsLearnerMembership {
  inSection(tenantId: string, learnerUserId: string, sectionId: string): Promise<boolean>;
  inInstitution(tenantId: string, learnerUserId: string, institutionId: string): Promise<boolean>;
  /**
   * PRC-L331: the SIS `students.id` value(s) a learner principal (JWT sub) is.
   * Learner records are keyed by these ids, never by the raw sub.
   */
  studentIdsForLearner(tenantId: string, learnerUserId: string): Promise<string[]>;
}

/**
 * PRC-M302: the SIS roster of a class section (ENROLLED section_enrollments).
 * The gateway wires it over the shared teaching-scope directory. `truncated` is
 * true when the directory capped the list. When `allowedInstitutionIds` is set,
 * a section outside those institutions yields an empty roster.
 */
export interface LmsClassRoster {
  sectionRoster(
    tenantId: string,
    sectionId: string,
    allowedInstitutionIds?: readonly string[],
  ): Promise<{ studentIds: string[]; truncated: boolean }>;
}

/** PRC-M302: class analytics reads at most this many assignments for a class. */
export const CLASS_ANALYTICS_ASSIGNMENT_LIMIT = 200;
/** PRC-M302: and at most this many (newest) submissions per assignment. */
export const CLASS_ANALYTICS_SUBMISSION_LIMIT = 500;

export interface LmsServiceOptions {
  auditSink?: LmsAuditSink | null;
  /** PRC-M302: omitted -> class analytics reports `rosterSource: 'submissions'`. */
  classRoster?: LmsClassRoster | null;
  /** PRC-M299: omitted -> production-like envs refuse learner writes (503). */
  learnerMembership?: LmsLearnerMembership | null;
  /** Defaults to process.env.NODE_ENV (tests override). */
  nodeEnv?: string;
}

export class LmsService {
  private readonly auditSink: LmsAuditSink | null;

  private readonly learnerMembership: LmsLearnerMembership | null;
  private readonly classRoster: LmsClassRoster | null;
  private readonly nodeEnv: string | undefined;
  constructor(
    private readonly repository: LmsRepository,
    options: LmsServiceOptions = {},
  ) {
    this.auditSink = options.auditSink ?? null;
    this.learnerMembership = options.learnerMembership ?? null;
    this.classRoster = options.classRoster ?? null;
    this.nodeEnv = 'nodeEnv' in options ? options.nodeEnv : process.env.NODE_ENV;
  }

  /**
   * PRC-L331: the SIS student id(s) of a student principal, resolved from the JWT
   * sub through the learner directory. Non-students have none. Without a directory
   * production-like environments refuse (503); dev/test fall back to the sub.
   */
  private async ownStudentIds(tenantId: string, actor: LmsActor): Promise<string[]> {
    if (!isStudent(actor) || !actor.userId) return [];
    const membership = this.learnerMembership;
    if (!membership) {
      if (isProductionLike(this.nodeEnv)) {
        throw new AppError(
          'Learner directory is not configured; learner records are unavailable',
          'SERVICE_UNAVAILABLE',
          503,
        );
      }
      return [actor.userId];
    }
    return membership.studentIdsForLearner(tenantId, actor.userId);
  }

  /**
   * Per-student learner data (submissions, PAL plan / progress / attempts):
   * staff see all; a student only their own SIS student id (PRC-L331); everyone
   * else is denied. Guardian → linked-child resolution is not available in the
   * LMS domain, so parents are denied rather than widened (PRC-H069).
   */
  private async assertOwnLearnerRecord(
    tenantId: string,
    actor: LmsActor,
    studentId: string,
    message: string,
  ): Promise<void> {
    if (canAuthor(actor)) return;
    if (!(await this.ownStudentIds(tenantId, actor)).includes(studentId)) {
      throw new ForbiddenError(message);
    }
  }

  /**
   * PRC-M299: a learner (non-staff) acts on a section's / school's work only
   * when ENROLLED there: the section when the target names one, otherwise its
   * institution. Board/tenant-wide targets with neither have no class binding.
   */
  private async assertLearnerMember(
    tenantId: string,
    actor: LmsActor,
    target: { sectionId?: string | null; institutionId?: string | null },
  ): Promise<void> {
    if (canAuthor(actor)) return;
    const sectionId = target.sectionId ?? null;
    const institutionId = target.institutionId ?? null;
    if (!sectionId && !institutionId) return;
    const membership = this.learnerMembership;
    if (!membership) {
      if (isProductionLike(this.nodeEnv)) {
        throw new AppError(
          'Learner enrolment lookup is not configured; learner actions are unavailable',
          'SERVICE_UNAVAILABLE',
          503,
        );
      }
      return;
    }
    const userId = actor.userId;
    const member =
      !!userId &&
      (sectionId
        ? await membership.inSection(tenantId, userId, sectionId)
        : await membership.inInstitution(tenantId, userId, institutionId!));
    if (!member) {
      throw new ForbiddenError(
        sectionId
          ? 'You are not enrolled in the section of this work'
          : 'You are not enrolled in this school',
      );
    }
  }

  /** PRC-M527: no sink configured means no behaviour change. */
  private async audit(entry: LmsAuditEntry): Promise<void> {
    if (this.auditSink) await this.auditSink(entry);
  }

  // ─── Skills ────────────────────────────────────────────────────────────

  async createSkill(
    tenantId: string,
    input: CreateSkillInput,
    actor: LmsActor,
  ): Promise<SkillEntity> {
    if (!canAuthor(actor)) throw new ForbiddenError('Only staff can create skills');
    assertScopeTarget(input.scope, input.boardId, input.institutionId);
    assertInstitutionAllowed(actor, input.institutionId);
    if (input.prerequisiteSkillIds && input.prerequisiteSkillIds.length > 0) {
      const found = await this.repository.findSkillsByIds(tenantId, input.prerequisiteSkillIds);
      if (found.length !== new Set(input.prerequisiteSkillIds).size) {
        throw new ValidationError('Unknown prerequisite skill', [
          {
            field: 'prerequisiteSkillIds',
            rule: 'exists',
            message: 'All prerequisites must exist',
          },
        ]);
      }
    }
    try {
      return await this.repository.createSkill({
        id: randomUUID(),
        tenantId,
        scope: input.scope,
        boardId: input.scope === 'board' ? input.boardId! : null,
        institutionId: input.scope === 'school' ? input.institutionId! : null,
        code: input.code.trim().toUpperCase(),
        name: input.name.trim(),
        subject: input.subject.trim(),
        gradeLevel: input.gradeLevel ?? null,
        description: input.description ?? null,
        prerequisiteSkillIds: input.prerequisiteSkillIds ?? [],
      });
    } catch (error) {
      if (error instanceof Error && /duplicate/i.test(error.message)) {
        throw new ConflictError(`Skill code ${input.code} already exists`);
      }
      throw error;
    }
  }

  async listSkills(
    tenantId: string,
    filter: SkillFilter,
    pagination: PaginationOptions,
    actor: LmsActor,
  ): Promise<PaginatedResult<SkillEntity>> {
    assertInstitutionAllowed(actor, filter.institutionId);
    return this.repository.listSkills(
      tenantId,
      { ...filter, allowedInstitutionIds: scopeFenceFor(actor) },
      pagination,
    );
  }

  // ─── Assignments ───────────────────────────────────────────────────────

  async createAssignment(
    tenantId: string,
    input: CreateAssignmentInput,
    actor: LmsActor,
  ): Promise<AssignmentWithQuestions> {
    if (!canAuthor(actor)) throw new ForbiddenError('Only staff can author assignments');
    assertScopeTarget(input.scope, input.boardId, input.institutionId);
    assertInstitutionAllowed(actor, input.institutionId);
    if (input.scope === 'board' && isSchoolBound(actor)) {
      throw new ForbiddenError('Only board/tenant administrators can publish board-wide content');
    }

    const skillIds = Array.from(new Set<string>(input.skillIds ?? []));
    if (skillIds.length > 0) {
      const found = await this.repository.findSkillsByIds(tenantId, skillIds);
      if (found.length !== skillIds.length) {
        throw new ValidationError('Unknown skill reference', [
          { field: 'skillIds', rule: 'exists', message: 'All skills must exist in this tenant' },
        ]);
      }
    }

    const questions = input.questions ?? [];
    const bankIds = Array.from(new Set<string>(input.bankQuestionIds ?? []));
    if (input.kind !== 'quiz' && (questions.length > 0 || bankIds.length > 0)) {
      throw new ValidationError('Only quizzes may carry questions', [
        { field: 'questions', rule: 'kind', message: 'questions are only valid when kind=quiz' },
      ]);
    }
    const publish = input.publish === true;
    if (publish && input.kind === 'quiz' && questions.length === 0 && bankIds.length === 0) {
      throw new BusinessRuleError('A quiz needs at least one question before it is published');
    }

    const id = randomUUID();
    const fromInline = normaliseQuestions(tenantId, id, questions);
    const fromBank =
      bankIds.length > 0
        ? await this.copyBankQuestions(tenantId, id, bankIds, fromInline.length)
        : [];
    const normalised = [...fromInline, ...fromBank];
    const quizPoints = normalised.reduce((sum, q) => sum + q.points, 0);
    const maxScore = input.maxScore ?? (input.kind === 'quiz' && quizPoints > 0 ? quizPoints : 100);
    const now = new Date();

    // PRC-M300: the assignment row and its questions are written all-or-nothing.
    const created = await this.repository.createAssignmentWithQuestions(
      {
        id,
        tenantId,
        scope: input.scope,
        boardId: input.scope === 'board' ? input.boardId! : null,
        institutionId: input.scope === 'school' ? input.institutionId! : null,
        kind: input.kind,
        title: input.title.trim(),
        description: input.description ?? null,
        subject: input.subject.trim(),
        gradeLevel: input.gradeLevel ?? null,
        sectionId: input.sectionId ?? null,
        academicPeriodId: input.academicPeriodId ?? null,
        skillIds,
        maxScore,
        dueAt: input.dueAt ? new Date(input.dueAt) : null,
        timeLimitMinutes: input.timeLimitMinutes ?? null,
        allowLate: input.allowLate ?? true,
        status: publish ? 'published' : 'draft',
        createdBy: uuidOrNull(actor.userId),
        publishedAt: publish ? now : null,
      },
      normalised,
    );
    return { ...created.assignment, questions: created.questions };
  }

  async updateAssignment(
    tenantId: string,
    id: string,
    input: UpdateAssignmentInput,
    actor: LmsActor,
  ): Promise<AssignmentWithQuestions> {
    if (!canAuthor(actor)) throw new ForbiddenError('Only staff can edit assignments');
    const existing = await this.requireAssignment(tenantId, id, actor);
    if (existing.status === 'archived') {
      throw new BusinessRuleError('Archived assignments are read-only');
    }
    if (input.status) this.assertTransition(existing.status, input.status);
    if (input.questions && existing.kind !== 'quiz') {
      throw new ValidationError('Only quizzes may carry questions', [
        { field: 'questions', rule: 'kind', message: 'questions are only valid when kind=quiz' },
      ]);
    }
    if (input.skillIds) {
      const unique = Array.from(new Set<string>(input.skillIds));
      const found = await this.repository.findSkillsByIds(tenantId, unique);
      if (found.length !== unique.length) {
        throw new ValidationError('Unknown skill reference', [
          { field: 'skillIds', rule: 'exists', message: 'All skills must exist in this tenant' },
        ]);
      }
    }

    // PRC-M300: validate everything before any write, then persist the row and
    // the questions in one repository call (one transaction in Postgres).
    const replacement = input.questions ? normaliseQuestions(tenantId, id, input.questions) : null;
    const targetStatus = input.status ?? existing.status;
    if (targetStatus === 'published' && existing.kind === 'quiz') {
      const questionCount =
        replacement?.length ?? (await this.repository.listQuestions(tenantId, id)).length;
      if (questionCount === 0) {
        throw new BusinessRuleError('A quiz needs at least one question before it is published');
      }
    }
    if (replacement) {
      // Submission answers reference question ids; replacing them would orphan
      // every recorded answer and break grading/analytics.
      const submissions = await this.repository.listSubmissions(
        tenantId,
        { assignmentId: id },
        { page: 1, pageSize: 1 },
      );
      if (submissions.meta.totalItems > 0) {
        throw new ConflictError('Questions cannot be edited once submissions exist');
      }
    }

    const patch: Parameters<LmsRepository['updateAssignment']>[2] = {};
    if (input.title !== undefined) patch.title = input.title.trim();
    if (input.description !== undefined) patch.description = input.description;
    if (input.subject !== undefined) patch.subject = input.subject.trim();
    if (input.gradeLevel !== undefined) patch.gradeLevel = input.gradeLevel;
    if (input.sectionId !== undefined) patch.sectionId = input.sectionId;
    if (input.skillIds !== undefined) patch.skillIds = Array.from(new Set<string>(input.skillIds));
    if (input.maxScore !== undefined) patch.maxScore = input.maxScore;
    if (input.dueAt !== undefined) patch.dueAt = input.dueAt ? new Date(input.dueAt) : null;
    if (input.timeLimitMinutes !== undefined) patch.timeLimitMinutes = input.timeLimitMinutes;
    if (input.allowLate !== undefined) patch.allowLate = input.allowLate;
    if (input.status !== undefined) {
      patch.status = input.status;
      if (input.status === 'published' && !existing.publishedAt) patch.publishedAt = new Date();
    }
    const updated = await this.repository.updateAssignmentWithQuestions(
      tenantId,
      id,
      patch,
      replacement,
    );
    if (!updated) throw new NotFoundError('Assignment not found');
    if (
      input.status !== undefined &&
      input.status !== existing.status &&
      (input.status === 'published' || input.status === 'closed')
    ) {
      await this.audit({
        tenantId,
        action: input.status === 'published' ? 'assignment.publish' : 'assignment.close',
        entityType: 'lms_assignment',
        entityId: id,
        actorId: actor.userId,
        operation: 'UPDATE',
        before: { status: existing.status },
        after: { status: updated.assignment.status },
      });
    }
    return { ...updated.assignment, questions: updated.questions };
  }

  private assertTransition(from: AssignmentEntity['status'], to: AssignmentEntity['status']) {
    const allowed: Record<AssignmentEntity['status'], AssignmentEntity['status'][]> = {
      draft: ['draft', 'published', 'archived'],
      published: ['published', 'closed', 'archived'],
      closed: ['closed', 'published', 'archived'],
      archived: ['archived'],
    };
    if (!allowed[from].includes(to)) {
      throw new BusinessRuleError(`Cannot move assignment from ${from} to ${to}`);
    }
  }

  async publishAssignment(tenantId: string, id: string, actor: LmsActor) {
    return this.updateAssignment(tenantId, id, { status: 'published' }, actor);
  }

  async closeAssignment(tenantId: string, id: string, actor: LmsActor) {
    return this.updateAssignment(tenantId, id, { status: 'closed' }, actor);
  }

  async getAssignment(
    tenantId: string,
    id: string,
    actor: LmsActor,
  ): Promise<AssignmentWithQuestions> {
    const assignment = await this.requireAssignment(tenantId, id, actor);
    if (isLearner(actor) && assignment.status === 'draft') {
      throw new NotFoundError('Assignment not found');
    }
    const questions = await this.repository.listQuestions(tenantId, id);
    const submissions = await this.repository.listSubmissions(
      tenantId,
      { assignmentId: id },
      { page: 1, pageSize: 1 },
    );
    return {
      ...assignment,
      // Learners never see the answer key.
      questions: isLearner(actor) ? questions.map(stripAnswerKey) : questions,
      submissionCount: submissions.meta.totalItems,
    };
  }

  async listAssignments(
    tenantId: string,
    filter: AssignmentFilter,
    pagination: PaginationOptions,
    actor: LmsActor,
  ): Promise<PaginatedResult<AssignmentEntity>> {
    assertInstitutionAllowed(actor, filter.institutionId);
    // School-bound callers without an explicit institution are pinned to their
    // first institution so they never see other schools' school-scoped rows.
    const effective: AssignmentFilter = { ...filter };
    if (isSchoolBound(actor) && !effective.institutionId) {
      effective.institutionId = actor.institutions[0];
    }
    if (isLearner(actor)) effective.status = effective.status ?? 'published';
    if (isLearner(actor) && effective.status !== 'published' && effective.status !== 'closed') {
      throw new ForbiddenError('Learners can only list published or closed work');
    }
    return this.repository.listAssignments(tenantId, effective, pagination);
  }

  async deleteAssignment(tenantId: string, id: string, actor: LmsActor): Promise<void> {
    if (!canAuthor(actor)) throw new ForbiddenError('Only staff can delete assignments');
    const existing = await this.requireAssignment(tenantId, id, actor);
    if (existing.status !== 'draft') {
      throw new BusinessRuleError('Only draft assignments can be deleted; archive instead');
    }
    await this.repository.deleteAssignment(tenantId, id);
    await this.audit({
      tenantId,
      action: 'assignment.delete',
      entityType: 'lms_assignment',
      entityId: id,
      actorId: actor.userId,
      operation: 'DELETE',
      before: { status: existing.status, title: existing.title, kind: existing.kind },
      after: null,
    });
  }

  private async requireAssignment(
    tenantId: string,
    id: string,
    actor: LmsActor,
  ): Promise<AssignmentEntity> {
    const assignment = await this.repository.findAssignmentById(tenantId, id);
    if (!assignment) throw new NotFoundError('Assignment not found');
    if (assignment.scope === 'school') {
      // Cross-school IDOR guard: school-bound actors only see their own school.
      if (isSchoolBound(actor) && !actor.institutions.includes(assignment.institutionId!)) {
        throw new NotFoundError('Assignment not found');
      }
    }
    return assignment;
  }

  // ─── Submissions ───────────────────────────────────────────────────────

  /**
   * PRC-M301: record when the learner opens a quiz. The first start wins; calling
   * again returns it unchanged, so the time-limit clock cannot be reset.
   */
  async startQuizAttempt(
    tenantId: string,
    assignmentId: string,
    input: StartQuizAttemptInput,
    actor: LmsActor,
    now: Date = new Date(),
  ): Promise<QuizAttemptStartEntity> {
    const assignment = await this.requireAssignment(tenantId, assignmentId, actor);
    await this.assertOwnLearnerRecord(
      tenantId,
      actor,
      input.studentId,
      'Students can only start their own quiz attempts',
    );
    assertInstitutionAllowed(actor, input.institutionId);
    await this.assertLearnerMember(tenantId, actor, assignment);
    if (assignment.kind !== 'quiz') {
      throw new BusinessRuleError('Only quizzes have attempts to start');
    }
    if (assignment.status !== 'published') {
      throw new BusinessRuleError('Assignment is not open for submissions');
    }
    if (await this.repository.findSubmission(tenantId, assignmentId, input.studentId)) {
      throw new ConflictError('Student already submitted this assignment');
    }
    return this.repository.startQuizAttempt({
      id: randomUUID(),
      tenantId,
      assignmentId,
      studentId: input.studentId,
      institutionId: input.institutionId ?? assignment.institutionId,
      startedAt: now,
      deadlineAt:
        assignment.timeLimitMinutes != null
          ? new Date(now.getTime() + assignment.timeLimitMinutes * 60_000)
          : null,
    });
  }

  /** PRC-M301: a timed quiz needs a recorded start and must arrive before its deadline. */
  private async assertWithinTimeLimit(
    tenantId: string,
    assignment: AssignmentEntity,
    studentId: string,
    now: Date,
  ): Promise<void> {
    if (assignment.kind !== 'quiz' || assignment.timeLimitMinutes == null) return;
    const start = await this.repository.findQuizAttemptStart(tenantId, assignment.id, studentId);
    if (!start) {
      throw new BusinessRuleError('Start this timed quiz before submitting it');
    }
    const deadline =
      start.deadlineAt ??
      new Date(start.startedAt.getTime() + assignment.timeLimitMinutes * 60_000);
    if (now.getTime() > deadline.getTime() + QUIZ_TIME_LIMIT_GRACE_MS) {
      throw new BusinessRuleError('The time limit for this quiz has passed');
    }
  }

  async submit(
    tenantId: string,
    assignmentId: string,
    input: CreateSubmissionInput,
    actor: LmsActor,
    now: Date = new Date(),
  ): Promise<SubmissionEntity> {
    const assignment = await this.requireAssignment(tenantId, assignmentId, actor);
    await this.assertOwnLearnerRecord(
      tenantId,
      actor,
      input.studentId,
      'Students can only submit their own work',
    );
    assertInstitutionAllowed(actor, input.institutionId);
    await this.assertLearnerMember(tenantId, actor, assignment);
    if (assignment.status !== 'published') {
      throw new BusinessRuleError('Assignment is not open for submissions');
    }
    const existing = await this.repository.findSubmission(tenantId, assignmentId, input.studentId);
    if (existing) throw new ConflictError('Student already submitted this assignment');

    const late = assignment.dueAt != null && now.getTime() > assignment.dueAt.getTime();
    if (late && !assignment.allowLate) {
      throw new BusinessRuleError('Deadline has passed and late submissions are not allowed');
    }
    await this.assertWithinTimeLimit(tenantId, assignment, input.studentId, now);

    let score: number | null = null;
    let status: SubmissionEntity['status'] = late ? 'late' : 'submitted';
    let autoGraded = false;
    let gradedAt: Date | null = null;
    const answers = input.answers ?? [];
    let palResults: ReturnType<typeof gradeObjectiveQuiz>['results'] = [];

    if (assignment.kind === 'quiz') {
      const questions = await this.repository.listQuestions(tenantId, assignmentId);
      if (answers.length === 0) {
        throw new ValidationError('Quiz submissions require answers', [
          { field: 'answers', rule: 'required', message: 'Provide at least one answer' },
        ]);
      }
      const graded = gradeObjectiveQuiz(questions.map(toBankLike), answers);
      // PRC-M301: the partial score of an essay-pending quiz is on the same
      // assignment scale as a fully auto-graded one (and as the rubric total).
      score = scaleToAssignment(graded.score, graded.maxScore, assignment.maxScore);
      if (!graded.pendingEssay) {
        status = 'graded';
        autoGraded = true;
        gradedAt = now;
      }
      palResults = graded.results;
    } else if (answers.length > 0) {
      throw new ValidationError('Only quizzes accept answers', [
        { field: 'answers', rule: 'kind', message: 'answers are only valid for quizzes' },
      ]);
    }

    let saved: SubmissionEntity;
    try {
      saved = await this.repository.createSubmission({
        id: randomUUID(),
        tenantId,
        assignmentId,
        studentId: input.studentId,
        institutionId: input.institutionId ?? assignment.institutionId,
        status,
        content: input.content ?? null,
        attachments: input.attachments ?? [],
        answers,
        score,
        autoGraded,
        feedback: null,
        submittedAt: now,
        gradedAt,
        gradedBy: null,
      });
    } catch (error) {
      if (error instanceof Error && /duplicate/i.test(error.message)) {
        throw new ConflictError('Student already submitted this assignment');
      }
      throw error;
    }

    // PRC-M295: PAL mastery moves only once the submission is stored, so a
    // duplicate or failed insert never double-counts attempts.
    for (const r of palResults) {
      if (!r.skillId) continue;
      await this.applyPalAttempt(tenantId, input.studentId, r.skillId, {
        correct: r.correct,
        source: 'quiz',
        sourceId: assignmentId,
        institutionId: input.institutionId ?? assignment.institutionId,
        now,
      });
    }
    return saved;
  }

  async grade(
    tenantId: string,
    submissionId: string,
    input: GradeSubmissionInput,
    actor: LmsActor,
    now: Date = new Date(),
  ): Promise<SubmissionEntity> {
    if (!canAuthor(actor)) throw new ForbiddenError('Only staff can grade');
    const submission = await this.repository.findSubmissionById(tenantId, submissionId);
    if (!submission) throw new NotFoundError('Submission not found');
    const assignment = await this.requireAssignment(tenantId, submission.assignmentId, actor);
    if (input.score > assignment.maxScore) {
      throw new ValidationError('Score exceeds the assignment maximum', [
        { field: 'score', rule: 'max', message: `score must be ≤ ${assignment.maxScore}` },
      ]);
    }
    const updated = await this.repository.updateSubmission(tenantId, submissionId, {
      score: input.score,
      feedback: input.feedback ?? null,
      status: input.returnToStudent ? 'returned' : 'graded',
      gradedAt: now,
      gradedBy: uuidOrNull(actor.userId),
      autoGraded: false,
    });
    if (!updated) throw new NotFoundError('Submission not found');
    await this.audit({
      tenantId,
      action: 'submission.grade',
      entityType: 'lms_submission',
      entityId: submissionId,
      actorId: actor.userId,
      operation: 'UPDATE',
      before: { score: submission.score, status: submission.status },
      after: { score: updated.score, status: updated.status },
      metadata: { assignmentId: assignment.id, studentId: submission.studentId },
    });

    // Homework/assignment grades feed the PAL ledger for the linked skills:
    // ≥ 60 % counts as a correct attempt. PRC-M296: only on the submission's
    // first grading — re-grades and overrides of auto-graded quizzes (already
    // fed by submit) never re-count attempts.
    const firstGrading = submission.gradedAt == null;
    if (firstGrading && assignment.skillIds.length > 0 && assignment.maxScore > 0) {
      const correct = input.score / assignment.maxScore >= 0.6;
      for (const skillId of assignment.skillIds) {
        await this.applyPalAttempt(tenantId, submission.studentId, skillId, {
          correct,
          source: assignment.kind === 'quiz' ? 'quiz' : assignment.kind,
          sourceId: assignment.id,
          institutionId: submission.institutionId,
          now,
        });
      }
    }
    return updated;
  }

  async listSubmissions(
    tenantId: string,
    filter: SubmissionFilter,
    pagination: PaginationOptions,
    actor: LmsActor,
  ): Promise<PaginatedResult<SubmissionEntity>> {
    const effective: SubmissionFilter = { ...filter };
    if (isLearner(actor)) {
      if (!isStudent(actor) || !actor.userId) {
        throw new ForbiddenError('Only staff or the submitting student can list submissions');
      }
      // PRC-L331: list by the learner's SIS student id, not the JWT sub.
      const own = await this.ownStudentIds(tenantId, actor);
      if (own.length === 0) {
        throw new ForbiddenError('No student record is linked to this account');
      }
      if (own.length > 1) {
        throw new ConflictError('This account is linked to more than one student record');
      }
      effective.studentId = own[0];
    }
    if (effective.assignmentId)
      await this.requireAssignment(tenantId, effective.assignmentId, actor);
    return this.repository.listSubmissions(tenantId, effective, pagination);
  }

  async getSubmission(tenantId: string, id: string, actor: LmsActor): Promise<SubmissionEntity> {
    const submission = await this.repository.findSubmissionById(tenantId, id);
    if (!submission) throw new NotFoundError('Submission not found');
    if (
      isLearner(actor) &&
      !(await this.ownStudentIds(tenantId, actor)).includes(submission.studentId)
    ) {
      throw new NotFoundError('Submission not found');
    }
    await this.requireAssignment(tenantId, submission.assignmentId, actor);
    return submission;
  }

  // ─── Spiral PAL ────────────────────────────────────────────────────────

  private async applyPalAttempt(
    tenantId: string,
    studentId: string,
    skillId: string,
    opts: {
      correct: boolean;
      responseTimeMs?: number | null;
      source: PracticeAttemptEntity['source'];
      sourceId: string | null;
      institutionId: string | null;
      now: Date;
    },
  ): Promise<SkillMasteryEntity> {
    const current = await this.repository.findMastery(tenantId, studentId, skillId);
    const next = applyAttempt(current ?? INITIAL_MASTERY, {
      correct: opts.correct,
      responseTimeMs: opts.responseTimeMs ?? null,
      now: opts.now,
    });
    const saved = await this.repository.upsertMastery({
      id: current?.id ?? randomUUID(),
      tenantId,
      studentId,
      skillId,
      institutionId: opts.institutionId ?? current?.institutionId ?? null,
      ...next,
    });
    await this.repository.recordAttempt({
      id: randomUUID(),
      tenantId,
      studentId,
      skillId,
      source: opts.source,
      sourceId: opts.sourceId,
      correct: opts.correct,
      responseTimeMs: opts.responseTimeMs ?? null,
      masteryAfter: next.mastery,
    });
    return saved;
  }

  async recordAttempt(
    tenantId: string,
    studentId: string,
    input: RecordAttemptInput,
    actor: LmsActor,
    now: Date = new Date(),
  ): Promise<SkillMasteryEntity> {
    await this.assertOwnLearnerRecord(
      tenantId,
      actor,
      studentId,
      'Students can only practise as themselves',
    );
    assertInstitutionAllowed(actor, input.institutionId);
    if (input.itemId) return this.answerPracticeItem(tenantId, studentId, input, now);
    // PRC-L132: a self-reported { skillId, correct } is accepted from staff only
    // (an observed attempt). Learners answer a server-issued practice item.
    if (!canAuthor(actor)) {
      throw new ForbiddenError('Learners record practice by answering a server-issued item');
    }
    if (!input.skillId || input.correct === undefined) {
      throw new ValidationError('skillId and correct are required', [
        { field: 'skillId', rule: 'required', message: 'Provide skillId and correct, or itemId' },
      ]);
    }
    const skill = await this.repository.findSkillById(tenantId, input.skillId);
    if (!skill) throw new NotFoundError('Skill not found');
    return this.applyPalAttempt(tenantId, studentId, input.skillId, {
      correct: input.correct,
      responseTimeMs: input.responseTimeMs ?? null,
      source: 'practice',
      sourceId: null,
      institutionId: input.institutionId ?? null,
      now,
    });
  }

  /**
   * PRC-L132: issue one practice item for a skill: an objective question-bank item
   * tagged with the skill, returned without its answer key. Rate limited per student.
   */
  async issuePracticeItem(
    tenantId: string,
    studentId: string,
    input: IssuePracticeItemInput,
    actor: LmsActor,
    now: Date = new Date(),
  ): Promise<IssuedPracticeItem> {
    await this.assertOwnLearnerRecord(
      tenantId,
      actor,
      studentId,
      'Students can only practise as themselves',
    );
    assertInstitutionAllowed(actor, input.institutionId);
    const skill = await this.repository.findSkillById(tenantId, input.skillId);
    if (!skill) throw new NotFoundError('Skill not found');
    const issued = await this.repository.countPracticeItemsIssuedSince(
      tenantId,
      studentId,
      new Date(now.getTime() - 60 * 60_000),
    );
    if (issued >= PAL_PRACTICE_ITEMS_PER_HOUR) {
      throw new AppError(
        `Practice limit reached (${PAL_PRACTICE_ITEMS_PER_HOUR} items per hour); try again later`,
        'RATE_LIMITED',
        429,
      );
    }
    const candidates = await this.repository.listPracticeQuestionsForSkill(tenantId, skill.id);
    if (candidates.length === 0) {
      throw new BusinessRuleError('No practice questions are tagged with this skill yet');
    }
    const bank = candidates[randomInt(candidates.length)]!;
    const item = await this.repository.issuePracticeItem({
      id: randomUUID(),
      tenantId,
      studentId,
      skillId: skill.id,
      bankQuestionId: bank.id,
      institutionId: input.institutionId ?? null,
      issuedAt: now,
      expiresAt: new Date(now.getTime() + PAL_PRACTICE_ITEM_TTL_MS),
      answeredAt: null,
      correct: null,
    });
    const view = stripAnswerKey({
      ...bankToQuizQuestion(tenantId, item.id, bank, 0),
      createdAt: item.issuedAt,
    });
    const { explanation: _explanation, ...payload } = view.payload ?? {};
    return {
      id: item.id,
      skillId: item.skillId,
      issuedAt: item.issuedAt,
      expiresAt: item.expiresAt,
      question: {
        prompt: view.prompt,
        questionType: view.questionType ?? 'mcq',
        options: view.options,
        points: view.points,
        payload,
      },
    };
  }

  /**
   * PRC-L132: grade the answer to an issued item on the server, consume the item
   * (once), then feed mastery with the server-derived result and response time.
   */
  private async answerPracticeItem(
    tenantId: string,
    studentId: string,
    input: RecordAttemptInput,
    now: Date,
  ): Promise<SkillMasteryEntity> {
    const item = await this.repository.findPracticeItem(tenantId, input.itemId!);
    if (!item || item.studentId !== studentId) throw new NotFoundError('Practice item not found');
    if (item.answeredAt) throw new ConflictError('This practice item was already answered');
    if (now.getTime() > item.expiresAt.getTime()) {
      throw new BusinessRuleError('This practice item has expired; request a new one');
    }
    if (!input.answer) {
      throw new ValidationError('answer is required', [
        { field: 'answer', rule: 'required', message: 'Answer the practice item' },
      ]);
    }
    const [bank] = await this.repository.findBankQuestionsByIds(tenantId, [item.bankQuestionId]);
    if (!bank) throw new NotFoundError('Practice item not found');
    const question = toBankLike({
      ...bankToQuizQuestion(tenantId, item.id, bank, 0),
      createdAt: item.issuedAt,
    });
    const graded = gradeObjectiveItem(question, { ...input.answer, questionId: question.id });
    const answered = await this.repository.answerPracticeItem(
      tenantId,
      item.id,
      graded.correct,
      now,
    );
    if (!answered) throw new ConflictError('This practice item was already answered');
    return this.applyPalAttempt(tenantId, studentId, item.skillId, {
      correct: graded.correct,
      responseTimeMs: Math.min(now.getTime() - item.issuedAt.getTime(), 3_600_000),
      source: 'practice',
      sourceId: item.id,
      institutionId: item.institutionId,
      now,
    });
  }

  async getPlan(
    tenantId: string,
    studentId: string,
    query: PlanQuery,
    actor: LmsActor,
    now: Date = new Date(),
  ): Promise<SpiralPlan> {
    await this.assertOwnLearnerRecord(
      tenantId,
      actor,
      studentId,
      'Students can only view their own plan',
    );
    assertInstitutionAllowed(actor, query.institutionId);
    const skills = await this.repository.listSkills(
      tenantId,
      {
        institutionId: query.institutionId,
        boardId: query.boardId,
        subject: query.subject,
      },
      { page: 1, pageSize: 200 },
    );
    const mastery = await this.repository.listMastery(tenantId, { studentId });
    return buildSpiralPlan({
      skills: skills.data.map((s) => ({
        id: s.id,
        name: s.name,
        subject: s.subject,
        prerequisiteSkillIds: s.prerequisiteSkillIds,
      })),
      mastery: mastery.map((m) => ({
        skillId: m.skillId,
        mastery: m.mastery,
        dueAt: m.dueAt,
        streak: m.streak,
      })),
      now,
      limit: query.limit ?? 10,
    });
  }

  async getProgress(
    tenantId: string,
    studentId: string,
    query: PlanQuery,
    actor: LmsActor,
  ): Promise<StudentProgress> {
    await this.assertOwnLearnerRecord(
      tenantId,
      actor,
      studentId,
      'Students can only view their own progress',
    );
    assertInstitutionAllowed(actor, query.institutionId);
    const skills = await this.repository.listSkills(
      tenantId,
      { institutionId: query.institutionId, boardId: query.boardId, subject: query.subject },
      { page: 1, pageSize: 200 },
    );
    const mastery = await this.repository.listMastery(tenantId, { studentId });
    const bySkill = new Map(mastery.map((m) => [m.skillId, m]));
    let mastered = 0;
    let inProgress = 0;
    let notStarted = 0;
    let total = 0;
    const rows = skills.data.map((skill) => {
      const m = bySkill.get(skill.id) ?? null;
      if (!m) notStarted += 1;
      else if (m.mastery >= 0.8) mastered += 1;
      else inProgress += 1;
      total += m?.mastery ?? 0;
      return { skill, mastery: m };
    });
    return {
      studentId,
      skills: rows,
      summary: {
        mastered,
        inProgress,
        notStarted,
        averageMastery: rows.length ? Math.round((total / rows.length) * 10_000) / 10_000 : 0,
      },
    };
  }

  async listAttempts(
    tenantId: string,
    studentId: string,
    pagination: PaginationOptions,
    actor: LmsActor,
  ): Promise<PaginatedResult<PracticeAttemptEntity>> {
    await this.assertOwnLearnerRecord(
      tenantId,
      actor,
      studentId,
      'Students can only view their own attempts',
    );
    return this.repository.listAttempts(tenantId, studentId, pagination);
  }

  private async copyBankQuestions(
    tenantId: string,
    assignmentId: string,
    bankIds: string[],
    startPosition: number,
  ): Promise<Omit<QuizQuestionEntity, 'createdAt'>[]> {
    const found = await this.repository.findBankQuestionsByIds(tenantId, bankIds);
    if (found.length !== bankIds.length) {
      throw new ValidationError('Unknown bank question', [
        { field: 'bankQuestionIds', rule: 'exists', message: 'All bank questions must exist' },
      ]);
    }
    const byId = new Map(found.map((q) => [q.id, q]));
    return bankIds.map((id, i) =>
      bankToQuizQuestion(tenantId, assignmentId, byId.get(id)!, startPosition + i),
    );
  }

  async assembleFromBank(
    tenantId: string,
    assignmentId: string,
    questionIds: string[],
    actor: LmsActor,
  ): Promise<AssignmentWithQuestions> {
    if (!canAuthor(actor)) throw new ForbiddenError('Only staff can assemble quizzes');
    const assignment = await this.requireAssignment(tenantId, assignmentId, actor);
    if (assignment.kind !== 'quiz') {
      throw new ValidationError('Only quizzes may carry questions', [
        { field: 'questionIds', rule: 'kind', message: 'questions are only valid when kind=quiz' },
      ]);
    }
    const existing = await this.repository.listQuestions(tenantId, assignmentId);
    const copied = await this.copyBankQuestions(
      tenantId,
      assignmentId,
      questionIds,
      existing.length,
    );
    const merged = [
      ...existing.map((q, i) => ({ ...q, position: i })),
      ...copied.map((q, i) => ({ ...q, position: existing.length + i })),
    ];
    const questions = await this.repository.replaceQuestions(tenantId, assignmentId, merged);
    return { ...assignment, questions };
  }

  async createBankQuestion(
    tenantId: string,
    input: CreateBankQuestionInput,
    actor: LmsActor,
  ): Promise<BankQuestionEntity> {
    if (!canAuthor(actor)) throw new ForbiddenError('Only staff can author the question bank');
    assertScopeTarget(input.scope, input.boardId, input.institutionId);
    assertInstitutionAllowed(actor, input.institutionId);
    assertBankAnswerKeyInRange(input.questionType, input.payload);
    return this.repository.createBankQuestion({
      id: randomUUID(),
      tenantId,
      scope: input.scope,
      boardId: input.scope === 'board' ? input.boardId! : null,
      institutionId: input.scope === 'school' ? input.institutionId! : null,
      subject: input.subject.trim(),
      gradeLevel: input.gradeLevel ?? null,
      tags: (input.tags ?? []).map((t) => t.trim()).filter(Boolean),
      questionType: input.questionType,
      prompt: input.prompt.trim(),
      payload: (input.payload as Record<string, unknown> | undefined) ?? {},
      points: input.points ?? 1,
      skillId: input.skillId ?? null,
      rubricId: input.rubricId ?? null,
      difficulty: input.difficulty ?? 'medium',
      createdBy: uuidOrNull(actor.userId),
    });
  }

  async listBankQuestions(
    tenantId: string,
    filter: BankQuestionFilter,
    pagination: { page: number; pageSize: number },
    actor: LmsActor,
  ) {
    // NEW-g5_academic-003: the question bank is an authoring surface whose rows
    // carry the answer key (correctOptionIndex / correctValue / pairs). It must
    // never be readable by learners, who could otherwise read correct answers
    // for an upcoming quiz. Gate on canAuthor, not the coarse lms.learn action.
    if (!canAuthor(actor)) throw new ForbiddenError('Only staff can read the question bank');
    assertInstitutionAllowed(actor, filter.institutionId);
    return this.repository.listBankQuestions(
      tenantId,
      { ...filter, allowedInstitutionIds: scopeFenceFor(actor) },
      pagination,
    );
  }

  async getBankQuestion(
    tenantId: string,
    id: string,
    actor: LmsActor,
  ): Promise<BankQuestionEntity> {
    // NEW-g5_academic-003: see listBankQuestions — the bank exposes answer keys.
    if (!canAuthor(actor)) throw new ForbiddenError('Only staff can read the question bank');
    const row = await this.repository.findBankQuestion(tenantId, id);
    if (!row) throw new NotFoundError('Question not found');
    if (
      row.scope === 'school' &&
      isSchoolBound(actor) &&
      !actor.institutions.includes(row.institutionId!)
    ) {
      throw new NotFoundError('Question not found');
    }
    return row;
  }

  async createRubric(tenantId: string, input: CreateRubricInput, actor: LmsActor) {
    if (!canAuthor(actor)) throw new ForbiddenError('Only staff can create rubrics');
    assertScopeTarget(input.scope, input.boardId, input.institutionId);
    assertInstitutionAllowed(actor, input.institutionId);
    const rubric = await this.repository.createRubric({
      id: randomUUID(),
      tenantId,
      scope: input.scope,
      boardId: input.scope === 'board' ? input.boardId! : null,
      institutionId: input.scope === 'school' ? input.institutionId! : null,
      name: input.name.trim(),
      subject: input.subject ?? null,
      gradeLevel: input.gradeLevel ?? null,
      createdBy: uuidOrNull(actor.userId),
    });
    const criteria = await this.repository.replaceRubricCriteria(
      tenantId,
      rubric.id,
      input.criteria.map((c, i) => ({
        id: randomUUID(),
        tenantId,
        rubricId: rubric.id,
        position: i,
        name: c.name.trim(),
        description: c.description ?? null,
        maxPoints: c.maxPoints,
        levels: c.levels,
      })),
    );
    return { ...rubric, criteria };
  }

  async getRubric(tenantId: string, id: string, actor: LmsActor) {
    if (!canAuthor(actor)) throw new ForbiddenError('Only staff can view rubrics');
    const rubric = await this.repository.findRubric(tenantId, id);
    if (!rubric) throw new NotFoundError('Rubric not found');
    const criteria = await this.repository.listRubricCriteria(tenantId, id);
    return { ...rubric, criteria };
  }

  async listRubrics(
    tenantId: string,
    filter: { institutionId?: string; boardId?: string; subject?: string },
    pagination: { page: number; pageSize: number },
    actor: LmsActor,
  ) {
    assertInstitutionAllowed(actor, filter.institutionId);
    return this.repository.listRubrics(
      tenantId,
      { ...filter, allowedInstitutionIds: scopeFenceFor(actor) },
      pagination,
    );
  }

  async gradeWithRubric(
    tenantId: string,
    submissionId: string,
    input: GradeRubricInput,
    actor: LmsActor,
    now: Date = new Date(),
  ): Promise<SubmissionEntity> {
    if (!canAuthor(actor)) throw new ForbiddenError('Only staff can grade');
    const submission = await this.repository.findSubmissionById(tenantId, submissionId);
    if (!submission) throw new NotFoundError('Submission not found');
    const assignment = await this.requireAssignment(tenantId, submission.assignmentId, actor);
    const questions = await this.repository.listQuestions(tenantId, assignment.id);
    const essay = input.questionId
      ? questions.find((q) => q.id === input.questionId)
      : questions.find((q) => q.questionType === 'essay');
    const criteriaById = new Map<string, RubricCriterionEntity>();
    const rubricId =
      essay && typeof essay.payload?.rubricId === 'string'
        ? essay.payload.rubricId
        : questions.find(
            (q) => q.questionType === 'essay' && typeof q.payload?.rubricId === 'string',
          )?.payload?.rubricId;
    if (typeof rubricId === 'string') {
      for (const c of await this.repository.listRubricCriteria(tenantId, rubricId)) {
        criteriaById.set(c.id, c);
      }
    }
    // PRC-M479: rubric grading requires a linked rubric, and every score must belong
    // to it, pick a real level, and award exactly that level's points (<= maxPoints).
    if (typeof rubricId !== 'string' || criteriaById.size === 0) {
      throw new BusinessRuleError('Attach a rubric to the essay question before rubric grading');
    }
    const seen = new Set<string>();
    const fieldErrors: Array<{ field: string; rule: string; message: string }> = [];
    input.scores.forEach((s, i) => {
      const criterion = criteriaById.get(s.criterionId);
      if (!criterion) {
        fieldErrors.push({
          field: `scores[${i}].criterionId`,
          rule: 'rubric',
          message: 'Criterion does not belong to the linked rubric',
        });
        return;
      }
      if (seen.has(s.criterionId)) {
        fieldErrors.push({
          field: `scores[${i}].criterionId`,
          rule: 'unique',
          message: 'Each criterion may be scored once',
        });
      }
      seen.add(s.criterionId);
      if (criterion.levels.length > 0) {
        const level = criterion.levels[s.levelIndex];
        if (!level) {
          fieldErrors.push({
            field: `scores[${i}].levelIndex`,
            rule: 'range',
            message: `levelIndex must be between 0 and ${criterion.levels.length - 1}`,
          });
        } else if (Math.abs(level.points - s.points) > 1e-9) {
          fieldErrors.push({
            field: `scores[${i}].points`,
            rule: 'level',
            message: `Points must equal the selected level's points (${level.points})`,
          });
        }
      }
      if (s.points > criterion.maxPoints) {
        fieldErrors.push({
          field: `scores[${i}].points`,
          rule: 'range',
          message: `Points cannot exceed the criterion maximum (${criterion.maxPoints})`,
        });
      }
    });
    if (fieldErrors.length > 0) {
      throw new ValidationError('Invalid rubric scores', fieldErrors);
    }
    const scored = input.scores.map((s) => ({
      criterionId: s.criterionId,
      points: s.points,
      maxPoints: criteriaById.get(s.criterionId)!.maxPoints,
    }));
    const essayPoints = essay?.points ?? assignment.maxScore;
    const essayResult = gradeEssay(scored, essayPoints);
    const objective = gradeObjectiveQuiz(questions.map(toBankLike), submission.answers);
    const combined = objective.results
      .filter((r) => r.questionType !== 'essay')
      .reduce((s, r) => s + r.score, 0);
    // PRC-M301: question points scale to the assignment maximum, as at submit.
    const total = scaleToAssignment(
      combined + essayResult.score,
      objective.maxScore,
      assignment.maxScore,
    );
    // PRC-M479: a graded total can never exceed the assignment maximum.
    if (total > assignment.maxScore + 1e-9) {
      throw new ValidationError('Graded total exceeds the assignment maximum', [
        {
          field: 'scores',
          rule: 'range',
          message: `Total ${Math.round(total * 100) / 100} exceeds the assignment maximum (${assignment.maxScore})`,
        },
      ]);
    }
    await this.repository.replaceRubricScores(
      tenantId,
      submissionId,
      input.scores.map((s) => ({
        id: randomUUID(),
        tenantId,
        submissionId,
        criterionId: s.criterionId,
        questionId: input.questionId ?? essay?.id ?? null,
        levelIndex: s.levelIndex,
        points: s.points,
        comment: s.comment ?? null,
        scoredBy: uuidOrNull(actor.userId),
      })),
    );
    const updated = await this.repository.updateSubmission(tenantId, submissionId, {
      score: Math.round(total * 100) / 100,
      feedback: input.feedback ?? submission.feedback,
      status: input.returnToStudent ? 'returned' : 'graded',
      gradedAt: now,
      gradedBy: uuidOrNull(actor.userId),
      autoGraded: false,
    });
    if (!updated) throw new NotFoundError('Submission not found');
    await this.audit({
      tenantId,
      action: 'submission.rubric_grade',
      entityType: 'lms_submission',
      entityId: submissionId,
      actorId: actor.userId,
      operation: 'UPDATE',
      before: { score: submission.score, status: submission.status },
      after: {
        score: updated.score,
        status: updated.status,
        rubricScores: input.scores.map((sc) => ({
          criterionId: sc.criterionId,
          levelIndex: sc.levelIndex,
          points: sc.points,
        })),
      },
      metadata: { assignmentId: assignment.id, studentId: submission.studentId, rubricId },
    });
    return updated;
  }

  async getQuizAnalytics(
    tenantId: string,
    assignmentId: string,
    actor: LmsActor,
  ): Promise<QuizAnalytics> {
    if (!canAuthor(actor)) throw new ForbiddenError('Only staff can view analytics');
    const assignment = await this.requireAssignment(tenantId, assignmentId, actor);
    const questions = await this.repository.listQuestions(tenantId, assignmentId);
    const submissions = await this.repository.listSubmissions(
      tenantId,
      { assignmentId },
      { page: 1, pageSize: 500 },
    );
    const scores = submissions.data.map((s) => s.score).filter((s): s is number => s != null);
    const items = questions.map((q) => {
      let correctCount = 0;
      let attemptCount = 0;
      for (const sub of submissions.data) {
        const answer = sub.answers.find((a) => a.questionId === q.id);
        if (!answer && q.questionType !== 'essay') continue;
        attemptCount += 1;
        if (q.questionType === 'essay') {
          const full = (sub.score ?? 0) >= assignment.maxScore * 0.6;
          if (full) correctCount += 1;
        } else {
          const graded = gradeObjectiveQuiz([toBankLike(q)], sub.answers);
          if (graded.results[0]?.correct) correctCount += 1;
        }
      }
      return {
        questionId: q.id,
        prompt: q.prompt,
        questionType: q.questionType ?? 'mcq',
        difficulty: itemDifficulty(correctCount, attemptCount),
        correctCount,
        attemptCount,
      };
    });
    const students = submissions.data.map((s) => {
      const answered = s.answers.length;
      const total = questions.length;
      return {
        studentId: s.studentId,
        score: s.score,
        answered,
        total,
        completion: total === 0 ? 0 : Math.round((answered / total) * 100) / 100,
      };
    });
    return {
      assignmentId,
      submissionCount: submissions.data.length,
      mean: mean(scores),
      median: median(scores),
      items,
      students,
    };
  }

  async uploadAssignmentFile(
    tenantId: string,
    assignmentId: string,
    input: UploadFileInput,
    actor: LmsActor,
  ): Promise<AssignmentFileEntity> {
    const assignment = await this.requireAssignment(tenantId, assignmentId, actor);
    if (input.submissionId) {
      const sub = await this.repository.findSubmissionById(tenantId, input.submissionId);
      if (!sub) throw new NotFoundError('Submission not found');
      if (
        isLearner(actor) &&
        !(await this.ownStudentIds(tenantId, actor)).includes(sub.studentId)
      ) {
        throw new ForbiddenError('Students can only upload to their own submission');
      }
      await this.assertLearnerMember(tenantId, actor, assignment);
    } else if (!canAuthor(actor)) {
      throw new ForbiddenError('Only staff can attach files to an assignment');
    }
    let bytes: Buffer;
    try {
      bytes = decodeBase64Payload(input.contentBase64);
    } catch {
      throw new ValidationError('Invalid base64 payload', [
        { field: 'contentBase64', rule: 'base64', message: 'contentBase64 must be valid base64' },
      ]);
    }
    try {
      assertAllowedUpload(input.mimeType, bytes.length, bytes);
    } catch (error) {
      throw new ValidationError((error as Error).message, [
        { field: 'mimeType', rule: 'allow-list', message: (error as Error).message },
      ]);
    }
    const id = randomUUID();
    const stored = await putLmsFile(tenantId, id, input.filename, bytes);
    return this.repository.createAssignmentFile({
      id,
      tenantId,
      assignmentId,
      submissionId: input.submissionId ?? null,
      filename: input.filename,
      mimeType: input.mimeType,
      byteSize: stored.byteSize,
      storageKey: stored.storageKey,
      createdBy: uuidOrNull(actor.userId),
    });
  }

  async listAssignmentFiles(
    tenantId: string,
    assignmentId: string,
    actor: LmsActor,
    submissionId?: string,
  ) {
    await this.requireAssignment(tenantId, assignmentId, actor);
    const files = await this.repository.listAssignmentFiles(tenantId, assignmentId, submissionId);
    if (!isLearner(actor)) return files;
    // Restricted principals: assignment attachments + their own submission files only.
    const allowed: typeof files = [];
    for (const file of files) {
      if (await this.canReadFile(tenantId, file, actor)) allowed.push(file);
    }
    return allowed;
  }
  private async canReadFile(
    tenantId: string,
    file: AssignmentFileEntity,
    actor: LmsActor,
  ): Promise<boolean> {
    if (!isLearner(actor) || file.submissionId === null) return true;
    if (!isStudent(actor) || !actor.userId) return false;
    const sub = await this.repository.findSubmissionById(tenantId, file.submissionId);
    return sub !== null && (await this.ownStudentIds(tenantId, actor)).includes(sub.studentId);
  }

  async signedFileDownload(tenantId: string, fileId: string, actor: LmsActor) {
    const file = await this.repository.findAssignmentFile(tenantId, fileId);
    if (!file) throw new NotFoundError('File not found');
    await this.requireAssignment(tenantId, file.assignmentId, actor);
    if (!(await this.canReadFile(tenantId, file, actor))) throw new NotFoundError('File not found');
    const token = createLmsFileDownloadToken(tenantId, file.id);
    return { ...file, ...token, url: `/lms/files/${file.id}/download?token=${token.token}` };
  }

  async downloadFile(tenantId: string, fileId: string, token: string, actor: LmsActor) {
    const file = await this.repository.findAssignmentFile(tenantId, fileId);
    if (!file) throw new NotFoundError('File not found');
    await this.requireAssignment(tenantId, file.assignmentId, actor);
    if (!(await this.canReadFile(tenantId, file, actor))) throw new NotFoundError('File not found');
    const verified = verifyLmsFileDownloadToken(tenantId, fileId, token);
    if (!verified.ok) throw new ForbiddenError(verified.reason);
    await this.audit({
      tenantId,
      action: 'file.download',
      entityType: 'lms_assignment_file',
      entityId: file.id,
      actorId: actor.userId,
      operation: 'CREATE',
      metadata: {
        read: true,
        assignmentId: file.assignmentId,
        submissionId: file.submissionId ?? null,
      },
    });
    return file;
  }

  async createDiscussion(
    tenantId: string,
    input: CreateDiscussionInput,
    actor: LmsActor,
  ): Promise<DiscussionEntity> {
    if (!canAuthor(actor)) throw new ForbiddenError('Only staff can open discussions');
    assertInstitutionAllowed(actor, input.institutionId);
    return this.repository.createDiscussion({
      id: randomUUID(),
      tenantId,
      institutionId: input.institutionId ?? null,
      classKey: input.classKey.trim(),
      title: input.title.trim(),
      locked: false,
      createdBy: uuidOrNull(actor.userId),
    });
  }

  async listDiscussions(
    tenantId: string,
    filter: { institutionId?: string; classKey?: string },
    pagination: { page: number; pageSize: number },
    actor: LmsActor,
  ) {
    assertInstitutionAllowed(actor, filter.institutionId);
    return this.repository.listDiscussions(tenantId, filter, pagination);
  }

  /** PRC-M108: a page of discussions with their posts, in two repository reads. */
  async listDiscussionsWithPosts(
    tenantId: string,
    filter: { institutionId?: string; classKey?: string },
    pagination: { page: number; pageSize: number },
    actor: LmsActor,
  ) {
    const listed = await this.listDiscussions(tenantId, filter, pagination, actor);
    const posts = await this.repository.listDiscussionPostsFor(
      tenantId,
      listed.data.map((d) => d.id),
    );
    const byThread = new Map<string, DiscussionPostEntity[]>();
    for (const post of posts) {
      if (isLearner(actor) && post.hidden) continue;
      const list = byThread.get(post.discussionId) ?? [];
      list.push(post);
      byThread.set(post.discussionId, list);
    }
    return {
      ...listed,
      data: listed.data.map((d) => ({ ...d, posts: byThread.get(d.id) ?? [] })),
    };
  }

  async getDiscussion(tenantId: string, id: string, actor: LmsActor) {
    const discussion = await this.repository.findDiscussion(tenantId, id);
    if (!discussion) throw new NotFoundError('Discussion not found');
    assertInstitutionAllowed(actor, discussion.institutionId);
    const posts = await this.repository.listDiscussionPosts(tenantId, id);
    return {
      ...discussion,
      posts: isLearner(actor) ? posts.filter((p) => !p.hidden) : posts,
    };
  }

  async lockDiscussion(tenantId: string, id: string, locked: boolean, actor: LmsActor) {
    if (!canAuthor(actor)) throw new ForbiddenError('Only staff can lock discussions');
    await this.getDiscussion(tenantId, id, actor);
    const updated = await this.repository.setDiscussionLocked(tenantId, id, locked);
    if (!updated) throw new NotFoundError('Discussion not found');
    return updated;
  }

  async createPost(
    tenantId: string,
    discussionId: string,
    input: CreatePostInput,
    actor: LmsActor,
  ): Promise<DiscussionPostEntity> {
    const discussion = await this.repository.findDiscussion(tenantId, discussionId);
    if (!discussion) throw new NotFoundError('Discussion not found');
    assertInstitutionAllowed(actor, discussion.institutionId);
    if (discussion.locked && !canAuthor(actor)) {
      throw new ForbiddenError('This discussion is locked');
    }
    await this.assertLearnerMember(tenantId, actor, { institutionId: discussion.institutionId });
    if (input.parentId) {
      const parent = await this.repository.findDiscussionPost(tenantId, input.parentId);
      if (!parent || parent.discussionId !== discussionId) {
        throw new ValidationError('Unknown parent post', [
          { field: 'parentId', rule: 'exists', message: 'parentId must belong to this thread' },
        ]);
      }
    }
    return this.repository.createDiscussionPost({
      id: randomUUID(),
      tenantId,
      discussionId,
      parentId: input.parentId ?? null,
      body: input.body.trim(),
      pinned: false,
      hidden: false,
      createdBy: uuidOrNull(actor.userId),
    });
  }

  async pinPost(
    tenantId: string,
    discussionId: string,
    postId: string,
    pinned: boolean,
    actor: LmsActor,
  ) {
    if (!canAuthor(actor)) throw new ForbiddenError('Only staff can pin posts');
    await this.getDiscussion(tenantId, discussionId, actor);
    const post = await this.repository.findDiscussionPost(tenantId, postId);
    if (!post || post.discussionId !== discussionId) throw new NotFoundError('Post not found');
    const updated = await this.repository.setPostPinned(tenantId, postId, pinned);
    if (!updated) throw new NotFoundError('Post not found');
    return updated;
  }

  async hidePost(
    tenantId: string,
    discussionId: string,
    postId: string,
    hidden: boolean,
    actor: LmsActor,
  ) {
    if (!canAuthor(actor)) throw new ForbiddenError('Only staff can hide posts');
    await this.getDiscussion(tenantId, discussionId, actor);
    const post = await this.repository.findDiscussionPost(tenantId, postId);
    if (!post || post.discussionId !== discussionId) throw new NotFoundError('Post not found');
    const updated = await this.repository.setPostHidden(tenantId, postId, hidden);
    if (!updated) throw new NotFoundError('Post not found');
    return updated;
  }

  async createContentItem(
    tenantId: string,
    input: CreateContentItemInput,
    actor: LmsActor,
  ): Promise<ContentItemEntity> {
    if (!canAuthor(actor)) throw new ForbiddenError('Only staff can author content');
    assertScopeTarget(input.scope, input.boardId, input.institutionId);
    assertInstitutionAllowed(actor, input.institutionId);
    let objectKey: string | null = null;
    let mimeType: string | null = input.mimeType ?? null;
    if (input.kind === 'file') {
      if (!input.contentBase64 || !input.mimeType) {
        throw new ValidationError('File content needs contentBase64 and mimeType', [
          { field: 'contentBase64', rule: 'required', message: 'Upload a file' },
        ]);
      }
      const bytes = decodeBase64Payload(input.contentBase64);
      try {
        assertAllowedUpload(input.mimeType, bytes.length, bytes);
      } catch (error) {
        throw new ValidationError((error as Error).message, [
          { field: 'mimeType', rule: 'allow-list', message: (error as Error).message },
        ]);
      }
      const stored = await putLmsFile(tenantId, randomUUID(), input.title, bytes);
      objectKey = stored.storageKey;
      mimeType = input.mimeType;
    }
    return this.repository.createContentItem({
      id: randomUUID(),
      tenantId,
      scope: input.scope,
      boardId: input.scope === 'board' ? input.boardId! : null,
      institutionId: input.scope === 'school' ? input.institutionId! : null,
      title: input.title.trim(),
      kind: input.kind,
      body: input.body ?? null,
      tags: (input.tags ?? []).map((t) => t.trim()).filter(Boolean),
      classKey: input.classKey ?? null,
      subject: input.subject ?? null,
      objectKey,
      mimeType,
      published: input.published === true,
      createdBy: uuidOrNull(actor.userId),
    });
  }

  async listContentItems(
    tenantId: string,
    filter: {
      institutionId?: string;
      boardId?: string;
      subject?: string;
      classKey?: string;
      published?: boolean;
      scope?: 'board' | 'school';
    },
    pagination: { page: number; pageSize: number },
    actor: LmsActor,
  ) {
    assertInstitutionAllowed(actor, filter.institutionId);
    const effective = { ...filter };
    if (isLearner(actor)) effective.published = true;
    return this.repository.listContentItems(
      tenantId,
      { ...effective, allowedInstitutionIds: scopeFenceFor(actor) },
      pagination,
    );
  }

  async getContentItem(tenantId: string, id: string, actor: LmsActor) {
    const item = await this.repository.findContentItem(tenantId, id);
    if (!item) throw new NotFoundError('Content not found');
    if (isLearner(actor) && !item.published) throw new NotFoundError('Content not found');
    // PRC-M298: a school-bound caller must not read another school's content.
    if (item.scope === 'school' && isSchoolBound(actor) && item.institutionId) {
      if (!actor.institutions.includes(item.institutionId)) {
        throw new NotFoundError('Content not found');
      }
    }
    return item;
  }

  async getClassAnalytics(
    tenantId: string,
    query: { classKey: string; institutionId?: string; boardId?: string },
    actor: LmsActor,
  ) {
    if (!canAuthor(actor)) throw new ForbiddenError('Only staff can view class analytics');
    assertInstitutionAllowed(actor, query.institutionId);
    const listed = await this.repository.listAssignments(
      tenantId,
      {
        institutionId: query.institutionId,
        boardId: query.boardId,
      },
      { page: 1, pageSize: CLASS_ANALYTICS_ASSIGNMENT_LIMIT },
    );
    const assignments = listed.data.filter(
      (a) => a.gradeLevel === query.classKey || a.sectionId === query.classKey,
    );
    // PRC-M302: say when the window cut data instead of truncating silently.
    let truncated = listed.meta.totalItems > listed.data.length;
    let submissionCount = 0;
    const students = new Set<string>();
    const scores: number[] = [];
    const skillHits = new Map<string, { label: string; correct: number; attempts: number }>();
    // PRC-L330: two batched reads instead of two queries per assignment.
    const assignmentIds = assignments.map((a) => a.id);
    const [allSubmissions, allQuestions] = await Promise.all([
      this.repository.listSubmissionsForAssignments(tenantId, assignmentIds),
      this.repository.listQuestionsForAssignments(tenantId, assignmentIds),
    ]);
    const submissionsByAssignment = groupBy(allSubmissions, (s) => s.assignmentId);
    const questionsByAssignment = groupBy(allQuestions, (q) => q.assignmentId);
    for (const assignment of assignments) {
      // Same per-assignment window as before (newest 500 submissions).
      const allForAssignment = submissionsByAssignment.get(assignment.id) ?? [];
      if (allForAssignment.length > CLASS_ANALYTICS_SUBMISSION_LIMIT) truncated = true;
      const submissions = allForAssignment.slice(0, CLASS_ANALYTICS_SUBMISSION_LIMIT);
      submissionCount += submissions.length;
      const questions = questionsByAssignment.get(assignment.id) ?? [];
      for (const sub of submissions) {
        students.add(sub.studentId);
        if (sub.score != null) scores.push(sub.score);
        const graded = gradeObjectiveQuiz(questions.map(toBankLike), sub.answers);
        for (const r of graded.results) {
          if (r.questionType === 'essay') continue;
          const key = r.skillId ?? 'untagged';
          const current = skillHits.get(key) ?? {
            label: r.skillId ?? 'untagged',
            correct: 0,
            attempts: 0,
          };
          current.attempts += 1;
          if (r.correct) current.correct += 1;
          skillHits.set(key, current);
        }
        for (const q of questions) {
          const rawTags = q.payload?.tags;
          const tags = Array.isArray(rawTags)
            ? rawTags.filter((item): item is string => typeof item === 'string')
            : [];
          for (const tag of tags) {
            const key = `tag:${tag}`;
            const current = skillHits.get(key) ?? { label: tag, correct: 0, attempts: 0 };
            const hit = graded.results.find((r) => r.questionId === q.id);
            current.attempts += 1;
            if (hit?.correct) current.correct += 1;
            skillHits.set(key, current);
          }
        }
      }
    }
    // PRC-M302: a section classKey uses the real SIS roster. Otherwise (grade
    // level, or no roster port) only submitters are known: rosterSource says so
    // and missingStudentIds stays empty because it cannot be computed. The read
    // is fenced like the assignment window: to the requested institution, else to
    // a school-bound caller's own institutions, so another school's section
    // roster never comes back as missingStudentIds.
    const rosterFence = query.institutionId ? [query.institutionId] : scopeFenceFor(actor);
    const roster =
      this.classRoster && UUID_RE.test(query.classKey)
        ? await this.classRoster.sectionRoster(tenantId, query.classKey, rosterFence)
        : null;
    if (roster?.truncated) truncated = true;
    const rosterSize = roster ? roster.studentIds.length : students.size;
    const missingStudentIds = roster ? roster.studentIds.filter((id) => !students.has(id)) : [];
    return {
      classKey: query.classKey,
      assignmentCount: assignments.length,
      submissionCount,
      uniqueStudents: students.size,
      rosterSize,
      rosterSource: roster ? ('sis' as const) : ('submissions' as const),
      submissionRate:
        assignments.length === 0 || rosterSize === 0
          ? 0
          : Math.round((submissionCount / (assignments.length * rosterSize)) * 10000) / 10000,
      missingStudentIds,
      truncated,
      averageScore: mean(scores) ?? 0,
      masteryBySkill: Array.from(skillHits.entries()).map(([id, row]) => ({
        skillId: id,
        label: row.label,
        attempts: row.attempts,
        averageMastery: itemDifficulty(row.correct, row.attempts) ?? 0,
      })),
    };
  }

  async createLesson(
    tenantId: string,
    input: CreateLessonInput,
    actor: LmsActor,
  ): Promise<LessonEntity> {
    if (!canAuthor(actor)) throw new ForbiddenError('Only staff can author lessons');
    assertScopeTarget(input.scope, input.boardId, input.institutionId);
    assertInstitutionAllowed(actor, input.institutionId);
    return this.repository.createLesson({
      id: randomUUID(),
      tenantId,
      scope: input.scope,
      boardId: input.scope === 'board' ? input.boardId! : null,
      institutionId: input.scope === 'school' ? input.institutionId! : null,
      title: input.title.trim(),
      subject: input.subject ?? null,
      gradeLevel: input.gradeLevel ?? null,
      description: input.description ?? null,
      published: input.published === true,
      createdBy: uuidOrNull(actor.userId),
    });
  }

  async listLessons(
    tenantId: string,
    filter: { institutionId?: string; boardId?: string; subject?: string; published?: boolean },
    pagination: { page: number; pageSize: number },
    actor: LmsActor,
  ) {
    assertInstitutionAllowed(actor, filter.institutionId);
    const effective = { ...filter };
    if (isLearner(actor)) effective.published = true;
    return this.repository.listLessons(
      tenantId,
      { ...effective, allowedInstitutionIds: scopeFenceFor(actor) },
      pagination,
    );
  }

  /** PRC-M108: a page of lessons with their resources, in two repository reads. */
  async listLessonsWithResources(
    tenantId: string,
    filter: { institutionId?: string; boardId?: string; subject?: string; published?: boolean },
    pagination: { page: number; pageSize: number },
    actor: LmsActor,
  ) {
    const listed = await this.listLessons(tenantId, filter, pagination, actor);
    const resources = await this.repository.listLessonResourcesFor(
      tenantId,
      listed.data.map((l) => l.id),
    );
    const byLesson = new Map<string, LessonResourceEntity[]>();
    for (const resource of resources) {
      const list = byLesson.get(resource.lessonId) ?? [];
      list.push(resource);
      byLesson.set(resource.lessonId, list);
    }
    return {
      ...listed,
      data: listed.data.map((l) => ({ ...l, resources: byLesson.get(l.id) ?? [] })),
    };
  }

  async getLesson(tenantId: string, id: string, actor: LmsActor) {
    const lesson = await this.repository.findLesson(tenantId, id);
    if (!lesson) throw new NotFoundError('Lesson not found');
    if (isLearner(actor) && !lesson.published) throw new NotFoundError('Lesson not found');
    // PRC-M298: a school-bound caller must not read another school's lesson.
    if (lesson.scope === 'school' && isSchoolBound(actor) && lesson.institutionId) {
      if (!actor.institutions.includes(lesson.institutionId)) {
        throw new NotFoundError('Lesson not found');
      }
    }
    const resources = await this.repository.listLessonResources(tenantId, id);
    return { ...lesson, resources };
  }

  async addLessonResource(
    tenantId: string,
    lessonId: string,
    input: CreateLessonResourceInput,
    actor: LmsActor,
  ): Promise<LessonResourceEntity> {
    if (!canAuthor(actor)) throw new ForbiddenError('Only staff can add resources');
    const lesson = await this.repository.findLesson(tenantId, lessonId);
    if (!lesson) throw new NotFoundError('Lesson not found');
    const existing = await this.repository.listLessonResources(tenantId, lessonId);
    let storageKey: string | null = null;
    if (input.kind === 'file') {
      if (!input.contentBase64 || !input.mimeType) {
        throw new ValidationError('File resources need contentBase64 and mimeType', [
          { field: 'contentBase64', rule: 'required', message: 'Upload a file' },
        ]);
      }
      const bytes = decodeBase64Payload(input.contentBase64);
      assertAllowedUpload(input.mimeType, bytes.length, bytes);
      const stored = await putLmsFile(tenantId, randomUUID(), input.title, bytes);
      storageKey = stored.storageKey;
    }
    return this.repository.createLessonResource({
      id: randomUUID(),
      tenantId,
      lessonId,
      kind: input.kind,
      title: input.title.trim(),
      url: input.url ?? null,
      storageKey,
      mimeType: input.mimeType ?? null,
      position: existing.length,
    });
  }
  /** World-class rollover — clone published assignments as drafts (no submissions). */
  async cloneAssignmentsForPeriod(
    tenantId: string,
    actorId: string,
    sourcePeriodId: string,
    targetPeriodId: string,
    options: { dryRun?: boolean } = {},
  ): Promise<{ cloned: number; source: number }> {
    // PRC-M305: read every page (no silent 500 cap) for both periods.
    const source = (await this.listAllAssignmentsInPeriod(tenantId, sourcePeriodId)).filter(
      (a) => a.status === 'published' || a.status === 'closed' || a.status === 'draft',
    );
    // Skip if the same title already exists in the target (idempotent re-runs).
    const targetTitles = new Set(
      (await this.listAllAssignmentsInPeriod(tenantId, targetPeriodId)).map((a) =>
        a.title.toLowerCase(),
      ),
    );
    const pending = source.filter((a) => !targetTitles.has(a.title.toLowerCase()));
    if (options.dryRun) {
      return { cloned: pending.length, source: source.length };
    }
    let cloned = 0;
    for (const assignment of pending) {
      const { createdAt: _c, updatedAt: _u, ...rest } = assignment;
      const id = randomUUID();
      // PRC-M305: carry the quiz questions (and the rubric references in their
      // payload) over to the clone, with fresh ids, in the same transaction.
      const questions = (await this.repository.listQuestions(tenantId, assignment.id)).map(
        ({ createdAt: _qc, ...q }) => ({ ...q, id: randomUUID(), tenantId, assignmentId: id }),
      );
      await this.repository.createAssignmentWithQuestions(
        {
          ...rest,
          id,
          academicPeriodId: targetPeriodId,
          status: 'draft',
          createdBy: actorId,
          publishedAt: null,
        },
        questions,
      );
      cloned += 1;
    }
    return { cloned, source: source.length };
  }

  private async listAllAssignmentsInPeriod(
    tenantId: string,
    academicPeriodId: string,
  ): Promise<AssignmentEntity[]> {
    const all: AssignmentEntity[] = [];
    for (let page = 1; ; page += 1) {
      const listed = await this.repository.listAssignments(
        tenantId,
        { academicPeriodId },
        { page, pageSize: 500 },
      );
      all.push(...listed.data);
      if (listed.data.length === 0 || page >= listed.meta.totalPages) return all;
    }
  }

  async createModule(
    tenantId: string,
    actorId: string,
    input: {
      title: string;
      classKey?: string;
      institutionId?: string;
      academicPeriodId?: string;
      position?: number;
      published?: boolean;
    },
    actor: LmsActor,
  ) {
    // PRC-M304: authoring surface — only staff may create modules, and a
    // school-bound author may only target their own institution.
    if (!canAuthor(actor)) throw new ForbiddenError('Only staff can create modules');
    assertInstitutionAllowed(actor, input.institutionId);
    const id = randomUUID();
    return this.repository.createModule({
      id,
      tenantId,
      title: input.title,
      classKey: input.classKey ?? null,
      institutionId: input.institutionId ?? null,
      academicPeriodId: input.academicPeriodId ?? null,
      position: input.position ?? 0,
      published: input.published ?? false,
      createdBy: actorId,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }

  async addModuleItem(
    tenantId: string,
    moduleId: string,
    input: {
      itemType: 'assignment' | 'content' | 'discussion' | 'url';
      itemId?: string;
      title: string;
      position?: number;
      required?: boolean;
    },
    actor: LmsActor,
  ) {
    // PRC-M304: only staff may add items, scoped to the module's institution.
    if (!canAuthor(actor)) throw new ForbiddenError('Only staff can edit modules');
    const module = await this.repository.findModule(tenantId, moduleId);
    if (!module) throw new NotFoundError('Module not found');
    assertInstitutionAllowed(actor, module.institutionId ?? undefined);
    // PRC-M304: a referenced item (assignment/content/discussion) must exist so
    // dangling itemIds are rejected rather than silently accepted.
    if (input.itemId) {
      await this.assertModuleItemExists(tenantId, input.itemType, input.itemId);
    }
    const id = randomUUID();
    return this.repository.createModuleItem({
      id,
      tenantId,
      moduleId,
      itemType: input.itemType,
      itemId: input.itemId ?? null,
      title: input.title,
      position: input.position ?? 0,
      required: input.required ?? false,
      createdAt: new Date(),
    });
  }

  /** PRC-M304: verify a module item target exists in this tenant. */
  private async assertModuleItemExists(
    tenantId: string,
    itemType: 'assignment' | 'content' | 'discussion' | 'url',
    itemId: string,
  ): Promise<void> {
    let found: unknown = null;
    if (itemType === 'assignment') {
      found = await this.repository.findAssignmentById(tenantId, itemId);
    } else if (itemType === 'content') {
      found = await this.repository.findContentItem(tenantId, itemId);
    } else if (itemType === 'discussion') {
      found = await this.repository.findDiscussion(tenantId, itemId);
    } else {
      // 'url' items carry no referenced row.
      return;
    }
    if (!found) {
      throw new ValidationError('Module item target does not exist', [
        { field: 'itemId', rule: 'exists', message: `No ${itemType} found for itemId` },
      ]);
    }
  }

  async listModules(
    tenantId: string,
    filter: { classKey?: string; academicPeriodId?: string; institutionId?: string },
    actor: LmsActor,
  ) {
    // PRC-M304: fence school-bound callers and hide unpublished modules from learners.
    assertInstitutionAllowed(actor, filter.institutionId);
    const fence = scopeFenceFor(actor);
    const modules = await this.repository.listModules(tenantId, filter);
    return modules.filter((m) => {
      if (isLearner(actor) && !m.published) return false;
      if (fence && m.institutionId && !fence.includes(m.institutionId)) return false;
      return true;
    });
  }

  async listModuleItems(tenantId: string, moduleId: string, actor: LmsActor) {
    const module = await this.repository.findModule(tenantId, moduleId);
    if (!module) throw new NotFoundError('Module not found');
    if (isLearner(actor) && !module.published) throw new NotFoundError('Module not found');
    if (
      module.institutionId &&
      isSchoolBound(actor) &&
      !actor.institutions.includes(module.institutionId)
    ) {
      throw new NotFoundError('Module not found');
    }
    return this.repository.listModuleItems(tenantId, moduleId);
  }

  /**
   * PRC-L330: modules with their items, read in one batched query instead of a
   * findModule + listModuleItems round trip per module. `listModules` already applies
   * the learner and institution fences that `listModuleItems` re-checks per module.
   */
  async attachModuleItems(tenantId: string, modules: LmsModuleEntity[]) {
    const items = await this.repository.listModuleItemsForModules(
      tenantId,
      modules.map((m) => m.id),
    );
    const byModule = groupBy(items, (item) => item.moduleId);
    return modules.map((mod) => ({ ...mod, items: byModule.get(mod.id) ?? [] }));
  }
}
