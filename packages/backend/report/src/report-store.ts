import type { CatalogueReportFormat, CatalogueReportKey } from './catalogue.js';
import type { StatutoryReportKey } from './statutory/types.js';

/**
 * Statutory program PR-A: runs and artifacts also hold statutory report keys
 * (statutory/registry.ts). Schedules stay catalogue-only.
 */
export type StoredReportKey = CatalogueReportKey | StatutoryReportKey;

export type ScheduleCadence = 'daily' | 'weekly' | 'monthly';
export type RunSource = 'manual' | 'schedule';
export type RunStatus = 'queued' | 'running' | 'completed' | 'failed';

export interface ReportArtifactRecord {
  id: string;
  tenantId: string;
  reportKey: StoredReportKey;
  format: CatalogueReportFormat;
  objectKey: string;
  sha256: string;
  sizeBytes: number;
  requestedBy: string;
  createdAt: Date;
}

export interface ReportScheduleRecord {
  id: string;
  tenantId: string;
  reportKey: CatalogueReportKey;
  format: CatalogueReportFormat;
  cadence: ScheduleCadence;
  hour: number;
  nextRunAt: Date;
  recipients: string[];
  enabled: boolean;
  createdBy: string;
  lastRunAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ReportRunRecord {
  id: string;
  tenantId: string;
  scheduleId: string | null;
  artifactId: string | null;
  reportKey: StoredReportKey;
  format: CatalogueReportFormat;
  source: RunSource;
  status: RunStatus;
  sha256: string | null;
  objectKey: string | null;
  sizeBytes: number | null;
  error: string | null;
  createdAt: Date;
  completedAt: Date | null;
  /** PRC-L144: actor that started the run (Idempotency-Key scope is tenant + actor). */
  requestedBy?: string | null;
  /** PRC-L144: client Idempotency-Key; null when none was sent. */
  idempotencyKey?: string | null;
  /** PRC-L144: sha256 of the canonical generate request. */
  requestHash?: string | null;
}

/** PRC-L144: run fields written together with the artifact when generation completes. */
export type ReportRunCompletion = Pick<
  ReportRunRecord,
  'artifactId' | 'sha256' | 'objectKey' | 'sizeBytes' | 'completedAt'
>;

export interface ReportStore {
  insertArtifact(record: ReportArtifactRecord): Promise<ReportArtifactRecord>;
  getArtifact(tenantId: string, id: string): Promise<ReportArtifactRecord | null>;
  /** PRC-L143: fetch several artifacts in one lookup (missing ids are simply absent). */
  getArtifactsByIds(tenantId: string, ids: string[]): Promise<ReportArtifactRecord[]>;
  listArtifacts(tenantId: string, reportKey?: string): Promise<ReportArtifactRecord[]>;

  insertSchedule(record: ReportScheduleRecord): Promise<ReportScheduleRecord>;
  getSchedule(tenantId: string, id: string): Promise<ReportScheduleRecord | null>;
  listSchedules(tenantId: string): Promise<ReportScheduleRecord[]>;
  updateSchedule(
    tenantId: string,
    id: string,
    patch: Partial<
      Pick<
        ReportScheduleRecord,
        'enabled' | 'nextRunAt' | 'lastRunAt' | 'recipients' | 'cadence' | 'format' | 'hour'
      >
    >,
  ): Promise<ReportScheduleRecord | null>;
  deleteSchedule(tenantId: string, id: string): Promise<boolean>;
  listDueSchedules(now: Date): Promise<ReportScheduleRecord[]>;
  /**
   * W2-JOB-08: atomically claim due schedules by pushing nextRunAt into a lease
   * window so concurrent replicas cannot double-run the same schedule.
   */
  /**
   * Claim due schedules. When `tenantId` is provided only that tenant's
   * schedules are claimed (PRC-M340: HTTP-triggered run-due is tenant-scoped).
   * When `limit` is provided at most that many rows are leased per call
   * (PRC-M346: bound the batch so a lease shorter than the sequential run
   * cannot expire mid-batch and let another replica double-run).
   */
  claimDueSchedules(
    now: Date,
    leaseMs: number,
    tenantId?: string,
    limit?: number,
  ): Promise<ReportScheduleRecord[]>;

