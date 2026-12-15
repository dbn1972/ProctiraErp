/**
 * PRC-M612: RabbitMQ task retry/delay in @proctira/events.
 *  - publishes are broker-confirmed (a nack rejects the publish);
 *  - a delayed task goes to a TTL bucket queue that dead-letters back to the
 *    main exchange, never to the work queue with `expiration`;
 *  - a retry copy is confirmed before the original delivery is acked, and a
 *    failed republish requeues the original;
 *  - handler errors reach `onError`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskMessage } from '../types';

type PublishCb = (err: unknown) => void;

const mocks = vi.hoisted(() => {
  const state = { publishError: null as unknown, events: [] as string[] };
  const channel = {
    assertExchange: vi.fn().mockResolvedValue(undefined),
    assertQueue: vi.fn().mockResolvedValue({ queue: 'q' }),
    bindQueue: vi.fn().mockResolvedValue(undefined),
    publish: vi.fn(
      (_ex: string, _rk: string, _content: Buffer, _opts: unknown, cb?: PublishCb): boolean => {
        state.events.push('publish');
        if (cb) {
          setTimeout(() => {
            state.events.push(state.publishError ? 'publish-nacked' : 'publish-confirmed');
            cb(state.publishError);
          }, 0);
        }
        return true;
      },
    ),
    consume: vi.fn().mockResolvedValue({ consumerTag: 'tag-1' }),
    ack: vi.fn(() => state.events.push('ack')),
    nack: vi.fn((_m: unknown, _all: boolean, requeue: boolean) =>
      state.events.push(requeue ? 'nack-requeue' : 'nack-dlq'),
    ),
    cancel: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    prefetch: vi.fn().mockResolvedValue(undefined),
    once: vi.fn(),
  };
  const connection = {
    createChannel: vi.fn().mockResolvedValue(channel),
    createConfirmChannel: vi.fn().mockResolvedValue(channel),
    close: vi.fn().mockResolvedValue(undefined),
  };
  return { state, channel, connection };
});

vi.mock('amqplib', () => ({
  default: { connect: vi.fn().mockResolvedValue(mocks.connection) },
}));

import { RabbitMQPublisher } from '../rabbitmq/publisher';
import { RabbitMQSubscriber } from '../rabbitmq/subscriber';

const EXCHANGE = 'proctira.tasks';
const task = (over: Partial<TaskMessage['options']> = {}): TaskMessage => ({
  id: 'task-001',
  tenantId: 'tenant-001',
  type: 'report.generate',
  payload: { reportId: 'rpt-1' },
  options: { priority: 5, delay: 0, maxRetries: 3, retryCount: 0, ...over },
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.state.publishError = null;
  mocks.state.events = [];
});

describe('PRC-M612 publisher', () => {
  it('uses a confirm channel and rejects when the broker nacks', async () => {
    const publisher = new RabbitMQPublisher({ url: 'amqp://x', exchange: EXCHANGE });
    await publisher.connect();
    expect(mocks.connection.createConfirmChannel).toHaveBeenCalled();
    mocks.state.publishError = new Error('nack');
    await expect(publisher.publish(task())).rejects.toThrow(/nacked/);
  });

  it('resolves only after the broker confirms', async () => {
    const publisher = new RabbitMQPublisher({ url: 'amqp://x', exchange: EXCHANGE });
    await publisher.connect();
    await publisher.publish(task());
    expect(mocks.state.events).toEqual(['publish', 'publish-confirmed']);
  });

  it('routes a delayed task through a TTL bucket that dead-letters to the main exchange', async () => {
    const publisher = new RabbitMQPublisher({ url: 'amqp://x', exchange: EXCHANGE });
    await publisher.connect();
    await publisher.publish(task({ delay: 5000 }));

    expect(mocks.channel.assertQueue).toHaveBeenCalledWith(
      `${EXCHANGE}.task-delay.5000ms`,
      expect.objectContaining({
        arguments: { 'x-message-ttl': 5000, 'x-dead-letter-exchange': EXCHANGE },
      }),
    );
    const [exchange, routingKey, , opts] = mocks.channel.publish.mock.calls[0]!;
    expect(exchange).toBe(`${EXCHANGE}.task-delay`);
    expect(routingKey).toBe('tenant.tenant-001.report.generate');
    const publishOpts = opts as { expiration?: string; headers: Record<string, unknown> };
    // `expiration` on the work queue drops or dead-letters the task instead of delaying it.
    expect(publishOpts.expiration).toBeUndefined();
    expect(publishOpts.headers['x-delay-bucket']).toBe('5000');
  });
});

describe('PRC-M612 subscriber retry', () => {
  async function subscribeFailing(onError?: (r: unknown) => void) {
    let deliver: ((msg: unknown) => void) | undefined;
    mocks.channel.consume.mockImplementation(async (_q: string, cb: (msg: unknown) => void) => {
      deliver = cb;
      return { consumerTag: 'tag-1' };
    });
    const subscriber = new RabbitMQSubscriber({ url: 'amqp://x', exchange: EXCHANGE });
    await subscriber.connect();
    await subscriber.subscribe({
      tenantId: 'tenant-001',
      queueName: 'reports',
      routingPattern: 'report.*',
      handler: async () => {
        throw new Error('handler failed');
      },
      onError: onError as never,
    });
    return (t: TaskMessage) => {
      const msg = {
        content: Buffer.from(JSON.stringify(t)),
        fields: { routingKey: 'tenant.tenant-001.report.generate' },
        properties: { headers: {} },
      };
      deliver!(msg);
      return msg;
    };
  }

  it('acks the original only after the delayed retry copy is confirmed', async () => {
    const deliver = await subscribeFailing();
    deliver(task({ retryCount: 1 }));
    await vi.waitFor(() => expect(mocks.channel.ack).toHaveBeenCalled());
    expect(mocks.state.events).toEqual(['publish', 'publish-confirmed', 'ack']);

    const [exchange, , content, opts] = mocks.channel.publish.mock.calls[0]!;
    expect(exchange).toBe(`${EXCHANGE}.task-delay`);
    expect((opts as { expiration?: string }).expiration).toBeUndefined();
    const retried = JSON.parse((content as Buffer).toString()) as TaskMessage;
    expect(retried.options.retryCount).toBe(2);
    expect(retried.options.delay).toBe(4000);
  });

  it('requeues the original when the retry copy is not confirmed', async () => {
    mocks.state.publishError = new Error('nack');
    const deliver = await subscribeFailing();
    const msg = deliver(task({ retryCount: 0 }));
    await vi.waitFor(() => expect(mocks.channel.nack).toHaveBeenCalled());
    expect(mocks.channel.nack).toHaveBeenCalledWith(msg, false, true);
    expect(mocks.channel.ack).not.toHaveBeenCalled();
  });

  it('reports the handler error and its disposition', async () => {
    const reports: Array<{ error: unknown; disposition: string }> = [];
    const deliver = await subscribeFailing((r) => reports.push(r as (typeof reports)[number]));
    deliver(task({ retryCount: 3 }));
    await vi.waitFor(() => expect(reports).toHaveLength(1));
    expect(reports[0]!.disposition).toBe('dead-letter');
    expect((reports[0]!.error as Error).message).toBe('handler failed');
  });
});
