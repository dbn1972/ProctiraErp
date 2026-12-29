import { randomUUID } from 'node:crypto';

import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '@proctira/common';
import { getSharedPgPool } from '@proctira/database';

import type { ReportBlobStore } from './blob-store.js';
import {
  catalogueEntryFor,
  findCatalogueEntry,
  formatApiLabel,
  REPORT_CATALOGUE,
  resolveReportKey,
  type CatalogueReportFormat,
} from './catalogue.js';
import {
  buildRoleDashboard,
  loadDashboardAggregates,
  resolveDashboardRole,
  valuesForRole,
  type RoleDashboard,
} from './dashboards.js';
import { contentTypeFor, filenameFor, generateReportBytes, sha256Hex } from './generators.js';
import {
  fetchCatalogueTable,
  MAX_CATALOGUE_REPORT_ROWS,
  ReportDataUnavailableError,
} from './providers.js';
import {
  ReportRunIdempotencyConflictError,
  type ReportArtifactRecord,
  type ReportRunFilter,
  type ReportRunRecord,
  type ReportScheduleRecord,
  type ReportStore,
  type ScheduleCadence,
  type StoredReportKey,
} from './report-store.js';
import { InMemoryScheduleDelivery, type ScheduleDeliveryPort } from './schedule-delivery.js';
import {
  normalizeScheduleRecipients,
  readAllowedRecipientDomains,
  type ScheduleRecipientPolicy,
} from './schedule-recipients.js';
import { computeNextRunAt, localDayOfMonth } from './scheduler.js';
import { createReportDownloadToken } from './signed-download.js';
import { canAccessStatutoryReport } from './statutory/access.js';
import { withStatutoryClient } from './statutory/fetch.js';
import { generateStatutoryBytes } from './statutory/generate.js';
import { getStatutoryDefinition, isStatutoryReportKey } from './statutory/registry.js';
import type { StatutorySchoolScope } from './statutory/types.js';

export const REPORT_SCHEDULE_LEASE_MS = 15 * 60_000;
export const REPORT_SCHEDULE_RETRY_MS = 5 * 60_000;
/**
 * PRC-M346: cap how many schedules a single tick leases. Bounds the sequential
 * run so it comfortably finishes inside REPORT_SCHEDULE_LEASE_MS; the remaining
 * due schedules are picked up by the next tick.
 */
export const REPORT_SCHEDULE_TICK_BATCH = 50;
/**
 * PRC-L144: a run still 'running' this long after it started is failed by the
 * scheduler sweep (its process crashed or lost the database mid-generation).
 * Generation is synchronous and row-capped, so a healthy run finishes in seconds.
 */
export const REPORT_RUN_STALE_MS = 30 * 60_000;
export const REPORT_RUN_STALE_ERROR = 'Generation did not finish (stale run reaped)';

/** PRC-L144: stable JSON (sorted object keys) so equal requests hash equally. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

const catalogueDownloadPath = (artifactId: string) =>
  `/api/v1/reports/artifacts/${artifactId}/download`;

/** Statutory program PR-A: statutory artifacts download through their own route. */
export const statutoryDownloadPath = (artifactId: string) =>
  `/api/v1/reports/statutory/artifacts/${artifactId}/download`;

/** W2-RPT-01: synchronous generate has no streaming — refuse more than the cap. */
function assertRowCap(rowCount: number): void {
  if (rowCount > MAX_CATALOGUE_REPORT_ROWS) {
    throw new ValidationError(
      `Report exceeds maximum of ${MAX_CATALOGUE_REPORT_ROWS} rows; narrow filters or export asynchronously`,
      [
        {
          field: 'filters',
          rule: 'max',
          message: `Row count ${rowCount} exceeds cap ${MAX_CATALOGUE_REPORT_ROWS}`,
        },
      ],
    );
  }
}

/** Template id and name for a run listing; statutory keys use their registry name. */
function runLabel(key: StoredReportKey): { id: string; name: string } {
  if (isStatutoryReportKey(key)) return { id: key, name: getStatutoryDefinition(key).name };
  const entry = catalogueEntryFor(key);
  return { id: entry.id, name: entry.name };
}

