import { randomUUID } from 'node:crypto';

import { NotFoundError, ValidationError } from '@proctira/common';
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
import type {
  ReportArtifactRecord,
  ReportRunFilter,
  ReportRunRecord,
  ReportScheduleRecord,
  ReportStore,
  ScheduleCadence,
} from './report-store.js';
import { InMemoryScheduleDelivery, type ScheduleDeliveryPort } from './schedule-delivery.js';
import {
  normalizeScheduleRecipients,
  readAllowedRecipientDomains,
  type ScheduleRecipientPolicy,
} from './schedule-recipients.js';
import { computeNextRunAt, localDayOfMonth } from './scheduler.js';
import { createReportDownloadToken } from './signed-download.js';

export const REPORT_SCHEDULE_LEASE_MS = 15 * 60_000;
export const REPORT_SCHEDULE_RETRY_MS = 5 * 60_000;
/**
 * PRC-M346: cap how many schedules a single tick leases. Bounds the sequential
 * run so it comfortably finishes inside REPORT_SCHEDULE_LEASE_MS; the remaining
 * due schedules are picked up by the next tick.
 */
export const REPORT_SCHEDULE_TICK_BATCH = 50;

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
    options: { source?: 'manual' | 'schedule'; scheduleId?: string | null } = {},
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

    const source = options.source ?? 'manual';
    const runId = randomUUID();
    const artifactId = randomUUID();
    const now = new Date();
    await this.store.insertRun({
      id: runId,
      tenantId,
      scheduleId: options.scheduleId ?? null,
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
    });

    try {
      const table = await fetchCatalogueTable(tenantId, reportKey, input.filters ?? {});
      // W2-RPT-01: synchronous generate has no streaming — enforce a hard row cap.
      if (table.rows.length > MAX_CATALOGUE_REPORT_ROWS) {
        throw new ValidationError(
          `Report exceeds maximum of ${MAX_CATALOGUE_REPORT_ROWS} rows; narrow filters or export asynchronously`,
          [
            {
              field: 'filters',
              rule: 'max',
              message: `Row count ${table.rows.length} exceeds cap ${MAX_CATALOGUE_REPORT_ROWS}`,
            },
          ],
        );
      }
      const bytes = await generateReportBytes(reportKey, format, table);
      const digest = sha256Hex(bytes);
      const objectKey = `${tenantId}/reports/${artifactId}.${format}`;
      await this.blobs.put(objectKey, bytes, contentTypeFor(format));
      const artifact = await this.store.insertArtifact({
        id: artifactId,
        tenantId,
        reportKey,
        format,
        objectKey,
        sha256: digest,
        sizeBytes: bytes.length,
        requestedBy: actorId,
        createdAt: now,
      });
      const run = await this.store.updateRun(tenantId, runId, {
        status: 'completed',
        artifactId,
        sha256: digest,
        objectKey,
        sizeBytes: bytes.length,
        completedAt: new Date(),
      });
      const signed = createReportDownloadToken(tenantId, artifactId, actorId);
      return {
        artifact,
        run: run!,
        downloadUrl: `/api/v1/reports/artifacts/${artifactId}/download?token=${signed.token}`,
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
    const entry = catalogueEntryFor(result.artifact.reportKey);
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
  ) {
    const entry = catalogueEntryFor(run.reportKey);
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
      downloadUrl: artifact ? `/api/v1/reports/artifacts/${artifact.id}/download` : null,
      artifactId: artifact?.id ?? null,
      sha256: artifact?.sha256 ?? run.sha256 ?? null,
      trigger: run.source,
    };
  }
}
