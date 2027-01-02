/**
 * Report-card generation consumer helper (W2-JOB-02).
 *
 * Consumes `tenant.*.report-card.generate` jobs and calls
 * ReportCardService.processReportCardJob. Survives process restart when the
 * queue backend retains unacked messages (RabbitMQ) or a shared durable store
 * (InMemoryDurableQueueAdapter for proofs). Ack happens only after the handler
 * succeeds (autoAck: false).
 */
import type { QueueAdapter, QueueMessage } from '@proctira/queue-abstraction';
import { REPORT_CARD_CONSUME_TOPIC, REPORT_CARD_JOB_TYPE } from '@proctira/queue-abstraction';

import type { ReportCardGenerateJobPayload } from './queue-report-card-publisher.js';

export interface ReportCardWorkerLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

export interface ReportCardJobProcessor {
  processReportCardJob(
    tenantId: string,
    jobId: string,
    options?: { rethrowRetryable?: boolean },
  ): Promise<unknown>;
  /** Re-dispatch orphaned DB rows left by create→publish dual-write crashes. */
  reclaimQueuedJobs?(tenantId: string): Promise<number>;
  /** PRC-H039: cross-tenant boot reclaim. */
  reclaimQueuedJobsAllTenants?(): Promise<{
    tenants: number;
    reclaimed: number;
    failedTenants: string[];
  }>;
  /** PRT-T01-6: re-dispatch `processing` jobs abandoned past the stale window. */
  reclaimStaleProcessingJobsAllTenants?(): Promise<{
    tenants: number;
    reclaimed: number;
    failedTenants: string[];
  }>;
}

export interface ReportCardWorkerOptions {
  queue: QueueAdapter;
  processor: ReportCardJobProcessor;
  /** Optional tenant to reclaim orphaned queued jobs on start. */
  reclaimTenantId?: string;
  /** PRC-H039: reclaim queued jobs for every tenant after the consumer binds. */
  reclaimAllTenants?: boolean;
  /**
   * PRT-T01-6: run the stale-`processing` sweep once after the consumer binds
   * and then every this many ms (0 or unset: no sweep).
   */
  staleSweepIntervalMs?: number;
  topic?: string;
  groupId?: string;
  logger?: ReportCardWorkerLogger;
}

export interface ReportCardWorker {
  start(): Promise<void>;
  stop(): Promise<void>;
  readonly running: boolean;
}

function isReportCardPayload(payload: unknown): payload is ReportCardGenerateJobPayload {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    typeof (payload as ReportCardGenerateJobPayload).jobId === 'string'
  );
}

/** PRT-T01-6: default interval of the stale-`processing` sweep (5 minutes). */
export const DEFAULT_STALE_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

/**
 * PRT-T01-6: `REPORT_CARD_STALE_SWEEP_MS` (a positive integer; `0` disables),
 * else {@link DEFAULT_STALE_SWEEP_INTERVAL_MS}.
 */
export function resolveReportCardStaleSweepMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env['REPORT_CARD_STALE_SWEEP_MS']?.trim();
  if (raw === undefined || !/^\d+$/.test(raw)) return DEFAULT_STALE_SWEEP_INTERVAL_MS;
  return Number.parseInt(raw, 10);
}

export function createReportCardWorker(options: ReportCardWorkerOptions): ReportCardWorker {
  let running = false;
  let sweepTimer: ReturnType<typeof setInterval> | null = null;
  let sweeping = false;
  const sweepStale = async (): Promise<void> => {
    const processor = options.processor;
    if (!processor.reclaimStaleProcessingJobsAllTenants || sweeping) return;
    sweeping = true;
    try {
      const r = await processor.reclaimStaleProcessingJobsAllTenants();
      if (r.reclaimed > 0 || r.failedTenants.length > 0) {
        options.logger?.info({ ...r }, 'report-card worker stale-processing sweep');
      }
    } catch (err) {
      options.logger?.error(
        { err: err instanceof Error ? err.message : String(err) },
        'report-card worker stale-processing sweep failed',
      );
    } finally {
      sweeping = false;
    }
  };

  return {
    get running() {
      return running;
    },
    async start() {
      if (running) return;
      const topic = options.topic ?? REPORT_CARD_CONSUME_TOPIC;
      if (!options.queue.isConnected()) {
        await options.queue.connect();
      }

      if (options.reclaimTenantId && options.processor.reclaimQueuedJobs) {
        const n = await options.processor.reclaimQueuedJobs(options.reclaimTenantId);
        options.logger?.info(
          { tenantId: options.reclaimTenantId, reclaimed: n },
          'report-card worker reclaimed queued jobs',
        );
      }

      await options.queue.consume(
        {
          topic,
          groupId: options.groupId ?? 'report-card-workers',
          autoAck: false,
        },
        async (message: QueueMessage) => {
          if (message.type !== REPORT_CARD_JOB_TYPE && !isReportCardPayload(message.payload)) {
            options.logger?.error(
              { type: message.type, id: message.id },
              'report-card worker ignored unexpected message',
            );
            return;
          }
          if (!isReportCardPayload(message.payload)) {
            throw new Error(`Invalid report-card payload on message ${message.id}`);
          }
          const { jobId } = message.payload;
          options.logger?.info(
            { tenantId: message.tenantId, jobId, messageId: message.id },
            'report-card worker processing job',
          );
          // PRC-M165: transient failures throw so the queue retries / dead-letters.
          await options.processor.processReportCardJob(message.tenantId, jobId, {
            rethrowRetryable: true,
          });
          options.logger?.info(
            { tenantId: message.tenantId, jobId },
            'report-card worker completed job',
          );
        },
      );
      running = true;
      options.logger?.info({ topic }, 'report-card worker started');
      // PRC-H039: after the queue is bound, re-dispatch rows stranded in
      // `queued` (publish crash / no consumer in an earlier boot).
      if (options.reclaimAllTenants && options.processor.reclaimQueuedJobsAllTenants) {
        try {
          const r = await options.processor.reclaimQueuedJobsAllTenants();
          options.logger?.info({ ...r }, 'report-card worker boot reclaim complete');
        } catch (err) {
          options.logger?.error(
            { err: err instanceof Error ? err.message : String(err) },
            'report-card worker boot reclaim failed',
          );
        }
      }
      const interval = options.staleSweepIntervalMs ?? 0;
      if (interval > 0 && options.processor.reclaimStaleProcessingJobsAllTenants) {
        await sweepStale();
        sweepTimer = setInterval(() => void sweepStale(), interval);
        sweepTimer.unref?.();
      }
    },
    async stop() {
      if (!running) return;
      if (sweepTimer) {
        clearInterval(sweepTimer);
        sweepTimer = null;
      }
      await options.queue.disconnect();
      running = false;
      options.logger?.info({}, 'report-card worker stopped');
    },
  };
}