/** Minimal structured logger for swallowed scheduler failures (PRC-M346). */
export interface ReportSchedulerLogger {
  error(message: string, context: Record<string, unknown>): void;
  /** PRC-M338: recipients a schedule could not reach (no live delivery channel). */
  info?(message: string, context: Record<string, unknown>): void;
}

/** W2-RPT-01: hard cap — refuse unbounded synchronous generation. */
export { MAX_CATALOGUE_REPORT_ROWS };

export interface GenerateInput {
  reportKey?: string;
  templateId?: string;
  format: string;
  filters?: Record<string, unknown>;
}

export interface GenerateResult {
  artifact: ReportArtifactRecord;
  run: ReportRunRecord;
  downloadUrl: string;
  downloadToken: string;
  bytes: Buffer;
  /** PRC-L144: true when an Idempotency-Key retry returned the earlier run. */
  replayed?: boolean;
}

export interface CatalogueServiceOptions {
  /**
   * PRC-L145 (topic 12): the tenant's IANA timezone. Schedule hours and days are the
   * school's local ones. Default 'UTC' (unchanged).
   */
  timeZone?: (tenantId: string) => string | Promise<string>;
}

export class CatalogueService {
  private readonly timeZone: (tenantId: string) => string | Promise<string>;
  private readonly delivery: ScheduleDeliveryPort;
  private readonly logger?: ReportSchedulerLogger;
  private readonly recipientPolicy: ScheduleRecipientPolicy;

  constructor(
    private readonly store: ReportStore,
    private readonly blobs: ReportBlobStore,
    delivery?: ScheduleDeliveryPort,
    logger?: ReportSchedulerLogger,
    /** PRC-L341: recipient domain allow-list (defaults to REPORT_RECIPIENT_ALLOWED_DOMAINS). */
    recipientPolicy?: ScheduleRecipientPolicy,
    options: CatalogueServiceOptions = {},
  ) {
    this.timeZone = options.timeZone ?? (() => 'UTC');
    this.delivery = delivery ?? new InMemoryScheduleDelivery();
    this.logger = logger;
    this.recipientPolicy = recipientPolicy ?? { allowedDomains: readAllowedRecipientDomains() };
  }

  /** Test/helper access to the delivery port. */
  getDeliveryPort(): ScheduleDeliveryPort {
    return this.delivery;
  }

  listCatalogue() {
    return REPORT_CATALOGUE.map((e) => ({ ...e, format: [...e.format] }));
  }

  getCatalogueEntry(id: string) {
    return findCatalogueEntry(id);
  }

  async generate(
    tenantId: string,
    actorId: string,
    input: GenerateInput,
    options: {
      source?: 'manual' | 'schedule';
      scheduleId?: string | null;
      /** PRC-L144: client Idempotency-Key; a retry with the same key returns the same run. */
      idempotencyKey?: string;
    } = {},
  ): Promise<GenerateResult> {
    const reportKey = resolveReportKey(input);
    if (!reportKey) {
      throw new ValidationError('Unknown report key', [
        { field: 'reportKey', rule: 'enum', message: 'Must be a catalogue report' },
      ]);
    }
    const format = input.format.trim().toLowerCase() as CatalogueReportFormat;
    if (format !== 'csv' && format !== 'xlsx' && format !== 'pdf') {
      throw new ValidationError('Unsupported format', [
        { field: 'format', rule: 'enum', message: 'Must be csv, xlsx, or pdf' },
      ]);
    }

    return this.persistRun(
      tenantId,
      actorId,
      {
        reportKey,
        format,
        filters: input.filters ?? {},
        source: options.source ?? 'manual',
        scheduleId: options.scheduleId ?? null,
        idempotencyKey: options.idempotencyKey,
        downloadPath: catalogueDownloadPath,
      },
      async () => {
        const table = await fetchCatalogueTable(tenantId, reportKey, input.filters ?? {});
        // W2-RPT-01: synchronous generate has no streaming — enforce a hard row cap.
        assertRowCap(table.rows.length);
        return generateReportBytes(reportKey, format, table);
      },
    );
  }

