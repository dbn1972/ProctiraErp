/**
 * Postgres report-card repositories (G-717).
 *
 * Persist templates, teacher comments, institution branding and generation
 * jobs to the `report_card_*` tables from
 * db/sql/024_wave7_domain_persistence_schema.sql. Every statement runs under
 * `withPgTenant` so the FORCEd RLS policies apply to the app role.
 */
import { ConflictError, NotFoundError } from '@proctira/common';
import {
  createDatabaseSchemaReadinessCheck,
  withPgTenant,
  withPlatformScope,
  type PgQueryable,
  type PgPool,
} from '@proctira/database';

import type {
  InstitutionBrandingEntity,
  InstitutionBrandingRepository,
  ReportCardJobEntity,
  ReportCardJobRepository,
  ReportCardJobStatus,
  ReportCardTemplateEntity,
  ReportCardTemplateRepository,
  TeacherCommentEntity,
  TeacherCommentRepository,
} from './report-card-repository.js';

export type ReportCardPgPool = Pick<PgPool, 'query'> & Partial<Pick<PgPool, 'connect' | 'end'>>;

const ensureReportCardSchemaReady = createDatabaseSchemaReadinessCheck(
  'report cards',
  'reportCards',
);

export async function ensureReportCardSchema(pool: ReportCardPgPool): Promise<void> {
  await ensureReportCardSchemaReady(pool);
}

type Row = Record<string, unknown>;

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value));
}

function nullableDate(value: unknown): Date | null {
  return value == null ? null : toDate(value);
}

function nullableString(value: unknown): string | null {
  return value == null ? null : String(value);
}

