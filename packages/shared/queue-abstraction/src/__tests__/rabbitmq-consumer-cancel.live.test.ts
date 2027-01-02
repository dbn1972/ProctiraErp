/**
 * PRT-T07-3 live test: the broker cancels the consumer (its queue is deleted
 * out of band), the adapter re-declares the queue and keeps consuming.
 * Runs only when RABBITMQ_LIVE_URL is set, e.g.
 *   RABBITMQ_LIVE_URL=amqp://guest:guest@127.0.0.1:5672
 * Uses its own exchange and queue names and deletes them afterwards.
 */
import { randomUUID } from 'node:crypto';
import amqplib from 'amqplib';
import { describe, it, expect } from 'vitest';
import { RabbitMQAdapter } from '../adapters/rabbitmq-adapter';
import { buildTenantName } from '../types';
import type { QueueMessage } from '../types';

const url = process.env['RABBITMQ_LIVE_URL'];

async function until(pred: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await pred()) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

describe.skipIf(!url)('RabbitMQAdapter broker consumer cancel (PRT-T07-3, live)', () => {
  it('re-registers the consumer after its queue is deleted', async () => {
    const exchange = `prt1217t07.cancel.${Date.now()}`;
    const warns: string[] = [];
    const logger = {
      warn: (_o: Record<string, unknown>, m?: string) => warns.push(m ?? ''),
      error: () => undefined,
    };
    const opts = { url: url!, exchange, deadLetterExchange: `${exchange}.dlx` };
    const runtime = { logger, depthSampleIntervalMs: 0 };
    const worker = new RabbitMQAdapter(opts, runtime);
    const producer = new RabbitMQAdapter(opts, runtime);
    const admin = await amqplib.connect(url!);
    admin.on('error', () => undefined);
    // A failed checkQueue closes its channel, so use a fresh one per call.
    const withChannel = async <T>(fn: (ch: amqplib.Channel) => Promise<T>): Promise<T | null> => {
      const ch = await admin.createChannel();
      ch.on('error', () => undefined);
      try {
        return await fn(ch);
      } catch {
        return null;
      } finally {
        await ch.close().catch(() => undefined);
      }
    };
    await worker.connect();
    await producer.connect();
    const tenantId = randomUUID();
    const type = 'report.generate';
    const topic = buildTenantName(tenantId, type);
    const queue = buildTenantName('workers', `task.${topic}`);
    const got: string[] = [];
    try {
      await worker.consume({ topic }, async (m: QueueMessage) => {
        got.push(m.id);
      });
      const send = (id: string) =>
        producer.dispatch({ id, tenantId, type, payload: {}, timestamp: new Date().toISOString() });
      await send('before');
      expect(await until(() => got.includes('before'), 5000)).toBe(true);

      // Broker-side cancel: deleting the consumed queue sends basic.cancel.
      expect(await withChannel((ch) => ch.deleteQueue(queue))).not.toBeNull();

      // The adapter re-declares the queue and attaches one consumer again.
      expect(
        await until(
          async () => (await withChannel((ch) => ch.checkQueue(queue)))?.consumerCount === 1,
          10_000,
        ),
      ).toBe(true);
      await send('after');
      expect(await until(() => got.includes('after'), 10_000)).toBe(true);
      expect(warns).toContain('rabbitmq consumer cancelled by broker; re-registering');
    } finally {
      await worker.disconnect();
      await producer.disconnect();
      await withChannel((ch) => ch.deleteQueue(queue));
      await withChannel((ch) => ch.deleteQueue(`${exchange}.dlx.dlq`));
      await withChannel((ch) => ch.deleteExchange(exchange));
      await withChannel((ch) => ch.deleteExchange(`${exchange}.dlx`));
      await admin.close().catch(() => undefined);
    }
  }, 60_000);
});
