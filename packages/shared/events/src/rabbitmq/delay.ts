/**
 * PRC-M612: delayed delivery and confirmed publishes for the task queues.
 *
 * Plain RabbitMQ has no `x-delay` support (that needs the delayed-message
 * plugin) and `expiration` on a work-queue message does not delay it: the
 * broker drops it, or dead-letters it into the DLQ, once the TTL passes.
 * A delayed task therefore goes to a per-delay TTL bucket queue, bound on a
 * headers exchange by `x-delay-bucket`, that dead-letters back to the main
 * exchange with the original routing key when the TTL expires.
 *
 * The names differ from `@proctira/queue-abstraction` (`<exchange>.delay.v2`)
 * so the two topologies never collide on one broker.
 */
import type { ConfirmChannel, Options } from 'amqplib';

/** Header that routes a delayed publish to its TTL bucket queue. */
export const TASK_DELAY_BUCKET_HEADER = 'x-delay-bucket';

/** Longest supported delay (7 days; the RabbitMQ TTL ceiling is 2^32-1 ms). */
export const MAX_TASK_DELAY_MS = 7 * 24 * 60 * 60 * 1000;

/** Headers exchange that fans delayed task publishes into per-delay TTL queues. */
export function taskDelayExchangeName(exchange: string): string {
  return `${exchange}.task-delay`;
}

/** TTL bucket queue for one delay value. */
export function taskDelayBucketQueueName(exchange: string, delayMs: number): string {
  return `${exchange}.task-delay.${delayMs}ms`;
}

/** Whole milliseconds in [0, MAX_TASK_DELAY_MS]; anything else is rejected. */
export function normaliseTaskDelay(raw: number | undefined): number {
  if (raw === undefined || raw === null || !Number.isFinite(raw) || raw <= 0) return 0;
  const delay = Math.floor(raw);
  if (delay > MAX_TASK_DELAY_MS) {
    throw new Error(`RabbitMQ task delay supports at most ${MAX_TASK_DELAY_MS}ms`);
  }
  return delay;
}

/**
 * Declare the bucket queue for `delayMs` (idempotent). No `x-expires`: an
 * expiring bucket would delete messages still waiting in it.
 */
export async function assertTaskDelayBucket(
  channel: ConfirmChannel,
  exchange: string,
  delayMs: number,
  durable: boolean,
): Promise<string> {
  const delayExchange = taskDelayExchangeName(exchange);
  await channel.assertExchange(delayExchange, 'headers', { durable });
  const bucket = taskDelayBucketQueueName(exchange, delayMs);
  await channel.assertQueue(bucket, {
    durable,
    arguments: {
      'x-message-ttl': delayMs,
      // No dead-letter routing key: the message keeps its original routing key.
      'x-dead-letter-exchange': exchange,
    },
  });
  await channel.bindQueue(bucket, delayExchange, '', {
    'x-match': 'all',
    [TASK_DELAY_BUCKET_HEADER]: String(delayMs),
  });
  return delayExchange;
}

/**
 * Publish and resolve only after the broker confirms the message. A broker
 * nack or a closed channel rejects, so the caller never treats an unsent task
 * as sent.
 */
export async function publishConfirmed(
  channel: ConfirmChannel,
  exchange: string,
  routingKey: string,
  content: Buffer,
  options: Options.Publish,
): Promise<void> {
  let written = true;
  await new Promise<void>((resolve, reject) => {
    try {
      written = channel.publish(exchange, routingKey, content, options, (err: unknown) => {
        if (err) {
          reject(new Error(`RabbitMQ publish nacked: ${String(err)}`));
        } else {
          resolve();
        }
      });
    } catch (err: unknown) {
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
  if (!written) {
    await new Promise<void>((resolve) => channel.once('drain', () => resolve()));
  }
}

/**
 * Publish a task, through its delay bucket when `delayMs` > 0. Returns once
 * the broker has confirmed it.
 */
export async function publishTask(
  channel: ConfirmChannel,
  config: { exchange: string; durable: boolean },
  routingKey: string,
  content: Buffer,
  options: Options.Publish,
  delayMs: number,
): Promise<void> {
  const delay = normaliseTaskDelay(delayMs);
  if (delay === 0) {
    await publishConfirmed(channel, config.exchange, routingKey, content, options);
    return;
  }
  const delayExchange = await assertTaskDelayBucket(
    channel,
    config.exchange,
    delay,
    config.durable,
  );
  await publishConfirmed(channel, delayExchange, routingKey, content, {
    ...options,
    headers: {
      ...((options.headers as Record<string, unknown> | undefined) ?? {}),
      [TASK_DELAY_BUCKET_HEADER]: String(delay),
    },
  });
}
