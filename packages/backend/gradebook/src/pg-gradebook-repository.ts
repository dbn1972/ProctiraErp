/**
 * Postgres-backed gradebook store (raw `pg` — no Prisma).
 * Aligns with db/sql/003_sis_timetable_schedule_schema.sql (+ 004 indexes).
 */
import { ConflictError, NotFoundError, ValidationError } from '@proctira/common';
import { getSharedPgPool, withPgTenant } from '@proctira/database';
import type pg from 'pg';

import type { GradeBand } from './gpa-engine.js';
import { GradebookSchemaMissingError, ReferenceNotFoundError } from './gradebook-errors.js';
import type {
  BoardCodeEntity,
  BoardExportCandidate,
  BoardSummary,
  CreditRuleEntity,
  ExportJobEntity,
  GpaSnapshotEntity,
  GradeChangeAuditContext,
  GradeEntryEntity,
  GradeEntryWriteGuard,
  GradebookRepository,
  GradebookSectionMembership,
  GradingScaleEntity,
  InstitutionSummary,
  ListBoardExportCandidatesFilter,
  ListGradeEntriesFilter,
  ListSectionsFilter,
  ListTranscriptsFilter,
  SectionSummary,
  TranscriptIssuanceEntity,
} from './gradebook-repository.js';

export type PgPoolLike = Pick<pg.Pool, 'query' | 'end'> & Partial<Pick<pg.Pool, 'connect'>>;

export function isPgGradebookEnabled(): boolean {
  return Boolean(process.env.DATABASE_URL?.trim());
}

export function getSharedGradebookPool(): pg.Pool | null {
  return getSharedPgPool();
}

/** Schema is applied via psql (003/004). Do not re-run from node-pg. */
export async function ensureGradebookSchema(_pool?: PgPoolLike): Promise<void> {
  // no-op
}

function isUndefinedTable(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: string }).code === '42P01'
  );
}

/**
 * PRC-M264/M267: only these natural-key races are reported as a generic 409.
 * Any other unique violation (e.g. credit-rule `(tenant_id, code)`) keeps the
 * driver's own "duplicate key … unique constraint" error.
 *   - `grade_entries_upsert_uidx` (db/sql/004): grade-entry natural key
 *   - `transcript_issuances_tenant_id_student_id_version_key` (db/sql/003,
 *     implicit name of `UNIQUE (tenant_id, student_id, version)`)
 */
export const GRADEBOOK_CONCURRENT_KEY_CONSTRAINTS: ReadonlySet<string> = new Set([
  'grade_entries_upsert_uidx',
  'transcript_issuances_tenant_id_student_id_version_key',
]);
export function isConcurrentKeyViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, constraint } = error as { code?: string; constraint?: string };
  return (
    code === '23505' &&
    typeof constraint === 'string' &&
    GRADEBOOK_CONCURRENT_KEY_CONSTRAINTS.has(constraint)
  );
}

function isForeignKeyViolation(
  error: unknown,
): error is { code: '23503'; constraint?: string; detail?: string } {
  return (
    typeof error === 'object' && error !== null && (error as { code?: string }).code === '23503'
  );
}

/**
 * `grade_entries_student_id_fkey` → `student_id`. Any other constraint (for example a
 * composite `*_tenant_fk`) → null, so its name never reaches a response body (M4-P2).
 */
function fkColumn(constraint: string | undefined): string | null {
  const match = /^(?:grade_entries|gpa_snapshots|transcripts)_([a-z_]+)_fkey$/.exec(
    constraint ?? '',
  );
  return match ? match[1]! : null;
}

/**
 * FKB-015: a board FK violation on a credit rule (id-only `_fkey` or tenant-composite
 * `_tenant_fk`, e.g. a board deleted after the service lookup) becomes the same 404 the
 * tenant-scoped lookup gives. Anything else is rethrown unchanged.
 */
function rethrowCreditRuleBoardFk(error: unknown, boardId: string | null): never {
  const pgErr = error as { code?: string; constraint?: string } | null;
  if (
    boardId &&
    pgErr?.code === '23503' &&
    /^credit_rules_board_id_(fkey|tenant_fk)$/.test(String(pgErr.constraint ?? ''))
  ) {
    throw new NotFoundError(`Board with id '${boardId}' not found`);
  }
  throw error;
}

async function withSchemaCheck<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (isUndefinedTable(error)) {
      throw new GradebookSchemaMissingError();
    }
    if (isConcurrentKeyViolation(error)) {
      // PRC-M264/M267: concurrent create of the same natural key -> 409, not 500.
      throw new ConflictError('A record with the same key was created concurrently');
    }
    if (isForeignKeyViolation(error)) {
      // A caller-supplied id (student, section, subject…) does not exist in
      // this tenant: a 400 with the offending column, not an opaque 500.
      const column = fkColumn(error.constraint);
      if (!column) throw new ReferenceNotFoundError();
      throw new ValidationError(`Referenced ${column.replace(/_id$/, '')} does not exist`, [
        { field: column, message: 'Unknown reference', rule: 'exists' },
      ]);
    }
    throw error;
  }
}

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function num(value: unknown): number | null {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function jsonObj(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      /* ignore */
    }
  }
  return {};
}