  insertRun(record: ReportRunRecord): Promise<ReportRunRecord>;
  updateRun(
    tenantId: string,
    id: string,
    patch: Partial<
      Pick<
        ReportRunRecord,
        'status' | 'artifactId' | 'error' | 'completedAt' | 'sha256' | 'objectKey' | 'sizeBytes'
      >
    >,
  ): Promise<ReportRunRecord | null>;
  /**
   * PRC-L144: insert the artifact row and mark the run completed in ONE transaction.
   * Returns null (and writes nothing) when the run is not 'running' any more.
   */
  completeRun(
    tenantId: string,
    runId: string,
    artifact: ReportArtifactRecord,
    completion: ReportRunCompletion,
  ): Promise<ReportRunRecord | null>;
  /** PRC-L144: the live (not failed) run started by `requestedBy` with this key. */
  findRunByIdempotencyKey(
    tenantId: string,
    requestedBy: string,
    idempotencyKey: string,
  ): Promise<ReportRunRecord | null>;
  /**
   * PRC-L144: mark every run still 'running' that started before `startedBefore`
   * as failed with `error`, across tenants (scheduler sweep). Returns the count.
   */
  reapStaleRuns(startedBefore: Date, error: string, completedAt: Date): Promise<number>;
  listRuns(tenantId: string, filter?: ReportRunFilter): Promise<ReportRunRecord[]>;
  /**
   * PRC-L143: one page of runs (newest first) and the total over the same filter, both
   * computed by the store so `reportKeys` (the PRC-C009 entitlement set) applies before
   * LIMIT and COUNT.
   */
  listRunsPage(
    tenantId: string,
    filter: ReportRunFilter,
    page: { page: number; pageSize: number },
  ): Promise<{ data: ReportRunRecord[]; totalItems: number }>;
}

/** PRC-L144: a live run already holds this (tenant, actor, Idempotency-Key). */
export class ReportRunIdempotencyConflictError extends Error {
  constructor() {
    super('A report run already holds this Idempotency-Key');
    this.name = 'ReportRunIdempotencyConflictError';
  }
}

export interface ReportRunFilter {
  reportKey?: string;
  scheduleId?: string;
  templateId?: string;
  /** Only runs of these report keys; an empty list matches nothing. */
  reportKeys?: readonly string[];
  /** Statutory program PR-A: only runs started by this actor (non-managers see their own). */
  requestedBy?: string;
  /** PR-A review S-1: never runs of these report keys. */
  excludeReportKeys?: readonly string[];
}

export class InMemoryReportStore implements ReportStore {
  private artifacts: ReportArtifactRecord[] = [];
  private schedules: ReportScheduleRecord[] = [];
  private runs: ReportRunRecord[] = [];

  async insertArtifact(record: ReportArtifactRecord): Promise<ReportArtifactRecord> {
    const copy = { ...record };
    this.artifacts.push(copy);
    return { ...copy };
  }

  async getArtifact(tenantId: string, id: string): Promise<ReportArtifactRecord | null> {
    const found = this.artifacts.find((a) => a.id === id && a.tenantId === tenantId);
    return found ? { ...found } : null;
  }

  async getArtifactsByIds(tenantId: string, ids: string[]): Promise<ReportArtifactRecord[]> {
    const wanted = new Set(ids);
    return this.artifacts
      .filter((a) => a.tenantId === tenantId && wanted.has(a.id))
      .map((a) => ({ ...a }));
  }

  async listArtifacts(tenantId: string, reportKey?: string): Promise<ReportArtifactRecord[]> {
    return this.artifacts
      .filter((a) => a.tenantId === tenantId && (!reportKey || a.reportKey === reportKey))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((a) => ({ ...a }));
  }

  async insertSchedule(record: ReportScheduleRecord): Promise<ReportScheduleRecord> {
    const copy = { ...record, recipients: [...record.recipients] };
    this.schedules.push(copy);
    return { ...copy, recipients: [...copy.recipients] };
  }

  async getSchedule(tenantId: string, id: string): Promise<ReportScheduleRecord | null> {
    const found = this.schedules.find((s) => s.id === id && s.tenantId === tenantId);
    return found ? { ...found, recipients: [...found.recipients] } : null;
  }

