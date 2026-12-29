import {
  createDatabaseSchemaReadinessCheck,
  getSharedPgPool,
  withPgTenant,
  withPlatformScope,
  type PgQueryable,
} from '@proctira/database';

import type { CatalogueReportFormat, CatalogueReportKey } from './catalogue.js';
import {
  ReportRunIdempotencyConflictError,
  type ReportArtifactRecord,
  type ReportRunCompletion,
  type ReportRunRecord,
  type ReportScheduleRecord,
  type ReportStore,
  type ScheduleCadence,
  type ReportRunFilter,
  type StoredReportKey,
} from './report-store.js';

/** PRC-L144: cap on stale runs reaped per scheduler sweep. */
const STALE_RUN_REAP_BATCH = 500;

const ensureReportSchemaReady = createDatabaseSchemaReadinessCheck('reports', 'reports');

async function ensureSchema(pool: PgQueryable): Promise<void> {
  await ensureReportSchemaReady(pool);
}

function asDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value));
}

function parseRecipients(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function mapArtifact(row: Record<string, unknown>): ReportArtifactRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    reportKey: String(row.report_key) as StoredReportKey,
    format: String(row.format) as CatalogueReportFormat,
    objectKey: String(row.object_key),
    sha256: String(row.sha256),
    sizeBytes: Number(row.size_bytes),
    requestedBy: String(row.requested_by),
    createdAt: asDate(row.created_at),
  };
}

function mapSchedule(row: Record<string, unknown>): ReportScheduleRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    reportKey: String(row.report_key) as CatalogueReportKey,
    format: String(row.format) as CatalogueReportFormat,
    cadence: String(row.cadence) as ScheduleCadence,
    hour: Number(row.hour ?? 6),
    nextRunAt: asDate(row.next_run_at),
    recipients: parseRecipients(row.recipients),
    enabled: Boolean(row.enabled),
    createdBy: String(row.created_by ?? 'system'),
    lastRunAt: row.last_run_at == null ? null : asDate(row.last_run_at),
    createdAt: asDate(row.created_at),
    updatedAt: asDate(row.updated_at),
  };
}

/**
 * WHERE clause for report_runs. `reportKeys` (PRC-C009 entitlement, PRC-L143) is
 * applied in SQL so LIMIT and COUNT only ever see runs the caller may list.
 */
function runFilterSql(
  tenantId: string,
  filter?: ReportRunFilter,
): { where: string; values: unknown[] } {
  const clauses = ['tenant_id = $1'];
  const values: unknown[] = [tenantId];
  const key = filter?.reportKey ?? filter?.templateId;
  if (key) {
    values.push(key);
    clauses.push(`report_key = $${values.length}`);
  }
  if (filter?.scheduleId) {
    values.push(filter.scheduleId);
    clauses.push(`schedule_id = $${values.length}`);
  }
  if (filter?.reportKeys) {
    values.push([...filter.reportKeys]);
    clauses.push(`report_key = ANY($${values.length}::text[])`);
  }
  if (filter?.requestedBy) {
    values.push(filter.requestedBy);
    clauses.push(`requested_by = $${values.length}`);
  }
  if (filter?.excludeReportKeys && filter.excludeReportKeys.length > 0) {
    values.push([...filter.excludeReportKeys]);
    clauses.push(`NOT (report_key = ANY($${values.length}::text[]))`);
  }
  return { where: clauses.join(' AND '), values };
}

function mapRun(row: Record<string, unknown>): ReportRunRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    scheduleId: row.schedule_id == null ? null : String(row.schedule_id),
    artifactId: row.artifact_id == null ? null : String(row.artifact_id),
    reportKey: String(row.report_key) as StoredReportKey,
    format: String(row.format) as CatalogueReportFormat,
    source: String(row.source) as ReportRunRecord['source'],
    status: String(row.status) as ReportRunRecord['status'],
    sha256: row.sha256 == null ? null : String(row.sha256),
    objectKey: row.object_key == null ? null : String(row.object_key),
    sizeBytes: row.size_bytes == null ? null : Number(row.size_bytes),
    error: row.error == null ? null : String(row.error),
    createdAt: asDate(row.created_at),
    completedAt: row.completed_at == null ? null : asDate(row.completed_at),
    requestedBy: row.requested_by == null ? null : String(row.requested_by),
    idempotencyKey: row.idempotency_key == null ? null : String(row.idempotency_key),
    requestHash: row.request_hash == null ? null : String(row.request_hash),
  };
}