function mapEntry(row: Record<string, unknown>): GradeEntryEntity {
  const metadata = jsonObj(row.metadata);
  const enteredByRef = typeof metadata.enteredByRef === 'string' ? metadata.enteredByRef : null;
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    sectionId: row.section_id == null ? null : String(row.section_id),
    studentId: String(row.student_id),
    assessmentCode: row.assessment_code == null ? null : String(row.assessment_code),
    numericScore: num(row.numeric_score),
    letterGrade: row.letter_grade == null ? null : String(row.letter_grade),
    enteredBy: row.entered_by == null ? enteredByRef : String(row.entered_by),
    enteredAt: iso(row.entered_at),
    lockedAt: row.locked_at == null ? null : iso(row.locked_at),
    publishedAt: row.published_at == null ? null : iso(row.published_at),
    metadata,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function mapCredit(row: Record<string, unknown>): CreditRuleEntity {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    boardId: row.board_id == null ? null : String(row.board_id),
    code: String(row.code),
    name: String(row.name),
    credits: Number(row.credits),
    metadata: jsonObj(row.metadata),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function mapSnapshot(row: Record<string, unknown>): GpaSnapshotEntity {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    studentId: String(row.student_id),
    academicPeriodId: row.academic_period_id == null ? null : String(row.academic_period_id),
    weightedGpa: num(row.weighted_gpa),
    unweightedGpa: num(row.unweighted_gpa),
    creditsEarned: num(row.credits_earned),
    computedAt: iso(row.computed_at),
    metadata: jsonObj(row.metadata),
    createdAt: iso(row.created_at),
  };
}

function mapTranscript(row: Record<string, unknown>): TranscriptIssuanceEntity {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    studentId: String(row.student_id),
    version: Number(row.version),
    status: String(row.status) as TranscriptIssuanceEntity['status'],
    issuedAt: row.issued_at == null ? null : iso(row.issued_at),
    issuedBy: row.issued_by == null ? null : String(row.issued_by),
    artifactUri: row.artifact_uri == null ? null : String(row.artifact_uri),
    checksumSha256: row.checksum_sha256 == null ? null : String(row.checksum_sha256),
    signatureHmac: row.signature_hmac == null ? null : String(row.signature_hmac),
    sealStatus:
      row.seal_status == null
        ? null
        : (String(row.seal_status) as TranscriptIssuanceEntity['sealStatus']),
    metadata: jsonObj(row.metadata),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function mapJob(row: Record<string, unknown>): ExportJobEntity {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    boardId: String(row.board_id),
    institutionId: row.institution_id == null ? null : String(row.institution_id),
    jobType: String(row.job_type),
    status: String(row.status) as ExportJobEntity['status'],
    requestedBy: row.requested_by == null ? null : String(row.requested_by),
    startedAt: row.started_at == null ? null : iso(row.started_at),
    finishedAt: row.finished_at == null ? null : iso(row.finished_at),
    artifactUri: row.artifact_uri == null ? null : String(row.artifact_uri),
    errorMessage: row.error_message == null ? null : String(row.error_message),
    metadata: jsonObj(row.metadata),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function mapSection(row: Record<string, unknown>): SectionSummary {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    institutionId: String(row.institution_id),
    academicPeriodId: String(row.academic_period_id),
    code: String(row.code),
    name: String(row.name),
    status: String(row.status),
  };
}

function mapBoard(row: Record<string, unknown>): BoardSummary {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    code: String(row.code),
    name: String(row.name),
  };
}

function mapInstitution(row: Record<string, unknown>): InstitutionSummary {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    boardId: String(row.board_id),
    code: String(row.code),
    name: String(row.name),
  };
}

