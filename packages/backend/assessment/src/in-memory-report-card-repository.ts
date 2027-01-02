/**
 * In-Memory Report Card Repository Implementations
 *
 * Used for testing the report card service without a database.
 */
import type {
  ReportCardTemplateEntity,
  ReportCardTemplateRepository,
  TeacherCommentEntity,
  TeacherCommentRepository,
  InstitutionBrandingEntity,
  InstitutionBrandingRepository,
  ReportCardJobEntity,
  ReportCardJobRepository,
  ReportCardJobStatus,
} from './report-card-repository.js';

/**
 * In-memory implementation of ReportCardTemplateRepository.
 */
export class InMemoryReportCardTemplateRepository implements ReportCardTemplateRepository {
  private templates: ReportCardTemplateEntity[] = [];

  async create(
    data: Omit<ReportCardTemplateEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<ReportCardTemplateEntity> {
    const entity: ReportCardTemplateEntity = {
      ...data,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.templates.push(entity);
    return entity;
  }

  async findById(id: string, tenantId: string): Promise<ReportCardTemplateEntity | null> {
    return this.templates.find((t) => t.id === id && t.tenantId === tenantId) ?? null;
  }

  async findDefault(tenantId: string): Promise<ReportCardTemplateEntity | null> {
    return this.templates.find((t) => t.tenantId === tenantId && t.isDefault) ?? null;
  }

  async list(tenantId: string): Promise<ReportCardTemplateEntity[]> {
    return this.templates.filter((t) => t.tenantId === tenantId);
  }

  async update(
    id: string,
    tenantId: string,
    data: Partial<ReportCardTemplateEntity>,
  ): Promise<ReportCardTemplateEntity | null> {
    const index = this.templates.findIndex((t) => t.id === id && t.tenantId === tenantId);
    if (index === -1) return null;

    const existing = this.templates[index]!;
    const updated: ReportCardTemplateEntity = {
      ...existing,
      ...data,
      id: existing.id,
      tenantId: existing.tenantId,
      createdAt: existing.createdAt,
      updatedAt: new Date(),
    };
    this.templates[index] = updated;
    return updated;
  }

  async delete(id: string, tenantId: string): Promise<boolean> {
    const index = this.templates.findIndex((t) => t.id === id && t.tenantId === tenantId);
    if (index === -1) return false;
    this.templates.splice(index, 1);
    return true;
  }

  /** Reset for testing */
  clear(): void {
    this.templates = [];
  }
}

/**
 * In-memory implementation of TeacherCommentRepository.
 */
export class InMemoryTeacherCommentRepository implements TeacherCommentRepository {
  private comments: TeacherCommentEntity[] = [];

  async upsert(
    data: Omit<TeacherCommentEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<TeacherCommentEntity> {
    // Check if a comment already exists for this student+subject+period
    const existingIndex = this.comments.findIndex(
      (c) =>
        c.tenantId === data.tenantId &&
        c.studentId === data.studentId &&
        c.subjectId === data.subjectId &&
        c.academicPeriodId === data.academicPeriodId,
    );

    const entity: TeacherCommentEntity = {
      ...data,
      createdAt: existingIndex >= 0 ? this.comments[existingIndex]!.createdAt : new Date(),
      updatedAt: new Date(),
    };

    if (existingIndex >= 0) {
      // Update existing - keep the original ID
      entity.id = this.comments[existingIndex]!.id;
      this.comments[existingIndex] = entity;
    } else {
      this.comments.push(entity);
    }

    return entity;
  }

  async findByStudentAndPeriod(
    tenantId: string,
    studentId: string,
    academicPeriodId: string,
  ): Promise<TeacherCommentEntity[]> {
    return this.comments.filter(
      (c) =>
        c.tenantId === tenantId &&
        c.studentId === studentId &&
        c.academicPeriodId === academicPeriodId,
    );
  }

  async findByStudentSubjectPeriod(
    tenantId: string,
    studentId: string,
    subjectId: string,
    academicPeriodId: string,
  ): Promise<TeacherCommentEntity | null> {
    return (
      this.comments.find(
        (c) =>
          c.tenantId === tenantId &&
          c.studentId === studentId &&
          c.subjectId === subjectId &&
          c.academicPeriodId === academicPeriodId,
      ) ?? null
    );
  }

  async delete(id: string, tenantId: string): Promise<boolean> {
    const index = this.comments.findIndex((c) => c.id === id && c.tenantId === tenantId);
    if (index === -1) return false;
    this.comments.splice(index, 1);
    return true;
  }

  /** Reset for testing */
  clear(): void {
    this.comments = [];
  }
}

/**
 * In-memory implementation of InstitutionBrandingRepository.
 */
export class InMemoryInstitutionBrandingRepository implements InstitutionBrandingRepository {
  private brandings: InstitutionBrandingEntity[] = [];

  async findByInstitutionId(
    institutionId: string,
    tenantId: string,
  ): Promise<InstitutionBrandingEntity | null> {
    return (
      this.brandings.find((b) => b.institutionId === institutionId && b.tenantId === tenantId) ??
      null
    );
  }

  /** Add branding data for testing */
  addBranding(branding: InstitutionBrandingEntity): void {
    this.brandings.push(branding);
  }

  /** Reset for testing */
  clear(): void {
    this.brandings = [];
  }
}

/**
 * In-memory implementation of ReportCardJobRepository.
 */
export class InMemoryReportCardJobRepository implements ReportCardJobRepository {
  private jobs: ReportCardJobEntity[] = [];
  /** FKB-082: `${tenantId}:${studentId}`; when empty every student id is accepted. */
  private students = new Set<string>();

  /** Register a student for {@link findExistingStudentIds}; unknown ids are then rejected. */
  seedStudent(tenantId: string, studentId: string): void {
    this.students.add(`${tenantId}:${studentId}`);
  }

  async findExistingStudentIds(
    tenantId: string,
    studentIds: readonly string[],
  ): Promise<Set<string>> {
    if (this.students.size === 0) return new Set(studentIds);
    return new Set(studentIds.filter((id) => this.students.has(`${tenantId}:${id}`)));
  }

  async create(
    data: Omit<ReportCardJobEntity, 'createdAt' | 'updatedAt' | 'completedAt'>,
  ): Promise<ReportCardJobEntity> {
    const entity: ReportCardJobEntity = {
      ...data,
      createdAt: new Date(),
      updatedAt: new Date(),
      completedAt: null,
    };
    this.jobs.push(entity);
    return entity;
  }

  /** PRT-T01-4: mirrors the db/sql/268 one-`queued`-job-per-card rule. */
  async createMany(
    rows: ReadonlyArray<Omit<ReportCardJobEntity, 'createdAt' | 'updatedAt' | 'completedAt'>>,
  ): Promise<ReportCardJobEntity[]> {
    const created: ReportCardJobEntity[] = [];
    for (const data of rows) {
      const duplicate = this.jobs.some(
        (j) =>
          j.status === 'queued' &&
          j.tenantId === data.tenantId &&
          j.studentId === data.studentId &&
          j.academicPeriodId === data.academicPeriodId &&
          j.templateId === data.templateId &&
          j.institutionId === data.institutionId,
      );
      if (duplicate) continue;
      const entity: ReportCardJobEntity = {
        ...data,
        createdAt: new Date(),
        updatedAt: new Date(),
        completedAt: null,
      };
      this.jobs.push(entity);
      created.push(entity);
    }
    return created;
  }

  async findById(id: string, tenantId: string): Promise<ReportCardJobEntity | null> {
    return this.jobs.find((j) => j.id === id && j.tenantId === tenantId) ?? null;
  }

  async updateStatus(
    id: string,
    tenantId: string,
    status: ReportCardJobStatus,
    details?: { errorMessage?: string; outputUrl?: string; completedAt?: Date },
  ): Promise<ReportCardJobEntity | null> {
    const index = this.jobs.findIndex((j) => j.id === id && j.tenantId === tenantId);
    if (index === -1) return null;

    const existing = this.jobs[index]!;
    const updated: ReportCardJobEntity = {
      ...existing,
      status,
      errorMessage: details?.errorMessage ?? existing.errorMessage,
      outputUrl: details?.outputUrl ?? existing.outputUrl,
      completedAt: details?.completedAt ?? existing.completedAt,
      updatedAt: new Date(),
    };
    this.jobs[index] = updated;
    return updated;
  }

  async claimForProcessing(
    id: string,
    tenantId: string,
    staleBefore: Date,
  ): Promise<ReportCardJobEntity | null> {
    // Synchronous check-and-set: atomic within the single JS thread (PRC-M165).
    const index = this.jobs.findIndex((j) => j.id === id && j.tenantId === tenantId);
    if (index === -1) return null;
    const existing = this.jobs[index]!;
    const claimable =
      existing.status === 'queued' ||
      existing.status === 'failed' ||
      (existing.status === 'processing' && existing.updatedAt < staleBefore);
    if (!claimable) return null;
    const updated: ReportCardJobEntity = {
      ...existing,
      status: 'processing',
      updatedAt: new Date(),
    };
    this.jobs[index] = updated;
    return updated;
  }

  async failStaleProcessing(
    tenantId: string,
    staleBefore: Date,
    errorMessage: string,
  ): Promise<ReportCardJobEntity[]> {
    const out: ReportCardJobEntity[] = [];
    this.jobs = this.jobs.map((j) => {
      if (j.tenantId !== tenantId || j.status !== 'processing' || j.updatedAt >= staleBefore) {
        return j;
      }
      const updated: ReportCardJobEntity = {
        ...j,
        status: 'failed',
        errorMessage,
        updatedAt: new Date(),
      };
      out.push(updated);
      return updated;
    });
    return out;
  }

  async findByStudentAndPeriod(
    tenantId: string,
    studentId: string,
    academicPeriodId: string,
  ): Promise<ReportCardJobEntity[]> {
    return this.jobs.filter(
      (j) =>
        j.tenantId === tenantId &&
        j.studentId === studentId &&
        j.academicPeriodId === academicPeriodId,
    );
  }

  async listByStatus(
    tenantId: string,
    status: ReportCardJobStatus,
  ): Promise<ReportCardJobEntity[]> {
    return this.jobs.filter((j) => j.tenantId === tenantId && j.status === status);
  }

  async listTenantIdsWithStatus(status: ReportCardJobStatus): Promise<string[]> {
    return [...new Set(this.jobs.filter((j) => j.status === status).map((j) => j.tenantId))];
  }

  /** Reset for testing */
  clear(): void {
    this.jobs = [];
    this.students.clear();
  }
}
