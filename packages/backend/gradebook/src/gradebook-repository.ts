import type { GradeBand } from './gpa-engine.js';

/** PRC-M264: optimistic-concurrency guard for grade writes. */
export type GradeEntryWriteGuard = {
  expectedUpdatedAt: string;
  requireUnlocked?: boolean;
};

export type GradeEntryEntity = {
  id: string;
  tenantId: string;
  sectionId: string | null;
  studentId: string;
  assessmentCode: string | null;
  numericScore: number | null;
  letterGrade: string | null;
  enteredBy: string | null;
  enteredAt: string;
  lockedAt: string | null;
  publishedAt: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

export type CreditRuleEntity = {
  id: string;
  tenantId: string;
  boardId: string | null;
  code: string;
  name: string;
  credits: number;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

export type GradingScaleEntity = {
  id: string;
  tenantId: string;
  boardId: string;
  code: string;
  name: string;
  scaleType: string;
  isDefault: boolean;
  bands: GradeBand[];
  createdAt: string;
  updatedAt: string;
};

export type GpaSnapshotEntity = {
  id: string;
  tenantId: string;
  studentId: string;
  academicPeriodId: string | null;
  weightedGpa: number | null;
  unweightedGpa: number | null;
  creditsEarned: number | null;
  computedAt: string;
  metadata: Record<string, unknown>;
  createdAt: string;
};

export type TranscriptIssuanceEntity = {
  id: string;
  tenantId: string;
  studentId: string;
  version: number;
  status: 'DRAFT' | 'ISSUED' | 'VOIDED';
  issuedAt: string | null;
  issuedBy: string | null;
  artifactUri: string | null;
  checksumSha256: string | null;
  /** HMAC-SHA256 over checksum; required for ISSUED rows at the DB (069/076). */
  signatureHmac?: string | null;
  /**
   * PRC-L292 (db/sql/329): KMS_HMAC for dedicated-key seals; LEGACY_UNSIGNED for
   * 076's unkeyed backfill (not a verifiable signature). New issuances are KMS_HMAC.
   */
  sealStatus?: 'KMS_HMAC' | 'LEGACY_UNSIGNED' | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

export type ExportJobEntity = {
  id: string;
  tenantId: string;
  boardId: string;
  institutionId: string | null;
  jobType: string;
  status: 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
  requestedBy: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  artifactUri: string | null;
  errorMessage: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

export type SectionSummary = {
  id: string;
  tenantId: string;
  institutionId: string;
  academicPeriodId: string;
  code: string;
  name: string;
  status: string;
};

/**
 * PRC-H066: section membership lookups that scope grade writes.
 *
 * - Teacher binding: the principal is linked to a staff row (`staff.user_id`, 098) that is the
 *   section's `primary_teacher_id` or the `teacher_staff_id` of an active `section_meetings` row.
 * - Student binding: the student has an `ENROLLED` row in `section_enrollments`.
 */
export interface GradebookSectionMembership {
  /** Staff ids linked to any of `principalIds` that teach `sectionId` (empty when none). */
  listTeacherStaffIdsForSection(
    tenantId: string,
    sectionId: string,
    principalIds: readonly string[],
  ): Promise<string[]>;
  isStudentEnrolledInSection(
    tenantId: string,
    sectionId: string,
    studentId: string,
  ): Promise<boolean>;
}

export function isGradebookSectionMembership(value: unknown): value is GradebookSectionMembership {
  const candidate = value as Partial<GradebookSectionMembership> | null | undefined;
  return (
    typeof candidate?.listTeacherStaffIdsForSection === 'function' &&
    typeof candidate.isStudentEnrolledInSection === 'function'
  );
}

export type ListGradeEntriesFilter = {
  sectionId?: string;
  studentId?: string;
  /** PRC-M269: batch-load many students in one query. */
  studentIds?: string[];
};

export type ListTranscriptsFilter = {
  studentId?: string;
};

export type ListSectionsFilter = {
  institutionId?: string;
  academicPeriodId?: string;
};

export type BoardSummary = {
  id: string;
  tenantId: string;
  code: string;
  name: string;
};

export type InstitutionSummary = {
  id: string;
  tenantId: string;
  boardId: string;
  code: string;
  name: string;
};

export type BoardCodeEntity = {
  id: string;
  tenantId: string;
  boardId: string;
  institutionId: string;
  codeType: string;
  codeValue: string;
  label: string | null;
};

export type BoardExportCandidateGrade = {
  assessmentCode: string | null;
  numericScore: number | null;
  letterGrade: string | null;
};

export type BoardExportCandidate = {
  studentId: string;
  firstName: string;
  lastName: string;
  nationalId: string | null;
  institutionId: string;
  grades: BoardExportCandidateGrade[];
  latestTranscript: {
    version: number;
    checksumSha256: string | null;
    issuedAt: string | null;
  } | null;
};

export type ListBoardExportCandidatesFilter = {
  institutionId: string;
  boardId?: string;
  studentIds?: string[];
  /** Cap on the cohort (first N in national-id order); absent = the whole cohort (AIT-T13-001). */
  limit?: number;
};

/** Enrichment for `app.grade_change_*` GUCs read by `grade_entries_write_change_audit`. */
export type GradeChangeAuditContext = {
  action?: string;
  actorId?: string | null;
};

export interface GradebookRepository {
  /**
   * When true, Postgres trigger `trg_grade_entries_write_change_audit` writes
   * `grade_change_audit`. Pass {@link GradeChangeAuditContext} on mutate and
   * skip app-side `appendAudit`.
   */
  readonly writesAuditViaDatabase?: boolean;

  listGradeEntries(tenantId: string, filter?: ListGradeEntriesFilter): Promise<GradeEntryEntity[]>;
  findGradeEntry(
    tenantId: string,
    keys: { studentId: string; sectionId?: string | null; assessmentCode?: string | null },
  ): Promise<GradeEntryEntity | null>;
  getGradeEntry(tenantId: string, id: string): Promise<GradeEntryEntity | null>;
  createGradeEntry(
    row: GradeEntryEntity,
    audit?: GradeChangeAuditContext,
  ): Promise<GradeEntryEntity>;
  /**
   * PRC-M264: with `guard`, the row is re-read under a row lock and the write
   * fails with ConflictError (409) when `updatedAt` moved since the caller's
   * read or (requireUnlocked) the row became locked/published.
   */
  updateGradeEntry(
    tenantId: string,
    id: string,
    patch: Partial<GradeEntryEntity>,
    audit?: GradeChangeAuditContext,
    guard?: GradeEntryWriteGuard,
  ): Promise<GradeEntryEntity | null>;

  listCreditRules(tenantId: string, boardId?: string): Promise<CreditRuleEntity[]>;
  getCreditRuleByCode(tenantId: string, code: string): Promise<CreditRuleEntity | null>;
  createCreditRule(row: CreditRuleEntity): Promise<CreditRuleEntity>;

  listGradingScales(tenantId: string, boardId?: string): Promise<GradingScaleEntity[]>;
  getGradingScale(tenantId: string, id: string): Promise<GradingScaleEntity | null>;
  getDefaultGradingScale(tenantId: string, boardId: string): Promise<GradingScaleEntity | null>;

  createGpaSnapshot(row: GpaSnapshotEntity): Promise<GpaSnapshotEntity>;
  listGpaSnapshots(tenantId: string, studentId: string): Promise<GpaSnapshotEntity[]>;
  getGpaSnapshot(tenantId: string, id: string): Promise<GpaSnapshotEntity | null>;

  listTranscripts(
    tenantId: string,
    filter?: ListTranscriptsFilter,
  ): Promise<TranscriptIssuanceEntity[]>;
  getTranscript(tenantId: string, id: string): Promise<TranscriptIssuanceEntity | null>;
  getLatestTranscriptVersion(tenantId: string, studentId: string): Promise<number>;
  createTranscript(row: TranscriptIssuanceEntity): Promise<TranscriptIssuanceEntity>;

  createExportJob(row: ExportJobEntity): Promise<ExportJobEntity>;
  getExportJob(tenantId: string, id: string): Promise<ExportJobEntity | null>;
  updateExportJob(
    tenantId: string,
    id: string,
    patch: Partial<ExportJobEntity>,
  ): Promise<ExportJobEntity | null>;
  /**
   * PRC-M270: atomically claim a job for processing. Moves QUEUED -> RUNNING (or re-claims a
   * RUNNING row whose lease, measured from started_at, expired before `staleBefore`). Returns the
   * claimed row, or null when another runner holds it / it is terminal / it does not exist.
   */
  claimExportJob(
    tenantId: string,
    id: string,
    startedAt: string,
    staleBefore: string,
  ): Promise<ExportJobEntity | null>;
  listExportJobs(tenantId: string, jobType?: string): Promise<ExportJobEntity[]>;

  listSections(tenantId: string, filter?: ListSectionsFilter): Promise<SectionSummary[]>;
  getSection(tenantId: string, id: string): Promise<SectionSummary | null>;

  getBoard(tenantId: string, id: string): Promise<BoardSummary | null>;
  getBoardByCode(tenantId: string, code: string): Promise<BoardSummary | null>;
  listBoards(tenantId: string): Promise<BoardSummary[]>;
  getInstitution(tenantId: string, id: string): Promise<InstitutionSummary | null>;
  /** M4-P2: true when a non-deleted student with this id exists in the tenant. */
  studentExists(tenantId: string, studentId: string): Promise<boolean>;
  listInstitutionsByBoard(tenantId: string, boardId: string): Promise<InstitutionSummary[]>;
  listBoardCodes(
    tenantId: string,
    filter: { institutionId: string; boardId?: string },
  ): Promise<BoardCodeEntity[]>;
  listBoardExportCandidates(
    tenantId: string,
    filter: ListBoardExportCandidatesFilter,
  ): Promise<BoardExportCandidate[]>;
}