  /**
   * Statutory program PR-A: generate a statutory report (statutory/registry.ts)
   * through the same run / artifact / blob / signed-token path as `generate`.
   * Key, format, role and filters are validated, then the definition's
   * tenant-scoped precheck runs, all before a run row is written. Statutory
   * reports are never built from demo data and cannot be scheduled.
   * `schools` (PR-A review S-1) is the caller's school scope: the precheck
   * refuses another school's ids with 404 and every provider query stays inside
   * it. Required, so a caller cannot omit it and widen the scope by default.
   */
  async generateStatutory(
    tenantId: string,
    actorId: string,
    roles: Parameters<typeof canAccessStatutoryReport>[0],
    schools: StatutorySchoolScope,
    input: { reportKey?: string; format: string; filters?: Record<string, unknown> },
    options: { idempotencyKey?: string } = {},
  ): Promise<GenerateResult> {
    const reportKey = input.reportKey;
    if (!isStatutoryReportKey(reportKey)) {
      throw new ValidationError('Unknown statutory report key', [
        { field: 'reportKey', rule: 'enum', message: 'Must be a statutory report' },
      ]);
    }
    const def = getStatutoryDefinition(reportKey);
    const format = input.format.trim().toLowerCase() as CatalogueReportFormat;
    if (!def.formats.includes(format)) {
      throw new ValidationError('Unsupported format for this statutory report', [
        { field: 'format', rule: 'enum', message: `Must be one of ${def.formats.join(', ')}` },
      ]);
    }
    if (!canAccessStatutoryReport(roles, reportKey)) {
      throw new ForbiddenError('Your role is not entitled to this statutory report');
    }
    const filters = input.filters ?? {};
    def.validate(filters);
    return this.persistRun(
      tenantId,
      actorId,
      {
        reportKey,
        format,
        filters,
        source: 'manual',
        scheduleId: null,
        idempotencyKey: options.idempotencyKey,
        downloadPath: statutoryDownloadPath,
        beforeInsert: () =>
          withStatutoryClient(tenantId, reportKey, (client) =>
            def.precheck(client, tenantId, filters, schools),
          ),
      },
      async () => {
        const timeZone = await this.timeZone(tenantId);
        const output = await withStatutoryClient(tenantId, reportKey, (client) =>
          def.load(client, tenantId, filters, { timeZone, schools }),
        );
        for (const sheet of output.sheets) assertRowCap(sheet.table.rows.length);
        return generateStatutoryBytes(def, format, output);
      },
    );
  }