const INSERT_ARTIFACT_SQL = `INSERT INTO report_artifacts
           (id, tenant_id, report_key, format, object_key, sha256, size_bytes, requested_by, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         RETURNING *`;

function artifactValues(record: ReportArtifactRecord): unknown[] {
  return [
    record.id,
    record.tenantId,
    record.reportKey,
    record.format,
    record.objectKey,
    record.sha256,
    record.sizeBytes,
    record.requestedBy,
    record.createdAt,
  ];
}

export class PgReportStore implements ReportStore {
  constructor(private readonly pool: PgQueryable) {}

  private async tenant<T>(tenantId: string, fn: (client: PgQueryable) => Promise<T>): Promise<T> {
    await ensureSchema(this.pool);
    return withPgTenant(this.pool as never, tenantId, fn);
  }

  async insertArtifact(record: ReportArtifactRecord): Promise<ReportArtifactRecord> {
    return this.tenant(record.tenantId, async (client) => {
      const { rows } = await client.query(INSERT_ARTIFACT_SQL, artifactValues(record));
      return mapArtifact(rows[0] as Record<string, unknown>);
    });
  }

  async getArtifact(tenantId: string, id: string): Promise<ReportArtifactRecord | null> {
    return this.tenant(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM report_artifacts WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [tenantId, id],
      );
      return rows[0] ? mapArtifact(rows[0] as Record<string, unknown>) : null;
    });
  }

  /** PRC-L143: one tenant transaction and one query for a page of run artifacts. */
  async getArtifactsByIds(tenantId: string, ids: string[]): Promise<ReportArtifactRecord[]> {
    if (ids.length === 0) return [];
    return this.tenant(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM report_artifacts WHERE tenant_id = $1 AND id = ANY($2::uuid[])`,
        [tenantId, ids],
      );
      return (rows as Record<string, unknown>[]).map(mapArtifact);
    });
  }

  async listArtifacts(tenantId: string, reportKey?: string): Promise<ReportArtifactRecord[]> {
    return this.tenant(tenantId, async (client) => {
      const { rows } = reportKey
        ? await client.query(
            `SELECT * FROM report_artifacts WHERE tenant_id = $1 AND report_key = $2 ORDER BY created_at DESC`,
            [tenantId, reportKey],
          )
        : await client.query(
            `SELECT * FROM report_artifacts WHERE tenant_id = $1 ORDER BY created_at DESC`,
            [tenantId],
          );
      return (rows as Record<string, unknown>[]).map(mapArtifact);
    });
  }

  async insertSchedule(record: ReportScheduleRecord): Promise<ReportScheduleRecord> {
    return this.tenant(record.tenantId, async (client) => {
      const { rows } = await client.query(
        `INSERT INTO report_schedules
           (id, tenant_id, report_key, format, cadence, hour, next_run_at, recipients, enabled, created_by, last_run_at, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13)
         RETURNING *`,
        [
          record.id,
          record.tenantId,
          record.reportKey,
          record.format,
          record.cadence,
          record.hour,
          record.nextRunAt,
          JSON.stringify(record.recipients),
          record.enabled,
          record.createdBy,
          record.lastRunAt,
          record.createdAt,
          record.updatedAt,
        ],
      );
      return mapSchedule(rows[0] as Record<string, unknown>);
    });
  }

  async getSchedule(tenantId: string, id: string): Promise<ReportScheduleRecord | null> {
    return this.tenant(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM report_schedules WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [tenantId, id],
      );
      return rows[0] ? mapSchedule(rows[0] as Record<string, unknown>) : null;
    });
  }

  async listSchedules(tenantId: string): Promise<ReportScheduleRecord[]> {
    return this.tenant(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM report_schedules WHERE tenant_id = $1 ORDER BY created_at DESC`,
        [tenantId],
      );
      return (rows as Record<string, unknown>[]).map(mapSchedule);
    });
  }

  async updateSchedule(
    tenantId: string,
    id: string,
    patch: Partial<
      Pick<
        ReportScheduleRecord,
        'enabled' | 'nextRunAt' | 'lastRunAt' | 'recipients' | 'cadence' | 'format' | 'hour'
      >
    >,
  ): Promise<ReportScheduleRecord | null> {
    return this.tenant(tenantId, async (client) => {
      const sets: string[] = ['updated_at = now()'];
      const values: unknown[] = [];
      let i = 1;
      if (patch.enabled !== undefined) {
        sets.push(`enabled = $${i++}`);
        values.push(patch.enabled);
      }
      if (patch.nextRunAt !== undefined) {
        sets.push(`next_run_at = $${i++}`);
        values.push(patch.nextRunAt);
      }
      if (patch.lastRunAt !== undefined) {
        sets.push(`last_run_at = $${i++}`);
        values.push(patch.lastRunAt);
      }
      if (patch.recipients !== undefined) {
        sets.push(`recipients = $${i++}::jsonb`);
        values.push(JSON.stringify(patch.recipients));
      }
      if (patch.cadence !== undefined) {
        sets.push(`cadence = $${i++}`);
        values.push(patch.cadence);
      }
      if (patch.format !== undefined) {
        sets.push(`format = $${i++}`);
        values.push(patch.format);
      }
      if (patch.hour !== undefined) {
        sets.push(`hour = $${i++}`);
        values.push(patch.hour);
      }
      values.push(tenantId, id);
      const { rows } = await client.query(
        `UPDATE report_schedules SET ${sets.join(', ')}
          WHERE tenant_id = $${i++} AND id = $${i}
          RETURNING *`,
        values,
      );
      return rows[0] ? mapSchedule(rows[0] as Record<string, unknown>) : null;
    });
  }

  async deleteSchedule(tenantId: string, id: string): Promise<boolean> {
    return this.tenant(tenantId, async (client) => {
      const { rowCount } = await client.query(
        `DELETE FROM report_schedules WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id],
      );
      return Number(rowCount ?? 0) > 0;
    });
  }

  async listDueSchedules(now: Date): Promise<ReportScheduleRecord[]> {
    await ensureSchema(this.pool);
    return withPlatformScope(this.pool as never, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM report_schedules
          WHERE enabled AND next_run_at <= $1
          ORDER BY next_run_at ASC`,
        [now],
      );
      return (rows as Record<string, unknown>[]).map(mapSchedule);
    });
  }

  async claimDueSchedules(
    now: Date,
    leaseMs: number,
    tenantId?: string,
    limit?: number,
  ): Promise<ReportScheduleRecord[]> {
    await ensureSchema(this.pool);
    const leaseUntil = new Date(now.getTime() + Math.max(1_000, leaseMs));
    return withPlatformScope(this.pool as never, async (client) => {
      // W2-JOB-08: SKIP LOCKED so concurrent replicas claim disjoint rows.
      // PRC-M346: LIMIT the claim so the batch cannot outgrow the lease window
      // (a lease shorter than a sequential run would otherwise let a second
      // replica re-claim and double-run the tail of the batch).
      const { rows } = await client.query(
        `WITH due AS (
           SELECT id
             FROM report_schedules
            WHERE enabled AND next_run_at <= $1
              AND ($3::uuid IS NULL OR tenant_id = $3::uuid)
            ORDER BY next_run_at ASC
            FOR UPDATE SKIP LOCKED
            LIMIT $4
         )
         UPDATE report_schedules AS s
            SET next_run_at = $2,
                updated_at = now()
           FROM due
          WHERE s.id = due.id
          RETURNING s.*`,
        [now, leaseUntil, tenantId ?? null, limit ?? null],
      );
      return (rows as Record<string, unknown>[]).map(mapSchedule);
    });
  }

  async insertRun(record: ReportRunRecord): Promise<ReportRunRecord> {
    return this.tenant(record.tenantId, async (client) => {
      let result;
      try {
        result = await client.query(
          `INSERT INTO report_runs
           (id, tenant_id, schedule_id, artifact_id, report_key, format, source, status, sha256,
            object_key, size_bytes, error, created_at, completed_at, requested_by,
            idempotency_key, request_hash)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
         RETURNING *`,
          [
            record.id,
            record.tenantId,
            record.scheduleId,
            record.artifactId,
            record.reportKey,
            record.format,
            record.source,
            record.status,
            record.sha256,
            record.objectKey,
            record.sizeBytes,
            record.error,
            record.createdAt,
            record.completedAt,
            record.requestedBy ?? null,
            record.idempotencyKey ?? null,
            record.requestHash ?? null,
          ],
        );
      } catch (error) {
        const pgError = error as { code?: string; constraint?: string };
        if (pgError.code === '23505' && pgError.constraint === 'report_runs_idempotency_uidx') {
          throw new ReportRunIdempotencyConflictError();
        }
        throw error;
      }
      return mapRun(result.rows[0] as Record<string, unknown>);
    });
  }

  async updateRun(
    tenantId: string,
    id: string,
    patch: Partial<
      Pick<
        ReportRunRecord,
        'status' | 'artifactId' | 'error' | 'completedAt' | 'sha256' | 'objectKey' | 'sizeBytes'
      >
    >,
  ): Promise<ReportRunRecord | null> {
    return this.tenant(tenantId, async (client) => {
      const sets: string[] = [];
      const values: unknown[] = [];
      let i = 1;
      if (patch.status !== undefined) {
        sets.push(`status = $${i++}`);
        values.push(patch.status);
      }
      if (patch.artifactId !== undefined) {
        sets.push(`artifact_id = $${i++}`);
        values.push(patch.artifactId);
      }
      if (patch.error !== undefined) {
        sets.push(`error = $${i++}`);
        values.push(patch.error);
      }
      if (patch.completedAt !== undefined) {
        sets.push(`completed_at = $${i++}`);
        values.push(patch.completedAt);
      }
      if (patch.sha256 !== undefined) {
        sets.push(`sha256 = $${i++}`);
        values.push(patch.sha256);
      }
      if (patch.objectKey !== undefined) {
        sets.push(`object_key = $${i++}`);
        values.push(patch.objectKey);
      }
      if (patch.sizeBytes !== undefined) {
        sets.push(`size_bytes = $${i++}`);
        values.push(patch.sizeBytes);
      }
      if (sets.length === 0) {
        const existing = await client.query(
          `SELECT * FROM report_runs WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, id],
        );
        return existing.rows[0] ? mapRun(existing.rows[0] as Record<string, unknown>) : null;
      }
      values.push(tenantId, id);
      const { rows } = await client.query(
        `UPDATE report_runs SET ${sets.join(', ')}
          WHERE tenant_id = $${i++} AND id = $${i}
          RETURNING *`,
        values,
      );
      return rows[0] ? mapRun(rows[0] as Record<string, unknown>) : null;
    });
  }

  /** PRC-L144: artifact row + completed run commit together (one withPgTenant transaction). */
  async completeRun(
    tenantId: string,
    runId: string,
    artifact: ReportArtifactRecord,
    completion: ReportRunCompletion,
  ): Promise<ReportRunRecord | null> {
    return this.tenant(tenantId, async (client) => {
      // Lock the run first: a run the reaper already failed is not completed.
      const locked = await client.query(
        `SELECT status FROM report_runs WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [tenantId, runId],
      );
      if ((locked.rows[0] as { status?: string } | undefined)?.status !== 'running') return null;
      await client.query(INSERT_ARTIFACT_SQL, artifactValues(artifact));
      const { rows } = await client.query(
        `UPDATE report_runs
            SET status = 'completed', artifact_id = $3, sha256 = $4, object_key = $5,
                size_bytes = $6, completed_at = $7
          WHERE tenant_id = $1 AND id = $2
          RETURNING *`,
        [
          tenantId,
          runId,
          completion.artifactId,
          completion.sha256,
          completion.objectKey,
          completion.sizeBytes,
          completion.completedAt,
        ],
      );
      return rows[0] ? mapRun(rows[0] as Record<string, unknown>) : null;
    });
  }

  async findRunByIdempotencyKey(
    tenantId: string,
    requestedBy: string,
    idempotencyKey: string,
  ): Promise<ReportRunRecord | null> {
    return this.tenant(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM report_runs
          WHERE tenant_id = $1 AND requested_by = $2 AND idempotency_key = $3
            AND status <> 'failed'
          LIMIT 1`,
        [tenantId, requestedBy, idempotencyKey],
      );
      return rows[0] ? mapRun(rows[0] as Record<string, unknown>) : null;
    });
  }

  /**
   * PRC-L144: the platform_admin_read policy (037) lists stale runs across tenants;
   * each tenant's runs are then failed under withPgTenant, re-checking the status so a
   * run that completed meanwhile is left alone.
   */
  async reapStaleRuns(startedBefore: Date, error: string, completedAt: Date): Promise<number> {
    await ensureSchema(this.pool);
    const stale = await withPlatformScope(this.pool as never, async (client) => {
      const { rows } = await client.query(
        `SELECT id, tenant_id FROM report_runs
          WHERE status = 'running' AND created_at < $1
          ORDER BY created_at ASC
          LIMIT $2`,
        [startedBefore, STALE_RUN_REAP_BATCH],
      );
      return rows as Array<{ id: string; tenant_id: string }>;
    });
    const byTenant = new Map<string, string[]>();
    for (const row of stale) {
      const tenant = String(row.tenant_id);
      byTenant.set(tenant, [...(byTenant.get(tenant) ?? []), String(row.id)]);
    }
    let reaped = 0;
    for (const [tenantId, ids] of byTenant) {
      reaped += await this.tenant(tenantId, async (client) => {
        const { rowCount } = await client.query(
          `UPDATE report_runs SET status = 'failed', error = $3, completed_at = $4
            WHERE tenant_id = $1 AND id = ANY($2::uuid[]) AND status = 'running'`,
          [tenantId, ids, error, completedAt],
        );
        return Number(rowCount ?? 0);
      });
    }
    return reaped;
  }

  async listRuns(tenantId: string, filter?: ReportRunFilter): Promise<ReportRunRecord[]> {
    return this.tenant(tenantId, async (client) => {
      const { where, values } = runFilterSql(tenantId, filter);
      const { rows } = await client.query(
        `SELECT * FROM report_runs WHERE ${where} ORDER BY created_at DESC`,
        values,
      );
      return (rows as Record<string, unknown>[]).map(mapRun);
    });
  }

  /** PRC-L143: page and total in one tenant transaction, entitlement filter in the WHERE. */
  async listRunsPage(
    tenantId: string,
    filter: ReportRunFilter,
    page: { page: number; pageSize: number },
  ): Promise<{ data: ReportRunRecord[]; totalItems: number }> {
    return this.tenant(tenantId, async (client) => {
      const { where, values } = runFilterSql(tenantId, filter);
      const count = await client.query(
        `SELECT COUNT(*)::int AS total FROM report_runs WHERE ${where}`,
        values,
      );
      const n = values.length;
      const { rows } = await client.query(
        `SELECT * FROM report_runs WHERE ${where}
          ORDER BY created_at DESC, id DESC
          LIMIT $${n + 1} OFFSET $${n + 2}`,
        [...values, page.pageSize, (page.page - 1) * page.pageSize],
      );
      return {
        data: (rows as Record<string, unknown>[]).map(mapRun),
        totalItems: Number((count.rows[0] as { total?: unknown } | undefined)?.total ?? 0),
      };
    });
  }
}

export function tryCreatePgReportStore(): PgReportStore | null {
  const pool = getSharedPgPool();
  return pool ? new PgReportStore(pool) : null;
}
