/**
 * RabbitMQ subscriber with acknowledgment and retry support.
 * Used for consuming task messages from work queues.
 *
 * PRC-M612: a failed task is republished (through its backoff delay bucket)
 * and the broker must confirm the copy before the original is acked. If the
 * republish fails, the original is requeued, so the task is never lost.
 * Handler errors are reported through `onError` instead of being swallowed.
 */

import type { ChannelModel, ConfirmChannel, ConsumeMessage } from 'amqplib';
import amqplib from 'amqplib';

import type { TaskMessage, TaskHandler } from '../types';

import type { RabbitMQConfig } from './config';
import { DEFAULT_RABBITMQ_CONFIG, buildTenantQueue, buildTenantRoutingKey } from './config';
import { publishTask } from './delay';

/** What happened to a delivery whose handler failed (PRC-M612). */
export type TaskFailureDisposition = 'retry' | 'requeue' | 'dead-letter';

export interface TaskFailureReport {
  error: unknown;
  /** Parsed task, when the body was valid JSON. */
  task?: TaskMessage;
  disposition: TaskFailureDisposition;
}

export interface SubscriberOptions {
  /** Tenant ID for queue scoping */
  tenantId: string;
  /** Queue name (will be prefixed with tenant) */
  queueName: string;
  /** Routing key pattern to bind (e.g., 'report.*') */
  routingPattern: string;
  /** Handler function to process received tasks */
  handler: TaskHandler;
  /** Whether to automatically retry failed messages (default: true) */
  autoRetry?: boolean;
  /** Called for every failed delivery with the error and what was done with it. */
  onError?: (report: TaskFailureReport) => void;
}

export class RabbitMQSubscriber {
  private config: Required<
    Pick<
      RabbitMQConfig,
      | 'url'
      | 'exchange'
      | 'exchangeType'
      | 'deadLetterExchange'
      | 'prefetchCount'
      | 'durable'
      | 'heartbeat'
    >
  > &
    RabbitMQConfig;
  private connection: ChannelModel | null = null;
  private channel: ConfirmChannel | null = null;
  private connected = false;
  private consuming = false;
  private consumerTags: string[] = [];

  constructor(config: RabbitMQConfig) {
    this.config = { ...DEFAULT_RABBITMQ_CONFIG, ...config } as typeof this.config;
  }

  /**
   * Connect to RabbitMQ.
   */
  async connect(): Promise<void> {
    if (this.connected) return;

    this.connection = await amqplib.connect(this.config.url, {
      heartbeat: this.config.heartbeat,
    });

    this.channel = await this.connection.createConfirmChannel();
    await this.channel.prefetch(this.config.prefetchCount ?? 10);

    // Assert exchanges
    await this.channel.assertExchange(this.config.exchange, this.config.exchangeType ?? 'topic', {
      durable: this.config.durable,
    });

    if (this.config.deadLetterExchange) {
      await this.channel.assertExchange(this.config.deadLetterExchange, 'topic', {
        durable: this.config.durable,
      });
    }

    this.connected = true;
  }

  /**
   * Disconnect from RabbitMQ.
   */
  async disconnect(): Promise<void> {
    if (!this.connected) return;

    // Cancel all consumers
    if (this.channel) {
      for (const tag of this.consumerTags) {
        await this.channel.cancel(tag);
      }
      this.consumerTags = [];
      await this.channel.close();
      this.channel = null;
    }

    if (this.connection) {
      await this.connection.close();
      this.connection = null;
    }

    this.connected = false;
    this.consuming = false;
  }