  /**
   * PRC-L144 run lifecycle shared by catalogue and statutory generation:
   * Idempotency-Key replay, the 'running' run row, the bytes, the blob, the
   * artifact + completed run in one commit, and a fresh signed token. A failure
   * after the run row exists marks the run failed.
   */
  private async persistRun(
    tenantId: string,
    actorId: string,
    spec: {
      reportKey: StoredReportKey;
      format: CatalogueReportFormat;
      filters: Record<string, unknown>;
      source: 'manual' | 'schedule';
      scheduleId: string | null;
      idempotencyKey?: string;
      downloadPath: (artifactId: string) => string;
      /** Runs after the replay lookup and before the run row is written. */
      beforeInsert?: () => Promise<void>;
    },
    produce: () => Promise<Buffer>,
  ): Promise<GenerateResult> {
    const { reportKey, format, source, idempotencyKey } = spec;
    const requestHash = sha256Hex(
      Buffer.from(canonicalJson({ reportKey, format, filters: spec.filters }), 'utf8'),
    );
    if (idempotencyKey) {
      const earlier = await this.store.findRunByIdempotencyKey(tenantId, actorId, idempotencyKey);
      if (earlier) {
        return this.replayRun(tenantId, actorId, earlier, requestHash, spec.downloadPath);
      }
    }
    if (spec.beforeInsert) await spec.beforeInsert();
    const runId = randomUUID();
    const artifactId = randomUUID();
    const now = new Date();
    try {
      await this.store.insertRun({
        id: runId,
        tenantId,
        scheduleId: spec.scheduleId,
        artifactId: null,
        reportKey,
        format,
        source,
        status: 'running',
        sha256: null,
        objectKey: null,
        sizeBytes: null,
        error: null,
        createdAt: now,
        completedAt: null,
        requestedBy: actorId,
        idempotencyKey: idempotencyKey ?? null,
        requestHash,
      });
    } catch (error) {
      // A concurrent request with the same key won the insert: answer as its retry.
      if (idempotencyKey && error instanceof ReportRunIdempotencyConflictError) {
        const winner = await this.store.findRunByIdempotencyKey(tenantId, actorId, idempotencyKey);
        if (winner) {
          return this.replayRun(tenantId, actorId, winner, requestHash, spec.downloadPath);
        }
      }
      throw error;
    }

    try {
      const bytes = await produce();
      const digest = sha256Hex(bytes);
      const objectKey = `${tenantId}/reports/${artifactId}.${format}`;
      await this.blobs.put(objectKey, bytes, contentTypeFor(format));
      const artifact: ReportArtifactRecord = {
        id: artifactId,
        tenantId,
        reportKey,
        format,
        objectKey,
        sha256: digest,
        sizeBytes: bytes.length,
        requestedBy: actorId,
        createdAt: now,
      };
      // PRC-L144: the artifact row and the completed run commit together. If that
      // commit fails (or the run was reaped meanwhile) the blob is removed, so no
      // artifact row, blob or 'completed' run exists without the others.
      let run: ReportRunRecord | null;
      try {
        run = await this.store.completeRun(tenantId, runId, artifact, {
          artifactId,
          sha256: digest,
          objectKey,
          sizeBytes: bytes.length,
          completedAt: new Date(),
        });
      } catch (commitError) {
        await this.discardBlob(objectKey);
        throw commitError;
      }
      if (!run) {
        await this.discardBlob(objectKey);
        throw new ConflictError('Report run is no longer running; generate the report again');
      }
      const signed = createReportDownloadToken(tenantId, artifactId, actorId);
      return {
        artifact,
        run,
        downloadUrl: `${spec.downloadPath(artifactId)}?token=${signed.token}`,
        downloadToken: signed.token,
        bytes,
      };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      await this.store.updateRun(tenantId, runId, {
        status: 'failed',
        error: message,
        completedAt: new Date(),
      });
      throw error;
    }
  }

