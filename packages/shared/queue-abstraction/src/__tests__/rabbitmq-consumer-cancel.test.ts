/**
 * PRT-T07-3: a broker-side consumer cancel (queue deleted or re-declared by an
 * operator or a policy, node drain) makes amqplib call the consume callback
 * with `null`. The adapter used to return silently, so the consumer was gone
 * for good while the channel stayed open: no log line, no reconnect, and the
 * queue backed up until the pod was restarted.
 *
 * Fake amqplib confirm channel, no broker required.
 */
import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { QueueMessage } from '../types';

type OnMessage = (msg: unknown) => void;

class FakeChannel extends EventEmitter {
  consumeCalls: string[] = [];
  consumers = new Map<string, OnMessage>();
  assertedQueues: string[] = [];
  /** When set, the next consume() call rejects (re-registration failure). */
  failNextConsume = false;
  prefetch = vi.fn(async () => undefined);
  assertExchange = vi.fn(async () => undefined);
  checkExchange = vi.fn(async () => undefined);
  checkQueue = vi.fn(async () => ({ messageCount: 0 }));
  close = vi.fn(async () => undefined);
  ack = vi.fn();
  nack = vi.fn();
  async assertQueue(name: string) {
    this.assertedQueues.push(name);
    return { queue: name };
  }
  async bindQueue() {
    return undefined;
  }
  async consume(queue: string, onMessage: OnMessage) {
    this.consumeCalls.push(queue);
    if (this.failNextConsume) {
      this.failNextConsume = false;
      throw new Error('NOT_FOUND - no queue');
    }
    this.consumers.set(queue, onMessage);
    return { consumerTag: `${queue}#${this.consumeCalls.length}` };
  }
  /** Broker-side basic.cancel: amqplib delivers `null` to the consumer. */
  cancel(queue: string) {
    const onMessage = this.consumers.get(queue);
    if (!onMessage) throw new Error(`no consumer on ${queue}`);
    this.consumers.delete(queue);
    onMessage(null);
  }
  deliver(queue: string, body: QueueMessage) {
    const onMessage = this.consumers.get(queue);
    if (!onMessage) throw new Error(`no consumer on ${queue}`);
    onMessage({
      content: Buffer.from(JSON.stringify(body)),
      fields: { routingKey: `tenant.${body.tenantId}.${body.type}`, exchange: 'proctira' },
      properties: { messageId: body.id, headers: {} },
    });
  }
}

let channels: FakeChannel[] = [];
const connect = vi.fn(async () => {
  const channel = new FakeChannel();
  channels.push(channel);
  return {
    createConfirmChannel: vi.fn(async () => channel),
    close: vi.fn(async () => undefined),
    on: vi.fn(),
  };
});
vi.mock('amqplib', () => ({ default: { connect: (...args: unknown[]) => connect(...args) } }));

const { RabbitMQAdapter } = await import('../adapters/rabbitmq-adapter');

const TOPIC = 'tenant.*.report-card.generate';
const QUEUE = `tenant.report-card-workers.task.${TOPIC}`;

function message(): QueueMessage {
  return {
    id: 'm-1',
    type: 'report-card.generate',
    tenantId: 't1',
    payload: { termId: 'x' },
    timestamp: new Date().toISOString(),
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

async function waitFor(check: () => boolean, ms = 1000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('RabbitMQAdapter broker consumer cancel (PRT-T07-3)', () => {
  beforeEach(() => {
    channels = [];
    connect.mockClear();
  });

  function adapter() {
    const logger = { warn: vi.fn(), error: vi.fn() };
    const a = new RabbitMQAdapter(
      { url: 'amqp://fake', exchange: 'proctira', clientId: 'svc' },
      { logger, depthSampleIntervalMs: 0, reconnect: { initialDelayMs: 1, maxDelayMs: 5 } },
    );
    return { a, logger };
  }

  it('logs the cancel with the queue name and re-registers the consumer', async () => {
    const { a, logger } = adapter();
    await a.connect();
    const handler = vi.fn(async () => undefined);
    await a.consume({ topic: TOPIC, groupId: 'report-card-workers' }, handler);
    const ch = channels[0]!;
    expect(ch.consumeCalls).toEqual([QUEUE]);

    ch.cancel(QUEUE);
    await waitFor(() => ch.consumeCalls.length === 2);

    expect(logger.warn).toHaveBeenCalledWith(
      { queue: QUEUE },
      'rabbitmq consumer cancelled by broker; re-registering',
    );
    // Queue re-declared before consuming again, so a deleted queue comes back.
    expect(ch.assertedQueues.filter((q) => q === QUEUE)).toHaveLength(2);
    ch.deliver(QUEUE, message());
    await waitFor(() => handler.mock.calls.length === 1);
    expect(ch.ack).toHaveBeenCalledTimes(1);
    await a.disconnect();
  });

  it('falls back to a full reconnect when re-registration fails', async () => {
    const { a, logger } = adapter();
    await a.connect();
    const handler = vi.fn(async () => undefined);
    await a.consume({ topic: TOPIC, groupId: 'report-card-workers' }, handler);
    const first = channels[0]!;
    first.failNextConsume = true;

    first.cancel(QUEUE);
    await waitFor(() => channels.length === 2 && channels[1]!.consumers.has(QUEUE));

    expect(logger.error).toHaveBeenCalledWith(
      { queue: QUEUE, err: 'NOT_FOUND - no queue' },
      'rabbitmq consumer re-register failed; reconnecting',
    );
    expect(connect).toHaveBeenCalledTimes(2);
    expect(a.reconnectCount).toBe(1);
    channels[1]!.deliver(QUEUE, message());
    await waitFor(() => handler.mock.calls.length === 1);
    await a.disconnect();
  });

  it('does not re-register after disconnect()', async () => {
    const { a, logger } = adapter();
    await a.connect();
    await a.consume({ topic: TOPIC, groupId: 'report-card-workers' }, vi.fn());
    const ch = channels[0]!;
    const onMessage = ch.consumers.get(QUEUE)!;
    await a.disconnect();

    onMessage(null);
    await flush();

    expect(ch.consumeCalls).toEqual([QUEUE]);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(connect).toHaveBeenCalledTimes(1);
  });
});