  /**
   * Subscribe to a task queue and start processing messages.
   * Sets up the queue with dead-letter exchange binding and starts consuming.
   *
   * @param options - Subscription configuration
   */
  async subscribe(options: SubscriberOptions): Promise<void> {
    if (!this.connected || !this.channel) {
      throw new Error('RabbitMQSubscriber is not connected. Call connect() first.');
    }

    const { tenantId, queueName, routingPattern, handler, autoRetry = true, onError } = options;

    const fullQueueName = buildTenantQueue(tenantId, queueName);
    const subscribedTenant = tenantId.trim();
    const dlqName = `${fullQueueName}.dlq`;
    const routingKey = buildTenantRoutingKey(tenantId, routingPattern);

    // Assert dead-letter queue
    if (this.config.deadLetterExchange) {
      await this.channel.assertQueue(dlqName, {
        durable: this.config.durable,
      });
      await this.channel.bindQueue(dlqName, this.config.deadLetterExchange, routingKey);
    }

    // Assert main queue with dead-letter exchange
    await this.channel.assertQueue(fullQueueName, {
      durable: this.config.durable,
      arguments: {
        'x-dead-letter-exchange': this.config.deadLetterExchange ?? '',
        'x-dead-letter-routing-key': routingKey,
        'x-max-priority': 10,
      },
    });

    // Bind queue to exchange
    await this.channel.bindQueue(fullQueueName, this.config.exchange, routingKey);

    // Start consuming
    const channel = this.channel;
    const { consumerTag } = await channel.consume(fullQueueName, (msg: ConsumeMessage | null) => {
      if (!msg) return;
      void this.processMessage(msg, channel, subscribedTenant, handler, autoRetry, onError);
    });

    this.consumerTags.push(consumerTag);
    this.consuming = true;
  }

  private async processMessage(
    msg: ConsumeMessage,
    channel: ConfirmChannel,
    subscribedTenant: string,
    handler: TaskHandler,
    autoRetry: boolean,
    onError: SubscriberOptions['onError'],
  ): Promise<void> {
    let task: TaskMessage | undefined;
    try {
      task = JSON.parse(msg.content.toString()) as TaskMessage;
    } catch (error) {
      // Can't parse message — send to DLQ.
      this.settle(() => channel.nack(msg, false, false));
      this.report(onError, { error, disposition: 'dead-letter' });
      return;
    }
    // PRC-M633: a task in tenant A's queue that claims another tenant (or none)
    // is dead-lettered without being handled or retried.
    if (typeof task?.tenantId !== 'string' || task.tenantId !== subscribedTenant) {
      this.settle(() => channel.nack(msg, false, false));
      return;
    }
    try {
      await handler(task);
    } catch (error) {
      const disposition = await this.handleFailure(msg, task, channel, autoRetry);
      this.report(onError, { error, task, disposition });
      return;
    }
    this.settle(() => channel.ack(msg));
  }

  /**
   * Handle a failed message: retry or send to dead-letter queue.
   * The retry copy is confirmed by the broker before the original is acked.
   */
  private async handleFailure(
    msg: ConsumeMessage,
    task: TaskMessage,
    channel: ConfirmChannel,
    autoRetry: boolean,
  ): Promise<TaskFailureDisposition> {
    const retryCount = Number(task.options?.retryCount ?? 0);
    const maxRetries = Number(task.options?.maxRetries ?? 0);
    if (!autoRetry || !(retryCount < maxRetries)) {
      // No retry, or max retries exceeded — send to DLQ.
      this.settle(() => channel.nack(msg, false, false));
      return 'dead-letter';
    }
    const nextRetry = retryCount + 1;
    // Exponential backoff, at most 60 seconds.
    const backoffDelay = Math.min(1000 * Math.pow(2, nextRetry), 60000);
    const retry: TaskMessage = {
      ...task,
      options: { ...task.options, retryCount: nextRetry, delay: backoffDelay },
    };
    try {
      await publishTask(
        channel,
        { exchange: this.config.exchange, durable: this.config.durable ?? true },
        msg.fields.routingKey,
        Buffer.from(JSON.stringify(retry)),
        {
          persistent: true,
          priority: retry.options.priority,
          headers: {
            ...(msg.properties.headers as Record<string, unknown>),
            'x-retry-count': nextRetry,
          },
          messageId: retry.id,
          contentType: 'application/json',
        },
        backoffDelay,
      );
    } catch {
      // Could not re-enqueue: requeue the original so the task is never lost.
      this.settle(() => channel.nack(msg, false, true));
      return 'requeue';
    }
    this.settle(() => channel.ack(msg));
    return 'retry';
  }

  /** ack/nack on a closed channel throws; the broker redelivers in that case. */
  private settle(action: () => void): void {
    try {
      action();
    } catch {
      // Channel already closed: the unacked delivery returns to the queue.
    }
  }

  private report(onError: SubscriberOptions['onError'], report: TaskFailureReport): void {
    try {
      onError?.(report);
    } catch {
      // A failing reporter must not break delivery handling.
    }
  }

  /**
   * Check if the subscriber is currently connected.
   */
  isConnected(): boolean {
    return this.connected;
  }

  /**
   * Check if the subscriber is currently consuming messages.
   */
  isConsuming(): boolean {
    return this.consuming;
  }
}