  /** PRC-L144: best-effort removal of a blob whose artifact row never committed. */
  private async discardBlob(objectKey: string): Promise<void> {
    try {
      await this.blobs.delete?.(objectKey);
    } catch (error) {
      this.logger?.error('report blob cleanup failed', {
        objectKey,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * PRC-L144: answer an Idempotency-Key retry from the earlier run. A different
   * request under the same key, or a run still in progress, is a 409.
   */
  private async replayRun(
    tenantId: string,
    actorId: string,
    earlier: ReportRunRecord,
    requestHash: string,
    downloadPath: (artifactId: string) => string,
  ): Promise<GenerateResult> {
    if (earlier.requestHash !== requestHash) {
      throw new ConflictError('Idempotency-Key was already used for a different report request');
    }
    if (earlier.status !== 'completed' || !earlier.artifactId) {
      throw new ConflictError('A report generation with this Idempotency-Key is still running');
    }
    const { artifact, bytes } = await this.downloadBytes(tenantId, earlier.artifactId);
    const signed = createReportDownloadToken(tenantId, artifact.id, actorId);
    return {
      artifact,
      run: earlier,
      downloadUrl: `${downloadPath(artifact.id)}?token=${signed.token}`,
      downloadToken: signed.token,
      bytes,
      replayed: true,
    };
  }

  /**
   * PRC-L144: fail runs left 'running' by a crashed process. Called by the
   * cross-tenant scheduler tick; returns how many runs were failed.
   */
  async reapStaleRuns(now = new Date()): Promise<number> {
    return this.store.reapStaleRuns(
      new Date(now.getTime() - REPORT_RUN_STALE_MS),
      REPORT_RUN_STALE_ERROR,
      now,
    );
  }

  async getArtifact(tenantId: string, id: string): Promise<ReportArtifactRecord> {
    const artifact = await this.store.getArtifact(tenantId, id);
    if (!artifact) throw new NotFoundError(`Report artifact '${id}' not found`);
    return artifact;
  }

  /** PRC-L143: batch artifact lookup for run listings (no per-run round trip). */
  async getArtifactsByIds(tenantId: string, ids: string[]): Promise<ReportArtifactRecord[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    return this.store.getArtifactsByIds(tenantId, unique);
  }

  async downloadBytes(
    tenantId: string,
    id: string,
  ): Promise<{
    artifact: ReportArtifactRecord;
    bytes: Buffer;
    contentType: string;
    filename: string;
  }> {
    const artifact = await this.getArtifact(tenantId, id);
    const bytes = await this.blobs.get(artifact.objectKey);
    if (!bytes) throw new NotFoundError(`Report file for artifact '${id}' not found`);
    if (sha256Hex(bytes) !== artifact.sha256) {
      throw new ValidationError('Artifact hash mismatch', [
        { field: 'sha256', rule: 'integrity', message: 'Stored hash does not match file bytes' },
      ]);
    }
    return {
      artifact,
      bytes,
      contentType: contentTypeFor(artifact.format),
      filename: filenameFor(artifact.reportKey, artifact.format),
    };
  }

  async listRuns(tenantId: string, filter?: ReportRunFilter) {
    return this.store.listRuns(tenantId, this.runFilter(filter));
  }

  /** PRC-L143: one page of runs plus the total, filtered (incl. entitlement) in the store. */
  async listRunsPage(
    tenantId: string,
    filter: ReportRunFilter,
    page: { page: number; pageSize: number },
  ) {
    return this.store.listRunsPage(tenantId, this.runFilter(filter), page);
  }

  private runFilter(filter?: ReportRunFilter): ReportRunFilter {
    const fromTemplate = filter?.templateId
      ? resolveReportKey({ templateId: filter.templateId })
      : null;
    const reportKey = filter?.reportKey ?? fromTemplate ?? undefined;
    return {
      reportKey: reportKey,
      scheduleId: filter?.scheduleId,
      ...(filter?.reportKeys ? { reportKeys: filter.reportKeys } : {}),
      ...(filter?.requestedBy ? { requestedBy: filter.requestedBy } : {}),
      ...(filter?.excludeReportKeys ? { excludeReportKeys: filter.excludeReportKeys } : {}),
    };
  }

  async createSchedule(
    tenantId: string,
    actorId: string,
    input: {
      reportKey: string;
      format: string;
      cadence: string;
      hour?: number;
      recipients?: string[];
      enabled?: boolean;
    },
  ): Promise<ReportScheduleRecord> {
    const reportKey = resolveReportKey({ reportKey: input.reportKey, templateId: input.reportKey });
    if (!reportKey) {
      throw new ValidationError('Unknown report key', [
        { field: 'reportKey', rule: 'enum', message: 'Must be a catalogue report' },
      ]);
    }
    const format = input.format.trim().toLowerCase() as CatalogueReportFormat;
    if (format !== 'csv' && format !== 'xlsx' && format !== 'pdf') {
      throw new ValidationError('Unsupported format', [
        { field: 'format', rule: 'enum', message: 'Must be csv, xlsx, or pdf' },
      ]);
    }
    const cadence = input.cadence.trim().toLowerCase() as ScheduleCadence;
    if (cadence !== 'daily' && cadence !== 'weekly' && cadence !== 'monthly') {
      throw new ValidationError('Unsupported cadence', [
        { field: 'cadence', rule: 'enum', message: 'Must be daily, weekly, or monthly' },
      ]);
    }
    // PRC-L341: email format, de-duplication, max items and school-domain allow-list.
    const recipients = normalizeScheduleRecipients(input.recipients, this.recipientPolicy);
    const now = new Date();
    const hour = Number.isFinite(input.hour)
      ? Math.min(23, Math.max(0, Math.trunc(input.hour!)))
      : 6;
    // PRC-L145: local hour and day; a monthly schedule keeps the local day it was created.
    const timeZone = await this.timeZone(tenantId);
    return this.store.insertSchedule({
      id: randomUUID(),
      tenantId,
      reportKey,
      format,
      cadence,
      hour,
      nextRunAt: computeNextRunAt(cadence, now, hour, {
        timeZone,
        anchorDay: localDayOfMonth(now, timeZone),
      }),
      recipients,
      enabled: input.enabled ?? true,
      createdBy: actorId,
      lastRunAt: null,
      createdAt: now,
      updatedAt: now,
    });
  }

  listSchedules(tenantId: string) {
    return this.store.listSchedules(tenantId);
  }

  async setScheduleEnabled(tenantId: string, id: string, enabled: boolean) {
    const existing = await this.store.getSchedule(tenantId, id);
    if (!existing) throw new NotFoundError(`Schedule '${id}' not found`);
    const updated = await this.store.updateSchedule(tenantId, id, { enabled });
    if (!updated) throw new NotFoundError(`Schedule '${id}' not found`);
    return updated;
  }

  async deleteSchedule(tenantId: string, id: string): Promise<void> {
    const deleted = await this.store.deleteSchedule(tenantId, id);
    if (!deleted) throw new NotFoundError(`Schedule '${id}' not found`);
  }

  async dashboard(
    tenantId: string,
    roles: Array<{ roleId?: string; roleName?: string }> | undefined,
    queryRole?: string | null,
    userId?: string | null,
  ): Promise<RoleDashboard> {
    const role = resolveDashboardRole(roles, queryRole);
    try {
      const agg = await loadDashboardAggregates(tenantId, { role, userId: userId ?? null });
      return {
        ...buildRoleDashboard(role, valuesForRole(role, agg)),
        // No pool here means explicit demo mode (otherwise loadDashboardAggregates threw).
        dataStatus: getSharedPgPool() ? 'live' : 'demo',
      };
    } catch (error: unknown) {
      // PRC-M344: never show fabricated numbers — cards stay '—' and are flagged.
      if (error instanceof ReportDataUnavailableError) {
        return { ...buildRoleDashboard(role), dataStatus: 'unavailable' };
      }
      throw error;
    }
  }

  /**
   * HTTP entry: execute the caller tenant's enabled schedules whose
   * next_run_at <= now. PRC-M340: never claims other tenants' schedules; the
   * cross-tenant sweep is reserved for the in-process scheduler tick.
   */
  async runDue(
    tenantId: string,
    now = new Date(),
  ): Promise<{ due: number; completed: number; failed: number }> {
    if (!tenantId) throw new ValidationError('tenantId is required', []);
    return this.tickDueSchedules(now, tenantId);
  }

  async tickDueSchedules(
    now = new Date(),
    tenantId?: string,
  ): Promise<{
    due: number;
    completed: number;
    failed: number;
    delivered: number;
    undelivered: number;
  }> {
    // PRC-L144: the cross-tenant sweep also fails runs stuck in 'running'. A reaper
    // fault is logged and never blocks the schedules.
    if (tenantId === undefined) {
      try {
        const reaped = await this.reapStaleRuns(now);
        if (reaped > 0) this.logger?.info?.('report stale runs reaped', { reaped });
      } catch (error) {
        this.logger?.error('report stale-run reaper failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    // W2-JOB-08: claim (lease) before work so concurrent replicas do not double-run.
    // PRC-M346: bound the batch so the sequential run finishes inside the lease.
    const due = await this.store.claimDueSchedules(
      now,
      REPORT_SCHEDULE_LEASE_MS,
      tenantId,
      REPORT_SCHEDULE_TICK_BATCH,
    );
    let completed = 0;
    let failed = 0;
    let delivered = 0;
    let undelivered = 0;
    for (const schedule of due) {
      try {
        const result = await this.generate(
          schedule.tenantId,
          schedule.createdBy,
          {
            reportKey: schedule.reportKey,
            format: schedule.format,
          },
          { source: 'schedule', scheduleId: schedule.id },
        );
        // W2-JOB-09: deliver download link to configured recipients.
        if (schedule.recipients.length > 0) {
          // PRC-M338: count only deliveries a live channel accepted. An in-memory,
          // no-op or sandbox port reports `not_delivered` and is logged, never counted.
          const outcome = await this.delivery.deliver({
            tenantId: schedule.tenantId,
            scheduleId: schedule.id,
            reportKey: schedule.reportKey,
            recipients: schedule.recipients,
            downloadUrl: result.downloadUrl,
            artifactId: result.artifact.id,
            runId: result.run.id,
          });
          if (outcome && outcome.status === 'delivered') {
            delivered += 1;
          } else {
            undelivered += 1;
            this.logger?.info?.('report schedule recipients not delivered', {
              scheduleId: schedule.id,
              tenantId: schedule.tenantId,
              reportKey: schedule.reportKey,
              recipients: schedule.recipients.length,
              reason: outcome?.reason ?? 'delivery port reported no outcome',
            });
          }
        }
        const timeZone = await this.timeZone(schedule.tenantId);
        await this.store.updateSchedule(schedule.tenantId, schedule.id, {
          lastRunAt: now,
          nextRunAt: computeNextRunAt(schedule.cadence, now, schedule.hour, {
            timeZone,
            anchorDay: localDayOfMonth(schedule.createdAt, timeZone),
          }),
        });
        completed += 1;
      } catch (error) {
        failed += 1;
        // PRC-M346: do not silently swallow — record the failure so an operator
        // can see a schedule is wedged. Still fail closed: retry after backoff
        // without advancing the cadence window.
        this.logger?.error('report schedule run failed', {
          scheduleId: schedule.id,
          tenantId: schedule.tenantId,
          reportKey: schedule.reportKey,
          error: error instanceof Error ? error.message : String(error),
        });
        await this.store.updateSchedule(schedule.tenantId, schedule.id, {
          lastRunAt: now,
          nextRunAt: new Date(now.getTime() + REPORT_SCHEDULE_RETRY_MS),
        });
      }
    }
    return { due: due.length, completed, failed, delivered, undelivered };
  }

  toInsightsRun(result: GenerateResult, requestedBy: string) {
    const entry = runLabel(result.artifact.reportKey);
    return {
      id: result.run.id,
      templateId: entry.id,
      templateName: entry.name,
      generatedAt: result.artifact.createdAt.toISOString(),
      generatedBy: requestedBy,
      format: formatApiLabel(result.artifact.format),
      fileSizeKb: Math.max(1, Math.round(result.artifact.sizeBytes / 1024)),
      status: 'READY' as const,
      downloadUrl: result.downloadUrl,
      artifactId: result.artifact.id,
      sha256: result.artifact.sha256,
      trigger: result.run.source,
    };
  }

  toInsightsRunFromRecords(
    run: ReportRunRecord,
    artifact: ReportArtifactRecord | null,
    requestedBy: string,
    downloadPath: (artifactId: string) => string = catalogueDownloadPath,
  ) {
    const entry = runLabel(run.reportKey);
    return {
      id: run.id,
      templateId: entry.id,
      templateName: entry.name,
      generatedAt: run.createdAt.toISOString(),
      generatedBy: requestedBy,
      format: formatApiLabel(run.format),
      fileSizeKb: artifact ? Math.max(1, Math.round(artifact.sizeBytes / 1024)) : 0,
      status:
        run.status === 'completed'
          ? ('READY' as const)
          : run.status === 'failed'
            ? ('FAILED' as const)
            : run.status === 'running'
              ? ('RUNNING' as const)
              : ('QUEUED' as const),
      downloadUrl: artifact ? downloadPath(artifact.id) : null,
      artifactId: artifact?.id ?? null,
      sha256: artifact?.sha256 ?? run.sha256 ?? null,
      trigger: run.source,
    };
  }
}