  async listSchedules(tenantId: string): Promise<ReportScheduleRecord[]> {
    return this.schedules
      .filter((s) => s.tenantId === tenantId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((s) => ({ ...s, recipients: [...s.recipients] }));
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
    const found = this.schedules.find((s) => s.id === id && s.tenantId === tenantId);
    if (!found) return null;
    Object.assign(found, patch, { updatedAt: new Date() });
    if (patch.recipients) found.recipients = [...patch.recipients];
    return { ...found, recipients: [...found.recipients] };
  }

  async deleteSchedule(tenantId: string, id: string): Promise<boolean> {
    const idx = this.schedules.findIndex((s) => s.id === id && s.tenantId === tenantId);
    if (idx < 0) return false;
    this.schedules.splice(idx, 1);
    return true;
  }

  async listDueSchedules(now: Date): Promise<ReportScheduleRecord[]> {
    return this.schedules
      .filter((s) => s.enabled && s.nextRunAt.getTime() <= now.getTime())
      .map((s) => ({ ...s, recipients: [...s.recipients] }));
  }

  async claimDueSchedules(
    now: Date,
    leaseMs: number,
    tenantId?: string,
    limit?: number,
  ): Promise<ReportScheduleRecord[]> {
    const leaseUntil = new Date(now.getTime() + Math.max(1_000, leaseMs));
    const claimed: ReportScheduleRecord[] = [];
    // PRC-M346: lease in nextRunAt order so the oldest-due are taken first, and
    // cap the batch when a limit is supplied.
    const ordered = [...this.schedules].sort(
      (a, b) => a.nextRunAt.getTime() - b.nextRunAt.getTime(),
    );
    for (const s of ordered) {
      if (limit !== undefined && claimed.length >= limit) break;
      if (!s.enabled || s.nextRunAt.getTime() > now.getTime()) continue;
      if (tenantId !== undefined && s.tenantId !== tenantId) continue;
      s.nextRunAt = leaseUntil;
      s.updatedAt = new Date(now.getTime());
      claimed.push({ ...s, recipients: [...s.recipients] });
    }
    return claimed;
  }

  async insertRun(record: ReportRunRecord): Promise<ReportRunRecord> {
    // PRC-L144: same rule as report_runs_idempotency_uidx.
    if (
      record.idempotencyKey &&
      record.requestedBy &&
      (await this.findRunByIdempotencyKey(
        record.tenantId,
        record.requestedBy,
        record.idempotencyKey,
      ))
    ) {
      throw new ReportRunIdempotencyConflictError();
    }
    const copy = { ...record };
    this.runs.push(copy);
    return { ...copy };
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
    const found = this.runs.find((r) => r.id === id && r.tenantId === tenantId);
    if (!found) return null;
    Object.assign(found, patch);
    return { ...found };
  }

  async completeRun(
    tenantId: string,
    runId: string,
    artifact: ReportArtifactRecord,
    completion: ReportRunCompletion,
  ): Promise<ReportRunRecord | null> {
    const found = this.runs.find((r) => r.id === runId && r.tenantId === tenantId);
    if (!found || found.status !== 'running') return null;
    this.artifacts.push({ ...artifact });
    Object.assign(found, completion, { status: 'completed' as const });
    return { ...found };
  }

  async findRunByIdempotencyKey(
    tenantId: string,
    requestedBy: string,
    idempotencyKey: string,
  ): Promise<ReportRunRecord | null> {
    const found = this.runs.find(
      (r) =>
        r.tenantId === tenantId &&
        r.requestedBy === requestedBy &&
        r.idempotencyKey === idempotencyKey &&
        r.status !== 'failed',
    );
    return found ? { ...found } : null;
  }

  async reapStaleRuns(startedBefore: Date, error: string, completedAt: Date): Promise<number> {
    let reaped = 0;
    for (const run of this.runs) {
      if (run.status !== 'running' || run.createdAt.getTime() >= startedBefore.getTime()) continue;
      Object.assign(run, { status: 'failed' as const, error, completedAt });
      reaped += 1;
    }
    return reaped;
  }

  async listRunsPage(
    tenantId: string,
    filter: ReportRunFilter,
    page: { page: number; pageSize: number },
  ): Promise<{ data: ReportRunRecord[]; totalItems: number }> {
    const all = (await this.listRuns(tenantId, filter)).sort(
      (a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1),
    );
    const start = (page.page - 1) * page.pageSize;
    return { data: all.slice(start, start + page.pageSize), totalItems: all.length };
  }

  async listRuns(tenantId: string, filter?: ReportRunFilter): Promise<ReportRunRecord[]> {
    return this.runs
      .filter((r) => {
        if (r.tenantId !== tenantId) return false;
        if (filter?.reportKeys && !filter.reportKeys.includes(r.reportKey)) return false;
        if (filter?.requestedBy && r.requestedBy !== filter.requestedBy) return false;
        if (filter?.excludeReportKeys?.includes(r.reportKey)) return false;
        if (filter?.scheduleId && r.scheduleId !== filter.scheduleId) return false;
        if (filter?.reportKey && r.reportKey !== filter.reportKey) return false;
        if (
          filter?.templateId &&
          r.reportKey !== filter.templateId &&
          r.reportKey !== filter.templateId
        ) {
          // template aliases resolved by caller
          return r.reportKey === filter.templateId;
        }
        return true;
      })
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((r) => ({ ...r }));
  }

  clear(): void {
    this.artifacts = [];
    this.schedules = [];
    this.runs = [];
  }
}