function mapBoardCode(row: Record<string, unknown>): BoardCodeEntity {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    boardId: String(row.board_id),
    institutionId: String(row.institution_id),
    codeType: String(row.code_type),
    codeValue: String(row.code_value),
    label: row.label == null ? null : String(row.label),
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `grade_entries.entered_by` is a UUID column (db/sql/003) but the actor comes
 * from the JWT subject, which is an opaque string for many IdPs (and the e2e
 * harness). Keep the UUID column NULL for non-UUID subjects and preserve the
 * raw subject in `metadata.enteredByRef` so the audit trail is not lost.
 */
function splitActor(
  enteredBy: string | null | undefined,
  metadata: Record<string, unknown> | null | undefined,
): { enteredBy: string | null; metadata: Record<string, unknown> } {
  const meta = { ...(metadata ?? {}) };
  if (enteredBy && !UUID_RE.test(enteredBy)) {
    meta.enteredByRef = enteredBy;
    return { enteredBy: null, metadata: meta };
  }
  return { enteredBy: enteredBy ?? null, metadata: meta };
}

export class PgGradebookRepository implements GradebookRepository, GradebookSectionMembership {
  /**
   * W1-DATA-14 — `trg_grade_entries_write_change_audit` is the sole writer of
   * `grade_change_audit` on Postgres.
   */
  readonly writesAuditViaDatabase = true as const;

  constructor(private readonly pool: PgPoolLike) {}

  /** G-710: every query runs with the tenant GUC bound so RLS applies. */
  private query(tenantId: string, text: string, values?: unknown[]): Promise<pg.QueryResult> {
    return withPgTenant(
      this.pool,
      tenantId,
      (client) => client.query(text, values) as unknown as Promise<pg.QueryResult>,
    );
  }

  private async bindGradeChangeGucs(
    client: { query: (text: string, values?: unknown[]) => Promise<unknown> },
    audit?: GradeChangeAuditContext,
  ): Promise<void> {
    if (!audit) return;
    if (audit.action != null && audit.action !== '') {
      await client.query(`SELECT set_config('app.grade_change_action', $1, true)`, [audit.action]);
    }
    if (audit.actorId != null && audit.actorId !== '') {
      await client.query(`SELECT set_config('app.grade_change_actor_id', $1, true)`, [
        audit.actorId,
      ]);
    }
  }

  listGradeEntries(tenantId: string, filter?: ListGradeEntriesFilter) {
    return withSchemaCheck(async () => {
      const clauses = ['tenant_id = $1'];
      const params: unknown[] = [tenantId];
      if (filter?.sectionId) {
        params.push(filter.sectionId);
        clauses.push(`section_id = $${params.length}`);
      }
      if (filter?.studentId) {
        params.push(filter.studentId);
        clauses.push(`student_id = $${params.length}`);
      }
      if (filter?.studentIds) {
        params.push(filter.studentIds);
        clauses.push(`student_id = ANY($${params.length}::uuid[])`);
      }
      const res = await this.query(
        tenantId,
        `SELECT * FROM grade_entries WHERE ${clauses.join(' AND ')} ORDER BY entered_at DESC`,
        params,
      );
      return (res.rows as Record<string, unknown>[]).map(mapEntry);
    });
  }

  findGradeEntry(
    tenantId: string,
    keys: { studentId: string; sectionId?: string | null; assessmentCode?: string | null },
  ) {
    return withSchemaCheck(async () => {
      const res = await this.query(
        tenantId,
        `SELECT * FROM grade_entries
         WHERE tenant_id = $1
           AND student_id = $2
           AND section_id IS NOT DISTINCT FROM $3
           AND assessment_code IS NOT DISTINCT FROM $4
         LIMIT 1`,
        [tenantId, keys.studentId, keys.sectionId ?? null, keys.assessmentCode ?? null],
      );
      const row = res.rows[0] as Record<string, unknown> | undefined;
      return row ? mapEntry(row) : null;
    });
  }

  getGradeEntry(tenantId: string, id: string) {
    return withSchemaCheck(async () => {
      const res = await this.query(
        tenantId,
        `SELECT * FROM grade_entries WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id],
      );
      const row = res.rows[0] as Record<string, unknown> | undefined;
      return row ? mapEntry(row) : null;
    });
  }

  createGradeEntry(row: GradeEntryEntity, audit?: GradeChangeAuditContext) {
    return withSchemaCheck(async () => {
      const actor = splitActor(row.enteredBy, row.metadata);
      return withPgTenant(this.pool, row.tenantId, async (client) => {
        await this.bindGradeChangeGucs(client, {
          action: audit?.action ?? 'grade.upsert',
          actorId: audit?.actorId ?? actor.enteredBy,
        });
        const res = await client.query(
          `INSERT INTO grade_entries (
             id, tenant_id, section_id, student_id, assessment_code,
             numeric_score, letter_grade, entered_by, entered_at, locked_at, published_at,
             metadata, created_at, updated_at
           ) VALUES (
             $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14
           ) RETURNING *`,
          [
            row.id,
            row.tenantId,
            row.sectionId,
            row.studentId,
            row.assessmentCode,
            row.numericScore,
            row.letterGrade,
            actor.enteredBy,
            row.enteredAt,
            row.lockedAt,
            row.publishedAt,
            JSON.stringify(actor.metadata),
            row.createdAt,
            row.updatedAt,
          ],
        );
        return mapEntry((res as { rows: Record<string, unknown>[] }).rows[0]!);
      });
    });
  }

  updateGradeEntry(
    tenantId: string,
    id: string,
    patch: Partial<GradeEntryEntity>,
    audit?: GradeChangeAuditContext,
    guard?: GradeEntryWriteGuard,
  ) {
    return withSchemaCheck(async () => {
      // PRC-M264: read + guard + write in ONE transaction under a row lock.
      return withPgTenant(this.pool, tenantId, async (client) => {
        const locked = await client.query(
          `SELECT * FROM grade_entries WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
          [tenantId, id],
        );
        const curRow = (locked as { rows: Record<string, unknown>[] }).rows[0];
        if (!curRow) return null;
        const cur = mapEntry(curRow);
        if (guard) {
          if (cur.updatedAt !== guard.expectedUpdatedAt) {
            throw new ConflictError(`Grade entry ${id} changed concurrently; reload and retry`);
          }
          if (guard.requireUnlocked && (cur.lockedAt || cur.publishedAt)) {
            throw new ConflictError(`Grade entry ${id} was locked concurrently`);
          }
        }
        const next = { ...cur, ...patch, id: cur.id, tenantId: cur.tenantId };
        const actor = splitActor(next.enteredBy, next.metadata);
        await this.bindGradeChangeGucs(client, {
          action: audit?.action,
          actorId: audit?.actorId ?? actor.enteredBy,
        });
        const res = await client.query(
          `UPDATE grade_entries SET
             section_id = $3,
             assessment_code = $4,
             numeric_score = $5,
             letter_grade = $6,
             entered_by = $7,
             entered_at = $8,
             locked_at = $9,
             published_at = $10,
             metadata = $11::jsonb,
             updated_at = $12
           WHERE tenant_id = $1 AND id = $2
           RETURNING *`,
          [
            tenantId,
            id,
            next.sectionId,
            next.assessmentCode,
            next.numericScore,
            next.letterGrade,
            actor.enteredBy,
            next.enteredAt,
            next.lockedAt,
            next.publishedAt,
            JSON.stringify(actor.metadata),
            next.updatedAt ?? new Date().toISOString(),
          ],
        );
        const row = (res as { rows: Record<string, unknown>[] }).rows[0];
        return row ? mapEntry(row) : null;
      });
    });
  }

  listCreditRules(tenantId: string, boardId?: string) {
    return withSchemaCheck(async () => {
      const params: unknown[] = [tenantId];
      let sql = `SELECT * FROM credit_rules WHERE tenant_id = $1 AND deleted_at IS NULL`;
      if (boardId) {
        params.push(boardId);
        sql += ` AND (board_id = $2 OR board_id IS NULL)`;
      }
      sql += ` ORDER BY code`;
      const res = await this.query(tenantId, sql, params);
      return (res.rows as Record<string, unknown>[]).map(mapCredit);
    });
  }

  getCreditRuleByCode(tenantId: string, code: string) {
    return withSchemaCheck(async () => {
      const res = await this.query(
        tenantId,
        `SELECT * FROM credit_rules WHERE tenant_id = $1 AND code = $2 AND deleted_at IS NULL`,
        [tenantId, code],
      );
      const row = res.rows[0] as Record<string, unknown> | undefined;
      return row ? mapCredit(row) : null;
    });
  }

  createCreditRule(row: CreditRuleEntity) {
    return withSchemaCheck(async () => {
      const res = await this.query(
        row.tenantId,
        `INSERT INTO credit_rules (
           id, tenant_id, board_id, code, name, credits, metadata, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9)
         RETURNING *`,
        [
          row.id,
          row.tenantId,
          row.boardId,
          row.code,
          row.name,
          row.credits,
          JSON.stringify(row.metadata ?? {}),
          row.createdAt,
          row.updatedAt,
        ],
      ).catch((error: unknown) => rethrowCreditRuleBoardFk(error, row.boardId));
      return mapCredit(res.rows[0] as Record<string, unknown>);
    });
  }

  listGradingScales(tenantId: string, boardId?: string) {
    return withSchemaCheck(async () => {
      const params: unknown[] = [tenantId];
      let sql = `SELECT * FROM grading_scales WHERE tenant_id = $1 AND deleted_at IS NULL`;
      if (boardId) {
        params.push(boardId);
        sql += ` AND board_id = $2`;
      }
      sql += ` ORDER BY is_default DESC, code`;
      const scalesRes = await this.query(tenantId, sql, params);
      const scales: GradingScaleEntity[] = [];
      for (const raw of scalesRes.rows as Record<string, unknown>[]) {
        scales.push(await this.hydrateScale(raw));
      }
      return scales;
    });
  }

  getGradingScale(tenantId: string, id: string) {
    return withSchemaCheck(async () => {
      const res = await this.query(
        tenantId,
        `SELECT * FROM grading_scales WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL`,
        [tenantId, id],
      );
      const row = res.rows[0] as Record<string, unknown> | undefined;
      return row ? this.hydrateScale(row) : null;
    });
  }

  getDefaultGradingScale(tenantId: string, boardId: string) {
    return withSchemaCheck(async () => {
      const res = await this.query(
        tenantId,
        `SELECT * FROM grading_scales
         WHERE tenant_id = $1 AND board_id = $2 AND deleted_at IS NULL
         ORDER BY is_default DESC, code
         LIMIT 1`,
        [tenantId, boardId],
      );
      const row = res.rows[0] as Record<string, unknown> | undefined;
      return row ? this.hydrateScale(row) : null;
    });
  }

  private async hydrateScale(row: Record<string, unknown>): Promise<GradingScaleEntity> {
    const bandsRes = await this.query(
      String(row.tenant_id),
      `SELECT label, min_percent, max_percent, grade_points, sort_order
       FROM grading_scale_bands
       WHERE grading_scale_id = $1
       ORDER BY sort_order`,
      [row.id],
    );
    const bands: GradeBand[] = (bandsRes.rows as Record<string, unknown>[]).map((b) => ({
      label: String(b.label),
      minPercent: Number(b.min_percent),
      maxPercent: Number(b.max_percent),
      gradePoints: num(b.grade_points),
    }));
    return {
      id: String(row.id),
      tenantId: String(row.tenant_id),
      boardId: String(row.board_id),
      code: String(row.code),
      name: String(row.name),
      scaleType: String(row.scale_type),
      isDefault: Boolean(row.is_default),
      bands,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    };
  }

  createGpaSnapshot(row: GpaSnapshotEntity) {
    return withSchemaCheck(async () => {
      const res = await this.query(
        row.tenantId,
        `INSERT INTO gpa_snapshots (
           id, tenant_id, student_id, academic_period_id,
           weighted_gpa, unweighted_gpa, credits_earned, computed_at, metadata, created_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)
         RETURNING *`,
        [
          row.id,
          row.tenantId,
          row.studentId,
          row.academicPeriodId,
          row.weightedGpa,
          row.unweightedGpa,
          row.creditsEarned,
          row.computedAt,
          JSON.stringify(row.metadata ?? {}),
          row.createdAt,
        ],
      );
      return mapSnapshot(res.rows[0] as Record<string, unknown>);
    });
  }

  listGpaSnapshots(tenantId: string, studentId: string) {
    return withSchemaCheck(async () => {
      const res = await this.query(
        tenantId,
        `SELECT * FROM gpa_snapshots
         WHERE tenant_id = $1 AND student_id = $2
         ORDER BY computed_at DESC`,
        [tenantId, studentId],
      );
      return (res.rows as Record<string, unknown>[]).map(mapSnapshot);
    });
  }

  getGpaSnapshot(tenantId: string, id: string) {
    return withSchemaCheck(async () => {
      const res = await this.query(
        tenantId,
        `SELECT * FROM gpa_snapshots WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id],
      );
      const row = res.rows[0] as Record<string, unknown> | undefined;
      return row ? mapSnapshot(row) : null;
    });
  }

  listTranscripts(tenantId: string, filter?: ListTranscriptsFilter) {
    return withSchemaCheck(async () => {
      const params: unknown[] = [tenantId];
      let sql = `SELECT * FROM transcript_issuances WHERE tenant_id = $1`;
      if (filter?.studentId) {
        params.push(filter.studentId);
        sql += ` AND student_id = $2`;
      }
      sql += ` ORDER BY version DESC`;
      const res = await this.query(tenantId, sql, params);
      return (res.rows as Record<string, unknown>[]).map(mapTranscript);
    });
  }

  getTranscript(tenantId: string, id: string) {
    return withSchemaCheck(async () => {
      const res = await this.query(
        tenantId,
        `SELECT * FROM transcript_issuances WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id],
      );
      const row = res.rows[0] as Record<string, unknown> | undefined;
      return row ? mapTranscript(row) : null;
    });
  }

  getLatestTranscriptVersion(tenantId: string, studentId: string) {
    return withSchemaCheck(async () => {
      const res = await this.query(
        tenantId,
        `SELECT COALESCE(MAX(version), 0)::int AS max_version
         FROM transcript_issuances
         WHERE tenant_id = $1 AND student_id = $2`,
        [tenantId, studentId],
      );
      return Number((res.rows[0] as { max_version: number }).max_version ?? 0);
    });
  }

  createTranscript(row: TranscriptIssuanceEntity) {
    return withSchemaCheck(async () => {
      const res = await this.query(
        row.tenantId,
        `INSERT INTO transcript_issuances (
           id, tenant_id, student_id, version, status, issued_at, issued_by,
           artifact_uri, checksum_sha256, signature_hmac, metadata, created_at, updated_at,
           seal_status
         ) VALUES ($1,$2,$3,$4,$5::transcript_status,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14)
         RETURNING *`,
        [
          row.id,
          row.tenantId,
          row.studentId,
          row.version,
          row.status,
          row.issuedAt,
          row.issuedBy,
          row.artifactUri,
          row.checksumSha256,
          row.signatureHmac ??
            (typeof row.metadata?.signature === 'string' ? row.metadata.signature : null),
          JSON.stringify(row.metadata ?? {}),
          row.createdAt,
          row.updatedAt,
          row.sealStatus ?? null,
        ],
      );
      return mapTranscript(res.rows[0] as Record<string, unknown>);
    });
  }

  createExportJob(row: ExportJobEntity) {
    return withSchemaCheck(async () => {
      const res = await this.query(
        row.tenantId,
        `INSERT INTO board_export_jobs (
           id, tenant_id, board_id, institution_id, job_type, status,
           requested_by, started_at, finished_at, artifact_uri, error_message,
           metadata, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6::export_job_status,$7,$8,$9,$10,$11,$12::jsonb,$13,$14)
         RETURNING *`,
        [
          row.id,
          row.tenantId,
          row.boardId,
          row.institutionId,
          row.jobType,
          row.status,
          row.requestedBy,
          row.startedAt,
          row.finishedAt,
          row.artifactUri,
          row.errorMessage,
          JSON.stringify(row.metadata ?? {}),
          row.createdAt,
          row.updatedAt,
        ],
      );
      return mapJob(res.rows[0] as Record<string, unknown>);
    });
  }

  getExportJob(tenantId: string, id: string) {
    return withSchemaCheck(async () => {
      const res = await this.query(
        tenantId,
        `SELECT * FROM board_export_jobs WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id],
      );
      const row = res.rows[0] as Record<string, unknown> | undefined;
      return row ? mapJob(row) : null;
    });
  }

  updateExportJob(tenantId: string, id: string, patch: Partial<ExportJobEntity>) {
    return withSchemaCheck(async () => {
      const cur = await this.getExportJob(tenantId, id);
      if (!cur) return null;
      const next = { ...cur, ...patch, id: cur.id, tenantId: cur.tenantId };
      const res = await this.query(
        tenantId,
        `UPDATE board_export_jobs SET
           status = $3::export_job_status,
           started_at = $4,
           finished_at = $5,
           artifact_uri = $6,
           error_message = $7,
           metadata = $8::jsonb,
           updated_at = $9
         WHERE tenant_id = $1 AND id = $2
         RETURNING *`,
        [
          tenantId,
          id,
          next.status,
          next.startedAt,
          next.finishedAt,
          next.artifactUri,
          next.errorMessage,
          JSON.stringify(next.metadata ?? {}),
          next.updatedAt ?? new Date().toISOString(),
        ],
      );
      return mapJob(res.rows[0] as Record<string, unknown>);
    });
  }

  claimExportJob(tenantId: string, id: string, startedAt: string, staleBefore: string) {
    return withSchemaCheck(async () => {
      // PRC-M270: single conditional UPDATE is the claim; concurrent callers race on the row lock
      // and only one sees a matching predicate.
      const res = await this.query(
        tenantId,
        `UPDATE board_export_jobs SET
           status = 'RUNNING'::export_job_status,
           started_at = $3,
           updated_at = $3
         WHERE tenant_id = $1 AND id = $2
           AND (status = 'QUEUED'::export_job_status
                OR (status = 'RUNNING'::export_job_status
                    AND (started_at IS NULL OR started_at < $4)))
         RETURNING *`,
        [tenantId, id, startedAt, staleBefore],
      );
      const row = res.rows[0] as Record<string, unknown> | undefined;
      return row ? mapJob(row) : null;
    });
  }
  listExportJobs(tenantId: string, jobType?: string) {
    return withSchemaCheck(async () => {
      const params: unknown[] = [tenantId];
      let sql = `SELECT * FROM board_export_jobs WHERE tenant_id = $1`;
      if (jobType) {
        params.push(jobType);
        sql += ` AND job_type = $2`;
      }
      sql += ` ORDER BY created_at DESC`;
      const res = await this.query(tenantId, sql, params);
      return (res.rows as Record<string, unknown>[]).map(mapJob);
    });
  }

  listSections(tenantId: string, filter?: ListSectionsFilter) {
    return withSchemaCheck(async () => {
      const params: unknown[] = [tenantId];
      let sql = `SELECT id, tenant_id, institution_id, academic_period_id, code, name, status
                 FROM sections WHERE tenant_id = $1 AND deleted_at IS NULL`;
      if (filter?.institutionId) {
        params.push(filter.institutionId);
        sql += ` AND institution_id = $${params.length}`;
      }
      if (filter?.academicPeriodId) {
        params.push(filter.academicPeriodId);
        sql += ` AND academic_period_id = $${params.length}`;
      }
      sql += ` ORDER BY code`;
      const res = await this.query(tenantId, sql, params);
      return (res.rows as Record<string, unknown>[]).map(mapSection);
    });
  }

  getSection(tenantId: string, id: string) {
    return withSchemaCheck(async () => {
      const res = await this.query(
        tenantId,
        `SELECT id, tenant_id, institution_id, academic_period_id, code, name, status
         FROM sections WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL`,
        [tenantId, id],
      );
      const row = res.rows[0] as Record<string, unknown> | undefined;
      return row ? mapSection(row) : null;
    });
  }

  /**
   * PRC-H066: staff linked to the principal (098 `staff.user_id`) who are the section's primary
   * teacher or teach an active, non-expired meeting of it. `::text` comparisons keep a non-UUID
   * principal / student id from raising a cast error (it simply matches nothing).
   */
  listTeacherStaffIdsForSection(
    tenantId: string,
    sectionId: string,
    principalIds: readonly string[],
  ): Promise<string[]> {
    const ids = [...new Set(principalIds.filter((id) => typeof id === 'string' && id.length > 0))];
    if (ids.length === 0) return Promise.resolve([]);
    return withSchemaCheck(async () => {
      const res = await this.query(
        tenantId,
        `SELECT DISTINCT st.id
           FROM staff st
           JOIN sections s
             ON s.tenant_id = st.tenant_id AND s.id::text = $2 AND s.deleted_at IS NULL
          WHERE st.tenant_id = $1
            AND st.deleted_at IS NULL
            AND st.user_id IS NOT NULL
            AND st.user_id::text = ANY($3::text[])
            AND (
              s.primary_teacher_id = st.id
              OR EXISTS (
                SELECT 1 FROM section_meetings sm
                 WHERE sm.tenant_id = s.tenant_id
                   AND sm.section_id = s.id
                   AND sm.teacher_staff_id = st.id
                   AND sm.deleted_at IS NULL
                   AND lower(sm.status) = 'active'
                   AND (sm.effective_to IS NULL OR sm.effective_to >= CURRENT_DATE)
              )
            )`,
        [tenantId, sectionId, ids],
      );
      return (res.rows as Array<{ id: unknown }>).map((row) => String(row.id));
    });
  }

  /** PRC-H066: student currently enrolled (status ENROLLED) in the section. */
  isStudentEnrolledInSection(tenantId: string, sectionId: string, studentId: string) {
    return withSchemaCheck(async () => {
      const res = await this.query(
        tenantId,
        `SELECT 1 FROM section_enrollments
          WHERE tenant_id = $1 AND section_id::text = $2 AND student_id::text = $3
            AND status = 'ENROLLED'
          LIMIT 1`,
        [tenantId, sectionId, studentId],
      );
      return res.rows.length > 0;
    });
  }

  getBoard(tenantId: string, id: string) {
    return withSchemaCheck(async () => {
      const res = await this.query(
        tenantId,
        `SELECT id, tenant_id, code, name FROM boards
         WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL`,
        [tenantId, id],
      );
      const row = res.rows[0] as Record<string, unknown> | undefined;
      return row ? mapBoard(row) : null;
    });
  }

  getBoardByCode(tenantId: string, code: string) {
    return withSchemaCheck(async () => {
      const res = await this.query(
        tenantId,
        `SELECT id, tenant_id, code, name FROM boards
         WHERE tenant_id = $1 AND UPPER(code) = UPPER($2) AND deleted_at IS NULL`,
        [tenantId, code],
      );
      const row = res.rows[0] as Record<string, unknown> | undefined;
      return row ? mapBoard(row) : null;
    });
  }

  listBoards(tenantId: string) {
    return withSchemaCheck(async () => {
      const res = await this.query(
        tenantId,
        `SELECT id, tenant_id, code, name FROM boards
         WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY code`,
        [tenantId],
      );
      return (res.rows as Record<string, unknown>[]).map(mapBoard);
    });
  }

  getInstitution(tenantId: string, id: string) {
    return withSchemaCheck(async () => {
      const res = await this.query(
        tenantId,
        `SELECT id, tenant_id, board_id, code, name FROM institutions
         WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL`,
        [tenantId, id],
      );
      const row = res.rows[0] as Record<string, unknown> | undefined;
      return row ? mapInstitution(row) : null;
    });
  }

  /** M4-P2: `id::text` so a non-UUID id is "not found", not a 22P02 cast error. */
  studentExists(tenantId: string, studentId: string) {
    return withSchemaCheck(async () => {
      const res = await this.query(
        tenantId,
        `SELECT 1 FROM students
          WHERE tenant_id = $1 AND id::text = $2 AND deleted_at IS NULL
          LIMIT 1`,
        [tenantId, studentId],
      );
      return res.rows.length > 0;
    });
  }

  listInstitutionsByBoard(tenantId: string, boardId: string) {
    return withSchemaCheck(async () => {
      const res = await this.query(
        tenantId,
        `SELECT id, tenant_id, board_id, code, name FROM institutions
         WHERE tenant_id = $1 AND board_id = $2 AND deleted_at IS NULL
         ORDER BY code`,
        [tenantId, boardId],
      );
      return (res.rows as Record<string, unknown>[]).map(mapInstitution);
    });
  }

  listBoardCodes(tenantId: string, filter: { institutionId: string; boardId?: string }) {
    return withSchemaCheck(async () => {
      const params: unknown[] = [tenantId, filter.institutionId];
      let sql = `SELECT id, tenant_id, board_id, institution_id, code_type, code_value, label
                 FROM board_codes
                 WHERE tenant_id = $1 AND institution_id = $2`;
      if (filter.boardId) {
        params.push(filter.boardId);
        sql += ` AND board_id = $${params.length}`;
      }
      sql += ` ORDER BY code_type`;
      const res = await this.query(tenantId, sql, params);
      return (res.rows as Record<string, unknown>[]).map(mapBoardCode);
    });
  }

  listBoardExportCandidates(tenantId: string, filter: ListBoardExportCandidatesFilter) {
    return withSchemaCheck(async () => {
      // AIT-T13-001: no limit means the whole cohort (it defaulted to 50 here).
      const limit =
        filter.limit === undefined ? undefined : Math.min(Math.max(filter.limit, 1), 500);
      // AIT-T13-002: the cohort is read as two single-table queries (the
      // institution's ENROLLED rows, then those students by id) instead of one
      // enrollments JOIN students ... ORDER BY national_id LIMIT n. Right after
      // a bulk load (statistics not yet refreshed) that join was planned as a
      // nested loop over students in national-id order that re-scanned the
      // tenant's ENROLLED rows for every student (no lock wait, CPU only), and
      // the 500-candidate pack hit the 30 s statement timeout.
      const cohortParams: unknown[] = [tenantId, filter.institutionId];
      let cohortSql = `
        SELECT DISTINCT student_id::text AS student_id
        FROM enrollments
        WHERE tenant_id = $1
          AND institution_id = $2
          AND status = 'ENROLLED'`;
      if (filter.studentIds && filter.studentIds.length > 0) {
        cohortParams.push(filter.studentIds);
        cohortSql += ` AND student_id = ANY($${cohortParams.length}::uuid[])`;
      }
      const cohortRes = await this.query(tenantId, cohortSql, cohortParams);
      const cohortIds = (cohortRes.rows as Record<string, unknown>[]).map((r) =>
        String(r.student_id),
      );
      if (cohortIds.length === 0) return [];

      // Same order as before (national id, nulls last, then name); id breaks ties.
      const studentsRes = await this.query(
        tenantId,
        `SELECT id::text AS student_id, first_name, last_name, national_id
         FROM students
         WHERE tenant_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL
         ORDER BY national_id NULLS LAST, last_name, first_name, id`,
        [tenantId, cohortIds],
      );
      const students = (studentsRes.rows as Record<string, unknown>[])
        .slice(0, limit)
        .map((r): Record<string, unknown> => ({ ...r, institution_id: filter.institutionId }));
      if (students.length === 0) return [];

      const studentIds = students.map((r) => String(r.student_id));
      const gradesRes = await this.query(
        tenantId,
        // PRC-H064: only LOCKED/PUBLISHED grades are eligible for an official
        // board submission — never DRAFT/SUBMITTED/APPROVED/REJECTED. Status is
        // derived from locked_at / published_at / metadata.workflowStatus.
        // Deterministic de-dup: for a repeated (student, assessment_code) keep
        // the published row, then the most recently entered.
        `SELECT DISTINCT ON (student_id, assessment_code)
           student_id, assessment_code, numeric_score, letter_grade
         FROM grade_entries
         WHERE tenant_id = $1 AND student_id = ANY($2::uuid[])
           AND (
             published_at IS NOT NULL
             OR locked_at IS NOT NULL
             OR lower(coalesce(metadata->>'workflowStatus', '')) IN ('locked', 'published')
           )
         ORDER BY student_id, assessment_code,
           (published_at IS NOT NULL) DESC, published_at DESC NULLS LAST, entered_at DESC`,
        [tenantId, studentIds],
      );
      const transcriptsRes = await this.query(
        tenantId,
        `SELECT DISTINCT ON (student_id)
           student_id, version, checksum_sha256, issued_at
         FROM transcript_issuances
         WHERE tenant_id = $1 AND student_id = ANY($2::uuid[]) AND status = 'ISSUED'
         ORDER BY student_id, version DESC`,
        [tenantId, studentIds],
      );

      const gradesByStudent = new Map<string, BoardExportCandidate['grades']>();
      for (const row of gradesRes.rows as Record<string, unknown>[]) {
        const sid = String(row.student_id);
        const list = gradesByStudent.get(sid) ?? [];
        list.push({
          assessmentCode: row.assessment_code == null ? null : String(row.assessment_code),
          numericScore: num(row.numeric_score),
          letterGrade: row.letter_grade == null ? null : String(row.letter_grade),
        });
        gradesByStudent.set(sid, list);
      }

      const transcriptByStudent = new Map<
        string,
        NonNullable<BoardExportCandidate['latestTranscript']>
      >();
      for (const row of transcriptsRes.rows as Record<string, unknown>[]) {
        transcriptByStudent.set(String(row.student_id), {
          version: Number(row.version),
          checksumSha256: row.checksum_sha256 == null ? null : String(row.checksum_sha256),
          issuedAt: row.issued_at == null ? null : iso(row.issued_at),
        });
      }

      return students.map((row) => {
        const sid = String(row.student_id);
        return {
          studentId: sid,
          firstName: String(row.first_name),
          lastName: String(row.last_name),
          nationalId: row.national_id == null ? null : String(row.national_id),
          institutionId: String(row.institution_id),
          grades: gradesByStudent.get(sid) ?? [],
          latestTranscript: transcriptByStudent.get(sid) ?? null,
        };
      });
    });
  }
}

export function createPgGradebookRepository(pool?: PgPoolLike): PgGradebookRepository | null {
  const resolved = pool ?? getSharedGradebookPool();
  if (!resolved) return null;
  return new PgGradebookRepository(resolved);
}
