/**
 * PRT-T01-5 — the in-process report-card consumer must not be able to hold the
 * whole gateway pg pool. With the adapter default prefetch 10 and
 * PG_POOL_MAX=10 (values-production.yaml), ten slow jobs took every connection
 * and login, portal and fees answered 500/503 (T1 `rcwave`, 928 pool timeouts).
 */
import { describe, expect, it, vi } from 'vitest';
import {
  buildReportCardConsumerAdapter,
  resolveReportCardWorkerPrefetch,
} from './report-card-publisher-factory.js';
function prefetchOf(adapter: unknown): number | undefined {
  return (adapter as { config?: { prefetchCount?: number } }).config?.prefetchCount;
}
describe('PRT-T01-5 report-card consumer concurrency stays below the pg pool', () => {
  it('defaults to 2 concurrent jobs', () => {
    expect(resolveReportCardWorkerPrefetch({})).toBe(2);
    expect(resolveReportCardWorkerPrefetch({ PG_POOL_MAX: '10' })).toBe(2);
  });
  it('honours REPORT_CARD_WORKER_PREFETCH but always leaves pool connections for requests', () => {
    expect(resolveReportCardWorkerPrefetch({ REPORT_CARD_WORKER_PREFETCH: '4' })).toBe(4);
    expect(
      resolveReportCardWorkerPrefetch({ REPORT_CARD_WORKER_PREFETCH: '50', PG_POOL_MAX: '10' }),
    ).toBe(5);
    expect(
      resolveReportCardWorkerPrefetch({ REPORT_CARD_WORKER_PREFETCH: '9', PG_POOL_MAX: '2' }),
    ).toBe(1);
    expect(resolveReportCardWorkerPrefetch({ REPORT_CARD_WORKER_PREFETCH: '0' })).toBe(2);
    expect(resolveReportCardWorkerPrefetch({ REPORT_CARD_WORKER_PREFETCH: 'x' })).toBe(2);
  });
  it('the consumer adapter (RABBITMQ_URL only, as the gateway chart sets it) uses that prefetch', () => {
    const env = { RABBITMQ_URL: 'amqp://127.0.0.1:1', PG_POOL_MAX: '10' };
    expect(prefetchOf(buildReportCardConsumerAdapter(env))).toBe(2);
    expect(prefetchOf(buildReportCardConsumerAdapter({ ...env, RABBITMQ_PREFETCH: '10' }))).toBe(2);
  });
  it('the consumer adapter on QUEUE_BACKEND=rabbitmq also uses that prefetch', () => {
    const env = {
      QUEUE_BACKEND: 'rabbitmq',
      RABBITMQ_URL: 'amqp://127.0.0.1:1',
      RABBITMQ_EXCHANGE: 'proctira.events',
      RABBITMQ_PREFETCH: '10',
      PG_POOL_MAX: '10',
    };
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    try {
      expect(prefetchOf(buildReportCardConsumerAdapter(process.env))).toBe(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