function mapTemplate(row: Row): ReportCardTemplateEntity {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    name: String(row.name),
    templateContent: String(row.template_content),
    isDefault: Boolean(row.is_default),
    includeLogo: Boolean(row.include_logo),
    includeGradeSummary: Boolean(row.include_grade_summary),
    includeComments: Boolean(row.include_comments),
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

function mapComment(row: Row): TeacherCommentEntity {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    studentId: String(row.student_id),
    subjectId: String(row.subject_id),
    academicPeriodId: String(row.academic_period_id),
    teacherId: String(row.teacher_id),
    comment: String(row.comment),
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

function mapBranding(row: Row): InstitutionBrandingEntity {
  return {
    institutionId: String(row.institution_id),
    tenantId: String(row.tenant_id),
    name: String(row.name),
    logoUrl: nullableString(row.logo_url),
    address: nullableString(row.address),
    contactPhone: nullableString(row.contact_phone),
    contactEmail: nullableString(row.contact_email),
  };
}

function mapJob(row: Row): ReportCardJobEntity {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    studentId: String(row.student_id),
    academicPeriodId: String(row.academic_period_id),
    templateId: String(row.template_id),
    institutionId: String(row.institution_id),
    status: String(row.status) as ReportCardJobStatus,
    errorMessage: nullableString(row.error_message),
    outputUrl: nullableString(row.output_url),
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
    completedAt: nullableDate(row.completed_at),
  };
}

abstract class PgReportCardBase {
  constructor(protected readonly pool: ReportCardPgPool) {}

  protected async run<T>(tenantId: string, fn: (client: PgQueryable) => Promise<T>): Promise<T> {
    await ensureReportCardSchema(this.pool);
    return withPgTenant(this.pool, tenantId, fn);
  }
}

export class PgReportCardTemplateRepository
  extends PgReportCardBase
  implements ReportCardTemplateRepository
{
  async create(
    data: Omit<ReportCardTemplateEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<ReportCardTemplateEntity> {
    return this.run(data.tenantId, async (c) => {
      if (data.isDefault) {
        await c.query(
          `UPDATE report_card_templates SET is_default = FALSE WHERE tenant_id = $1 AND is_default`,
          [data.tenantId],
        );
      }
      const res = await c.query(
        `INSERT INTO report_card_templates
           (id, tenant_id, name, template_content, is_default,
            include_logo, include_grade_summary, include_comments)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         RETURNING *`,
        [
          data.id,
          data.tenantId,
          data.name,
          data.templateContent,
          data.isDefault,
          data.includeLogo,
          data.includeGradeSummary,
          data.includeComments,
        ],
      );
      return mapTemplate(res.rows[0] as Row);
    });
  }

  async findById(id: string, tenantId: string): Promise<ReportCardTemplateEntity | null> {
    return this.run(tenantId, async (c) => {
      const res = await c.query(
        `SELECT * FROM report_card_templates WHERE id = $1 AND tenant_id = $2`,
        [id, tenantId],
      );
      const row = res.rows[0] as Row | undefined;
      return row ? mapTemplate(row) : null;
    });
  }

  async findDefault(tenantId: string): Promise<ReportCardTemplateEntity | null> {
    return this.run(tenantId, async (c) => {
      const res = await c.query(
        `SELECT * FROM report_card_templates WHERE tenant_id = $1 AND is_default LIMIT 1`,
        [tenantId],
      );
      const row = res.rows[0] as Row | undefined;
      return row ? mapTemplate(row) : null;
    });
  }

  async list(tenantId: string): Promise<ReportCardTemplateEntity[]> {
    return this.run(tenantId, async (c) => {
      const res = await c.query(
        `SELECT * FROM report_card_templates WHERE tenant_id = $1 ORDER BY created_at ASC, id`,
        [tenantId],
      );
      return (res.rows as Row[]).map(mapTemplate);
    });
  }

  async update(
    id: string,
    tenantId: string,
    data: Partial<ReportCardTemplateEntity>,
  ): Promise<ReportCardTemplateEntity | null> {
    return this.run(tenantId, async (c) => {
      if (data.isDefault === true) {
        await c.query(
          `UPDATE report_card_templates SET is_default = FALSE
            WHERE tenant_id = $1 AND is_default AND id <> $2`,
          [tenantId, id],
        );
      }
      const res = await c.query(
        `UPDATE report_card_templates
            SET name = COALESCE($3, name),
                template_content = COALESCE($4, template_content),
                is_default = COALESCE($5, is_default),
                include_logo = COALESCE($6, include_logo),
                include_grade_summary = COALESCE($7, include_grade_summary),
                include_comments = COALESCE($8, include_comments)
          WHERE id = $1 AND tenant_id = $2
          RETURNING *`,
        [
          id,
          tenantId,
          data.name ?? null,
          data.templateContent ?? null,
          data.isDefault ?? null,
          data.includeLogo ?? null,
          data.includeGradeSummary ?? null,
          data.includeComments ?? null,
        ],
      );
      const row = res.rows[0] as Row | undefined;
      return row ? mapTemplate(row) : null;
    });
  }

  async delete(id: string, tenantId: string): Promise<boolean> {
    try {
      return await this.run(tenantId, async (c) => {
        const res = await c.query(
          `DELETE FROM report_card_templates WHERE id = $1 AND tenant_id = $2`,
          [id, tenantId],
        );
        return Number(res.rowCount ?? 0) > 0;
      });
    } catch (error) {
      // PRC-L081: report_card_jobs.template_id is ON DELETE RESTRICT (db/sql/024).
      if ((error as { code?: unknown } | null)?.code === '23503') {
        throw new ConflictError(
          'Report card template is in use by generated report cards and cannot be deleted',
        );
      }
      throw error;
    }
  }
}

export class PgTeacherCommentRepository
  extends PgReportCardBase
  implements TeacherCommentRepository
{
  async upsert(
    data: Omit<TeacherCommentEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<TeacherCommentEntity> {
    return this.run(data.tenantId, async (c) => {
      const res = await c.query(
        `INSERT INTO report_card_teacher_comments
           (id, tenant_id, student_id, subject_id, academic_period_id, teacher_id, comment)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (tenant_id, student_id, subject_id, academic_period_id)
         DO UPDATE SET teacher_id = EXCLUDED.teacher_id, comment = EXCLUDED.comment
         RETURNING *`,
        [
          data.id,
          data.tenantId,
          data.studentId,
          data.subjectId,
          data.academicPeriodId,
          data.teacherId,
          data.comment,
        ],
      );
      return mapComment(res.rows[0] as Row);
    });
  }

  async findByStudentAndPeriod(
    tenantId: string,
    studentId: string,
    academicPeriodId: string,
  ): Promise<TeacherCommentEntity[]> {
    return this.run(tenantId, async (c) => {
      const res = await c.query(
        `SELECT * FROM report_card_teacher_comments
          WHERE tenant_id = $1 AND student_id = $2 AND academic_period_id = $3
          ORDER BY created_at ASC, id`,
        [tenantId, studentId, academicPeriodId],
      );
      return (res.rows as Row[]).map(mapComment);
    });
  }

  async findByStudentSubjectPeriod(
    tenantId: string,
    studentId: string,
    subjectId: string,
    academicPeriodId: string,
  ): Promise<TeacherCommentEntity | null> {
    return this.run(tenantId, async (c) => {
      const res = await c.query(
        `SELECT * FROM report_card_teacher_comments
          WHERE tenant_id = $1 AND student_id = $2 AND subject_id = $3 AND academic_period_id = $4`,
        [tenantId, studentId, subjectId, academicPeriodId],
      );
      const row = res.rows[0] as Row | undefined;
      return row ? mapComment(row) : null;
    });
  }

  async delete(id: string, tenantId: string): Promise<boolean> {
    return this.run(tenantId, async (c) => {
      const res = await c.query(
        `DELETE FROM report_card_teacher_comments WHERE id = $1 AND tenant_id = $2`,
        [id, tenantId],
      );
      return Number(res.rowCount ?? 0) > 0;
    });
  }
}

export class PgInstitutionBrandingRepository
  extends PgReportCardBase
  implements InstitutionBrandingRepository
{
  async findByInstitutionId(
    institutionId: string,
    tenantId: string,
  ): Promise<InstitutionBrandingEntity | null> {
    return this.run(tenantId, async (c) => {
      const res = await c.query(
        `SELECT * FROM report_card_institution_branding
          WHERE institution_id = $1 AND tenant_id = $2`,
        [institutionId, tenantId],
      );
      const row = res.rows[0] as Row | undefined;
      return row ? mapBranding(row) : null;
    });
  }

  /** Create or replace branding for an institution. */
  async upsert(branding: InstitutionBrandingEntity): Promise<InstitutionBrandingEntity> {
    return this.run(branding.tenantId, async (c) => {
      const res = await c.query(
        `INSERT INTO report_card_institution_branding
           (institution_id, tenant_id, name, logo_url, address, contact_phone, contact_email)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (tenant_id, institution_id)
         DO UPDATE SET name = EXCLUDED.name, logo_url = EXCLUDED.logo_url,
                       address = EXCLUDED.address, contact_phone = EXCLUDED.contact_phone,
                       contact_email = EXCLUDED.contact_email
         RETURNING *`,
        [
          branding.institutionId,
          branding.tenantId,
          branding.name,
          branding.logoUrl,
          branding.address,
          branding.contactPhone,
          branding.contactEmail,
        ],
      );
      return mapBranding(res.rows[0] as Row);
    });
  }
}

export class PgReportCardJobRepository extends PgReportCardBase implements ReportCardJobRepository {
  async create(
    data: Omit<ReportCardJobEntity, 'createdAt' | 'updatedAt' | 'completedAt'>,
  ): Promise<ReportCardJobEntity> {
    return this.run(data.tenantId, async (c) => {
      const res = await c
        .query(
          `INSERT INTO report_card_jobs
           (id, tenant_id, student_id, academic_period_id, template_id, institution_id,
            status, error_message, output_url)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         RETURNING *`,
          [
            data.id,
            data.tenantId,
            data.studentId,
            data.academicPeriodId,
            data.templateId,
            data.institutionId,
            data.status,
            data.errorMessage,
            data.outputUrl,
          ],
        )
        .catch((error: unknown) => {
          // PRC-M166: db/sql/268 allows one `queued` job per card; the caller reuses it.
          const pgError = error as { code?: unknown; constraint?: unknown } | null;
          // FKB-082: a student FK violation (id-only `_fkey` or tenant-composite `_tenant_fk`,
          // e.g. a student deleted after the service check) is the same 404 the check gives.
          if (
            pgError?.code === '23503' &&
            /^report_card_jobs_student_id_(fkey|tenant_fk)$/.test(String(pgError.constraint ?? ''))
          ) {
            throw new NotFoundError(`Student with id '${data.studentId}' not found`);
          }
          if (
            pgError?.code === '23505' &&
            pgError.constraint === 'report_card_jobs_queued_card_uidx'
          ) {
            throw new ConflictError('A queued report-card job already exists for this card');
          }
          throw error;
        });
      return mapJob(res.rows[0] as Row);
    });
  }

  /**
   * PRT-T01-4: one INSERT for the whole batch (all rows share `tenantId`).
   * `ON CONFLICT ... DO NOTHING` targets the db/sql/268 partial unique index, so
   * a card that already has a `queued` job is skipped and the caller reuses it.
   */
  async createMany(
    rows: ReadonlyArray<Omit<ReportCardJobEntity, 'createdAt' | 'updatedAt' | 'completedAt'>>,
  ): Promise<ReportCardJobEntity[]> {
    if (rows.length === 0) return [];
    const tenantId = rows[0]!.tenantId;
    if (rows.some((r) => r.tenantId !== tenantId || r.status !== 'queued')) {
      throw new Error('createMany: every row must be a queued job of one tenant');
    }
    return this.run(tenantId, async (c) => {
      const res = await c
        .query(
          `INSERT INTO report_card_jobs
             (id, tenant_id, student_id, academic_period_id, template_id, institution_id,
              status, error_message, output_url)
           SELECT r.id, $1::uuid, r.student_id, r.academic_period_id, r.template_id,
                  r.institution_id, 'queued', NULL, NULL
             FROM unnest($2::uuid[], $3::uuid[], $4::uuid[], $5::uuid[], $6::uuid[])
                  AS r(id, student_id, academic_period_id, template_id, institution_id)
           ON CONFLICT (tenant_id, student_id, academic_period_id, template_id, institution_id)
             WHERE status = 'queued'
             DO NOTHING
           RETURNING *`,
          [
            tenantId,
            rows.map((r) => r.id),
            rows.map((r) => r.studentId),
            rows.map((r) => r.academicPeriodId),
            rows.map((r) => r.templateId),
            rows.map((r) => r.institutionId),
          ],
        )
        .catch((error: unknown) => {
          const pgError = error as { code?: unknown; constraint?: unknown } | null;
          // FKB-082: a student deleted after the service check is the same 404.
          if (
            pgError?.code === '23503' &&
            /^report_card_jobs_student_id_(fkey|tenant_fk)$/.test(String(pgError.constraint ?? ''))
          ) {
            throw new NotFoundError('One or more students in the batch were not found');
          }
          throw error;
        });
      const byId = new Map((res.rows as Row[]).map((row) => [String(row.id), mapJob(row)]));
      // Keep the caller's order.
      return rows.flatMap((r) => {
        const job = byId.get(r.id);
        return job ? [job] : [];
      });
    });
  }

  async findExistingStudentIds(
    tenantId: string,
    studentIds: readonly string[],
  ): Promise<Set<string>> {
    if (studentIds.length === 0) return new Set();
    return this.run(tenantId, async (c) => {
      const res = await c.query(
        `SELECT id::text AS id FROM students
          WHERE tenant_id = $1::uuid AND id = ANY($2::uuid[]) AND deleted_at IS NULL`,
        [tenantId, [...studentIds]],
      );
      return new Set((res.rows as Array<{ id: string }>).map((r) => r.id));
    });
  }

  async findById(id: string, tenantId: string): Promise<ReportCardJobEntity | null> {
    return this.run(tenantId, async (c) => {
      const res = await c.query(`SELECT * FROM report_card_jobs WHERE id = $1 AND tenant_id = $2`, [
        id,
        tenantId,
      ]);
      const row = res.rows[0] as Row | undefined;
      return row ? mapJob(row) : null;
    });
  }

  async updateStatus(
    id: string,
    tenantId: string,
    status: ReportCardJobStatus,
    details?: { errorMessage?: string; outputUrl?: string; completedAt?: Date },
  ): Promise<ReportCardJobEntity | null> {
    return this.run(tenantId, async (c) => {
      const res = await c.query(
        `UPDATE report_card_jobs
            SET status = $3,
                error_message = COALESCE($4, error_message),
                output_url = COALESCE($5, output_url),
                completed_at = COALESCE($6, completed_at),
                updated_at = NOW()
          WHERE id = $1 AND tenant_id = $2
          RETURNING *`,
        [
          id,
          tenantId,
          status,
          details?.errorMessage ?? null,
          details?.outputUrl ?? null,
          details?.completedAt ?? null,
        ],
      );
      const row = res.rows[0] as Row | undefined;
      return row ? mapJob(row) : null;
    });
  }

  async claimForProcessing(
    id: string,
    tenantId: string,
    staleBefore: Date,
  ): Promise<ReportCardJobEntity | null> {
    return this.run(tenantId, async (c) => {
      // PRC-M165: single-statement CAS — two workers can never both win.
      const res = await c.query(
        `UPDATE report_card_jobs
            SET status = 'processing', updated_at = NOW()
          WHERE id = $1 AND tenant_id = $2
            AND (status IN ('queued', 'failed')
                 OR (status = 'processing' AND updated_at < $3))
          RETURNING *`,
        [id, tenantId, staleBefore],
      );
      const row = res.rows[0] as Row | undefined;
      return row ? mapJob(row) : null;
    });
  }

  /** PRT-T01-6: single-statement CAS, so each stale job goes to one sweeper. */
  async failStaleProcessing(
    tenantId: string,
    staleBefore: Date,
    errorMessage: string,
  ): Promise<ReportCardJobEntity[]> {
    return this.run(tenantId, async (c) => {
      const res = await c.query(
        `UPDATE report_card_jobs
            SET status = 'failed', error_message = $3, updated_at = NOW()
          WHERE tenant_id = $1 AND status = 'processing' AND updated_at < $2
          RETURNING *`,
        [tenantId, staleBefore, errorMessage],
      );
      return (res.rows as Row[]).map(mapJob);
    });
  }

  async findByStudentAndPeriod(
    tenantId: string,
    studentId: string,
    academicPeriodId: string,
  ): Promise<ReportCardJobEntity[]> {
    return this.run(tenantId, async (c) => {
      const res = await c.query(
        `SELECT * FROM report_card_jobs
          WHERE tenant_id = $1 AND student_id = $2 AND academic_period_id = $3
          ORDER BY created_at DESC, id`,
        [tenantId, studentId, academicPeriodId],
      );
      return (res.rows as Row[]).map(mapJob);
    });
  }

  async listByStatus(
    tenantId: string,
    status: ReportCardJobStatus,
  ): Promise<ReportCardJobEntity[]> {
    return this.run(tenantId, async (c) => {
      const res = await c.query(
        `SELECT * FROM report_card_jobs
          WHERE tenant_id = $1 AND status = $2
          ORDER BY created_at ASC, id`,
        [tenantId, status],
      );
      return (res.rows as Row[]).map(mapJob);
    });
  }

  /** PRC-H039: cross-tenant enumeration under platform scope (ids only). */
  async listTenantIdsWithStatus(status: ReportCardJobStatus): Promise<string[]> {
    await ensureReportCardSchema(this.pool);
    return withPlatformScope(this.pool as PgQueryable, async (c) => {
      const res = await c.query(
        `SELECT DISTINCT tenant_id FROM report_card_jobs WHERE status = $1 ORDER BY tenant_id`,
        [status],
      );
      return (res.rows as Row[]).map((r) => String(r.tenant_id));
    });
  }
}
