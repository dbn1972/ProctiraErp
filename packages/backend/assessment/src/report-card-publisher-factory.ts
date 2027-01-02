/**
 * Optional env-driven report-card TaskQueuePublisher (W2-JOB-02).
 * When QUEUE_BACKEND / RABBITMQ_URL is configured, publishes generation jobs
 * onto the durable queue spine. Otherwise returns null (inline processing
 * remains the assessment-plugin default).
 */
import { resolvePgPoolConfig } from '@proctira/database';
import type { QueueAdapter } from '@proctira/queue-abstraction';
import { createQueueAdapter, createQueueAdapterFromEnv } from '@proctira/queue-abstraction';

import { QueueReportCardPublisher } from './queue-report-card-publisher.js';
import type { TaskQueuePublisher } from './report-card-service.js';

export interface ReportCardPublisherHandle {
  publisher: TaskQueuePublisher;
  adapter: QueueAdapter;
  /**
   * PRC-H039: fresh (unconnected) adapter on the same backend for the
   * report-card worker, so worker.stop() does not close the publisher.
   */
  createConsumerAdapter(): QueueAdapter;
  disconnect(): Promise<void>;
}

type Env = Record<string, string | undefined>;

/** PRT-T01-5: default report-card jobs processed at once per consumer. */
export const DEFAULT_REPORT_CARD_WORKER_PREFETCH = 2;

function positiveInt(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return undefined;
  const n = Number.parseInt(raw, 10);
  return n > 0 ? n : undefined;
}

/**
 * PRT-T01-5: how many report-card jobs the in-process consumer runs at once.
 * `REPORT_CARD_WORKER_PREFETCH` (default 2), capped at half of the gateway pg
 * pool (`PG_POOL_MAX`, default {@link PG_POOL_DEFAULTS}.max) and at least 1, so
 * slow jobs can never hold every connection the API requests need. The generic
 * `RABBITMQ_PREFETCH` does not apply to this consumer.
 */
export function resolveReportCardWorkerPrefetch(env: Env = process.env): number {
  const requested =
    positiveInt(env['REPORT_CARD_WORKER_PREFETCH']) ?? DEFAULT_REPORT_CARD_WORKER_PREFETCH;
  const poolMax = resolvePgPoolConfig(env).max;
  return Math.max(1, Math.min(requested, Math.floor(poolMax / 2)));
}

function buildAdapterFromEnv(env: Env, prefetchCount?: number): QueueAdapter {
  const backend = env['QUEUE_BACKEND'];
  if (backend) {
    return createQueueAdapterFromEnv(prefetchCount === undefined ? {} : { prefetchCount });
  }
  return createQueueAdapter({
    backend: 'rabbitmq',
    rabbitmq: {
      url: env['RABBITMQ_URL']!,
      exchange: env['RABBITMQ_EXCHANGE'] ?? 'proctira.events',
      exchangeType: 'topic',
      deadLetterExchange: env['RABBITMQ_DLX'] ?? 'dlx',
      durable: true,
      ...(prefetchCount === undefined ? {} : { prefetchCount }),
    },
  });
}

/** PRT-T01-5: the report-card consumer adapter, with its bounded prefetch. */
export function buildReportCardConsumerAdapter(env: Env = process.env): QueueAdapter {
  return buildAdapterFromEnv(env, resolveReportCardWorkerPrefetch(env));
}

/**
 * Build a durable report-card publisher from environment, or `null` when
 * queue backends are not configured (dev / unit-test default).
 */
export async function createReportCardPublisherFromEnv(): Promise<ReportCardPublisherHandle | null> {
  const backend = process.env['QUEUE_BACKEND'];
  const rabbitUrl = process.env['RABBITMQ_URL'];

  if (!backend && !rabbitUrl) {
    return null;
  }

  const adapter = buildAdapterFromEnv(process.env);
  await adapter.connect();
  return {
    publisher: new QueueReportCardPublisher(adapter),
    adapter,
    createConsumerAdapter: () => buildReportCardConsumerAdapter(process.env),
    disconnect: () => adapter.disconnect(),
  };
}
