/**
 * RabbitMQ implementation of the QueueAdapter interface.
 * Maps publish/subscribe to RabbitMQ exchanges/queues
 * with tenant-prefixed naming conventions.
 */

import type { ChannelModel, ConfirmChannel, ConsumeMessage, Message, Options } from 'amqplib';
import amqplib from 'amqplib';

import { checkQueueEnvelope } from '../envelope';
import { assertTenantScopedSubscribeTopic } from '../tenant-scope';
import type {
  QueueAdapter,
  QueueMessage,
  PublishOptions,
  SubscribeOptions,
  MessageHandler,
  HealthCheckResult,
  RabbitMQAdapterConfig,
} from '../types';
import { buildTenantName, QueueUnsupportedOperationError } from '../types';

import {
  DEFAULT_MAX_RETRIES,
  DeliveryFailureCounter,
  decideDisposition,
  errorMessage,
  reportDeliveryFailure,
  withIncrementedRetry,
  type DeliveryFailureEvent,
  type QueueConsumerLogger,
} from './delivery-failure';
import { DEFAULT_DEPTH_SAMPLE_INTERVAL_MS, reportQueueDepth } from './queue-depth';

const DEFAULT_CONFIG: Partial<RabbitMQAdapterConfig> = {
  exchangeType: 'topic',
  deadLetterExchange: 'dlx',
  prefetchCount: 10,
  durable: true,
  heartbeat: 60,
};

export interface RabbitMQAdapterRuntimeOptions {
  /** Retry budget when a message has no `metadata.maxRetries` (default 3). */
  defaultMaxRetries?: number;
  /** Structured logger for failed deliveries / returned publishes. */
  logger?: QueueConsumerLogger;
  /** Metric hook invoked once per failed delivery. */
  onDeliveryFailure?: (event: DeliveryFailureEvent) => void;
  /** PRC-L493: queue-depth sample interval in ms (default 15000; 0 disables). */
  depthSampleIntervalMs?: number;
  /**
   * Automatic reconnect after an unexpected connection/channel loss (PRC-M364).
   * Enabled by default; consumers are re-registered after reconnecting.
   */
  reconnect?: { enabled?: boolean; initialDelayMs?: number; maxDelayMs?: number };
}

/** Name of the queue bound (`#`) to the dead-letter exchange (PRC-H086). */
export function deadLetterQueueName(deadLetterExchange: string): string {
  return `${deadLetterExchange}.dlq`;
}

/**
 * Header carrying the original tenant routing key on retries republished via
 * the default exchange (whose routing key is the queue name) — PRC-L355.
 */
export const ROUTE_HEADER = 'x-proctira-route';

/** Routing key the tenant check must use for a delivery. */
export function effectiveRoutingKey(msg: Pick<ConsumeMessage, 'fields' | 'properties'>): string {
  if (msg.fields.exchange === '') {
    const header = (msg.properties?.headers as Record<string, unknown> | undefined)?.[ROUTE_HEADER];
    return typeof header === 'string' ? header : msg.fields.routingKey;
  }
  return msg.fields.routingKey;
}

/** Header used to route a delayed publish to its TTL bucket queue (PRC-H110). */
export const DELAY_BUCKET_HEADER = 'x-delay-bucket';

/** Longest supported delay (RabbitMQ TTL upper bound is 2^32-1 ms; keep 7 days). */
export const MAX_DELAY_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Version segment of the delay topology. v1 (`<exchange>.delay` +
 * `<exchange>.delay.<ms>ms`) declared buckets with `x-expires`, which RabbitMQ
 * enforces even while messages are waiting (publishes do not count as use), so
 * a long-running process lost delayed messages. Queue arguments cannot change
 * in place (re-declaring with different args fails with 406
 * PRECONDITION_FAILED), so v2 uses new names; v1 buckets drain and self-expire.
 * See docs/runbooks/queue-delay-dlq-migration.md.
 */
export const DELAY_TOPOLOGY_VERSION = 'v2';

/** Headers exchange that fans delayed publishes into per-delay TTL queues. */
export function delayExchangeName(exchange: string): string {
  return `${exchange}.delay.${DELAY_TOPOLOGY_VERSION}`;
}

/** TTL bucket queue for one delay value; dead-letters back to `exchange`. */
export function delayBucketQueueName(exchange: string, delayMs: number): string {
  return `${exchange}.delay.${DELAY_TOPOLOGY_VERSION}.${delayMs}ms`;
}

/**
 * Arguments of a delay bucket queue. Deliberately NO `x-expires`: a bucket must
 * never be deleted while it holds messages. No `x-dead-letter-routing-key`
 * either, so an expired message re-enters the work exchange with its original
 * tenant routing key.
 */
export function delayBucketQueueArguments(
  exchange: string,
  delayMs: number,
): Record<string, unknown> {
  return {
    'x-message-ttl': delayMs,
    'x-dead-letter-exchange': exchange,
  };
}

function normaliseDelay(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0;
  const delay = Math.floor(raw);
  if (delay > MAX_DELAY_MS) {
    throw new QueueUnsupportedOperationError(
      `RabbitMQ delayed delivery supports at most ${MAX_DELAY_MS}ms; use the durable outbox schedule for longer delays`,
    );
  }
  return delay;
}

interface PendingPublish {
  reject: (err: Error) => void;
  returned: boolean;
}

export class RabbitMQAdapter implements QueueAdapter {
  private config: RabbitMQAdapterConfig;
  private connection: ChannelModel | null = null;
  private channel: ConfirmChannel | null = null;
  private connected = false;
  private delayExchangeAsserted = false;
  private depthTimers: ReturnType<typeof setInterval>[] = [];
  private readonly depthSampleIntervalMs: number;
  private readonly defaultMaxRetries: number;
  private readonly logger: QueueConsumerLogger | undefined;
  private readonly onDeliveryFailure: ((event: DeliveryFailureEvent) => void) | undefined;
  /** In-flight publishes keyed by messageId, used to correlate basic.return (PRC-H087). */
  private readonly pendingPublishes = new Map<string, Set<PendingPublish>>();
  /** Failed-delivery counter (retried vs dead-lettered). */
  readonly failures = new DeliveryFailureCounter();
  /** Delay buckets already declared on the current channel (PRC-M360). */
  /** Consumers to re-register after a reconnect (PRC-M364). */
  private readonly registrations: Array<{
    queueName: string;
    options: SubscribeOptions;
    handler: MessageHandler;
  }> = [];
  private readonly reconnectOptions: Required<
    NonNullable<RabbitMQAdapterRuntimeOptions['reconnect']>
  >;
  /** True while disconnect() is closing on purpose (no reconnect). */
  private closing = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  /** Number of successful reconnects (observability / tests). */
  reconnectCount = 0;

  constructor(config: RabbitMQAdapterConfig, runtime: RabbitMQAdapterRuntimeOptions = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config } as RabbitMQAdapterConfig;
    this.defaultMaxRetries = runtime.defaultMaxRetries ?? DEFAULT_MAX_RETRIES;
    this.logger = runtime.logger;
    this.onDeliveryFailure = runtime.onDeliveryFailure;
    this.depthSampleIntervalMs = runtime.depthSampleIntervalMs ?? DEFAULT_DEPTH_SAMPLE_INTERVAL_MS;
    this.reconnectOptions = {
      enabled: runtime.reconnect?.enabled ?? true,
      initialDelayMs: runtime.reconnect?.initialDelayMs ?? 500,
      maxDelayMs: runtime.reconnect?.maxDelayMs ?? 30_000,
    };
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    this.closing = false;
    const connection = await amqplib.connect(this.config.url, {
      heartbeat: this.config.heartbeat,
    });
    this.connection = connection;
    // PRC-M364: an 'error' without a listener would crash the process; a
    // broker restart closes the connection - both trigger a reconnect.
    connection.on('error', (err: unknown) => {
      this.logger?.error?.({ err: errorMessage(err) }, 'rabbitmq connection error');
    });
    connection.on('close', () => {
      // Ignore late events from a connection that was already replaced.
      if (this.connection === connection) this.handleUnexpectedClose('connection closed');
    });

    // PRC-H087: confirm channel so publish resolves only after broker ack.
    const channel = await this.connection.createConfirmChannel();
    this.channel = channel;
    await channel.prefetch(this.config.prefetchCount ?? 10);

    // Unroutable mandatory publishes come back as basic.return before the ack.
    channel.on('return', (msg: Message) => {
      const id = msg.properties?.messageId as string | undefined;
      for (const pending of (id ? this.pendingPublishes.get(id) : undefined) ?? []) {
        pending.returned = true;
      }
      this.logger?.error?.(
        { messageId: id, routingKey: msg.fields?.routingKey },
        'queue publish returned unroutable',
      );
    });
    // Connection/channel loss: fail every in-flight publish (row stays pending).
    const failAll = (reason: string) => {
      const all = [...this.pendingPublishes.values()].flatMap((set) => [...set]);
      this.pendingPublishes.clear();
      for (const pending of all) {
        pending.reject(new Error(`RabbitMQ publish not confirmed: ${reason}`));
      }
      this.connected = false;
    };
    channel.on('close', () => {
      failAll('channel closed');
      if (this.channel === channel) this.handleUnexpectedClose('channel closed');
    });
    channel.on('error', (err: unknown) => failAll(errorMessage(err)));

    // Assert the main exchange
    await channel.assertExchange(this.config.exchange, this.config.exchangeType ?? 'topic', {
      durable: this.config.durable ?? true,
    });

    // Assert the dead-letter exchange + a bound DLQ so dead letters are retained (PRC-H086).
    if (this.config.deadLetterExchange) {
      await channel.assertExchange(this.config.deadLetterExchange, 'topic', {
        durable: this.config.durable ?? true,
      });
      const dlq = deadLetterQueueName(this.config.deadLetterExchange);
      await channel.assertQueue(dlq, { durable: this.config.durable ?? true });
      await channel.bindQueue(dlq, this.config.deadLetterExchange, '#');
    }

    this.connected = true;
  }

  /**
   * PRC-L493: periodically sample the consumed queue's ready-message count
   * (checkQueue) and report it as consumer lag. Timers are unref'd and
   * cleared on disconnect.
   */
  private startDepthSampler(queueName: string, topic: string): void {
    const intervalMs = this.depthSampleIntervalMs;
    if (intervalMs <= 0) return;
    const timer = setInterval(() => {
      const channel = this.channel;
      if (!channel) return;
      channel
        .checkQueue(queueName)
        .then((info) => reportQueueDepth({ topic, depth: info.messageCount }))
        .catch(() => undefined);
    }, intervalMs);
    timer.unref?.();
    this.depthTimers.push(timer);
  }

  /**
   * PRC-M364: after an unexpected close, reconnect with exponential backoff and
   * re-register every consumer. Never runs for an intentional disconnect().
   */
  private handleUnexpectedClose(reason: string): void {
    this.connected = false;
    if (this.closing || !this.reconnectOptions.enabled || this.reconnectTimer) return;
    const stale = this.connection;
    this.channel = null;
    this.connection = null;
    this.delayExchangeAsserted = false;
    // A channel-only failure leaves the TCP connection open: close it quietly.
    stale?.close().catch(() => undefined);
    this.logger?.warn?.({ reason }, 'rabbitmq connection lost; reconnecting');
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    const { initialDelayMs, maxDelayMs } = this.reconnectOptions;
    const delay = Math.min(maxDelayMs, initialDelayMs * 2 ** this.reconnectAttempt);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      void this.reconnectNow();
    }, delay);
    if (typeof this.reconnectTimer === 'object' && 'unref' in this.reconnectTimer) {
      this.reconnectTimer.unref();
    }
  }

  private async reconnectNow(): Promise<void> {
    this.reconnectTimer = null;
    if (this.closing) return;
    try {
      await this.connect();
      for (const reg of this.registrations) {
        await this.consumeQueue(reg.queueName, reg.options, reg.handler, false);
      }
      this.reconnectAttempt = 0;
      this.reconnectCount += 1;
      this.logger?.warn?.(
        { consumers: this.registrations.length },
        'rabbitmq reconnected; consumers resumed',
      );
    } catch (err: unknown) {
      this.connected = false;
      this.logger?.error?.({ err: errorMessage(err) }, 'rabbitmq reconnect failed');
      if (!this.closing) this.scheduleReconnect();
    }
  }

  async disconnect(): Promise<void> {
    this.closing = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.registrations.length = 0;
    for (const timer of this.depthTimers) clearInterval(timer);
    this.depthTimers = [];
    if (!this.connected && !this.channel && !this.connection) return;

    if (this.channel) {
      await this.channel.close().catch(() => undefined);
      this.channel = null;
    }
    if (this.connection) {
      await this.connection.close().catch(() => undefined);
      this.connection = null;
    }

    this.delayExchangeAsserted = false;
    this.connected = false;
  }

  async publish(message: QueueMessage, options?: PublishOptions): Promise<void> {
    await this.publishInternal(message, options, false);
  }

  private async publishInternal(
    message: QueueMessage,
    options: PublishOptions | undefined,
    mandatory: boolean,
  ): Promise<void> {
    if (!this.connected || !this.channel) {
      throw new Error('RabbitMQAdapter is not connected. Call connect() first.');
    }

    const routingKey = options?.topic
      ? buildTenantName(message.tenantId, options.topic)
      : buildTenantName(message.tenantId, message.type);

    const publishOptions: Options.Publish = {
      persistent: true,
      mandatory,
      priority: options?.priority ?? message.metadata?.priority ?? 5,
      headers: {
        'x-tenant-id': message.tenantId,
        'x-message-type': message.type,
        'x-correlation-id': message.metadata?.correlationId ?? '',
        ...(options?.headers ?? {}),
      },
      messageId: message.id,
      contentType: 'application/json',
      timestamp: Date.now(),
    };

    // PRC-H110 (PRO-S19-03): a per-message `expiration` on the work exchange
    // does not delay anything — it dead-letters undelivered messages into the
    // DLQ. Delayed messages go to a per-delay TTL bucket queue that
    // dead-letters back to the main exchange with the original routing key.
    const delay = normaliseDelay(options?.delay ?? message.metadata?.delay);
    let targetExchange = this.config.exchange;
    if (delay > 0) {
      await this.assertDelayBucket(delay);
      (publishOptions.headers as Record<string, unknown>)[DELAY_BUCKET_HEADER] = String(delay);
      targetExchange = delayExchangeName(this.config.exchange);
    }
    await this.confirmedSend(message.id, (cb) =>
      this.channel!.publish(
        targetExchange,
        routingKey,
        Buffer.from(JSON.stringify(message)),
        publishOptions,
        cb,
      ),
    );
  }

  /**
   * PRC-H110: declare the TTL bucket queue for `delayMs`, bound on the headers
   * delay exchange by `x-delay-bucket`. Every message in a bucket has the same
   * TTL, so there is no head-of-line blocking. Buckets never expire; the queue
   * and binding are re-asserted on every delayed publish (idempotent) so a
   * bucket deleted out-of-band is recreated instead of the publish being
   * returned unroutable for the rest of the connection.
   */
  private async assertDelayBucket(delayMs: number): Promise<void> {
    const channel = this.channel!;
    const durable = this.config.durable ?? true;
    const delayExchange = delayExchangeName(this.config.exchange);
    if (!this.delayExchangeAsserted) {
      await channel.assertExchange(delayExchange, 'headers', { durable });
      this.delayExchangeAsserted = true;
    }
    const bucket = delayBucketQueueName(this.config.exchange, delayMs);
    await channel.assertQueue(bucket, {
      durable,
      arguments: delayBucketQueueArguments(this.config.exchange, delayMs),
    });
    await channel.bindQueue(bucket, delayExchange, '', {
      'x-match': 'all',
      [DELAY_BUCKET_HEADER]: String(delayMs),
    });
  }

  /**
   * PRC-H087: resolve only after broker confirm; reject on nack, basic.return
   * (unroutable mandatory publish), or channel loss. Honours write backpressure.
   */
  private async confirmedSend(
    messageId: string,
    send: (cb: (err: unknown) => void) => boolean,
  ): Promise<void> {
    const channel = this.channel!;
    let written = true;
    await new Promise<void>((resolve, reject) => {
      const pending: PendingPublish = { reject, returned: false };
      const untrack = () => {
        const set = this.pendingPublishes.get(messageId);
        set?.delete(pending);
        if (set && set.size === 0) this.pendingPublishes.delete(messageId);
      };
      const set = this.pendingPublishes.get(messageId) ?? new Set<PendingPublish>();
      set.add(pending);
      this.pendingPublishes.set(messageId, set);
      try {
        written = send((err: unknown) => {
          untrack();
          if (err) {
            reject(new Error(`RabbitMQ publish nacked: ${errorMessage(err)}`));
          } else if (pending.returned) {
            reject(new Error(`RabbitMQ publish unroutable (no bound queue) for ${messageId}`));
          } else {
            resolve();
          }
        });
      } catch (err: unknown) {
        untrack();
        reject(err instanceof Error ? err : new Error(errorMessage(err)));
      }
    });
    if (!written) {
      await new Promise<void>((resolve) => channel.once('drain', () => resolve()));
    }
  }

  async subscribe(options: SubscribeOptions, handler: MessageHandler): Promise<void> {
    if (!this.connected || !this.channel) {
      throw new Error('RabbitMQAdapter is not connected. Call connect() first.');
    }

    // W1-SEC-11: reject unscoped caller topics / binding patterns.
    assertTenantScopedSubscribeTopic(options.topic, { surface: 'queue.rabbitmq.subscribe' });

    // PRC-L582: subscribe() is fan-out — each distinct service must own a queue so
    // all of them receive every event. Defaulting to a shared literal ('shared')
    // made different services compete on one queue, so events were split across
    // them instead of broadcast. Prefer an explicit groupId, else the configured
    // service identity (clientId); refuse rather than silently share a queue.
    const subscriberGroup = options.groupId ?? this.config.clientId;
    if (!subscriberGroup || subscriberGroup.trim().length === 0) {
      throw new Error(
        'RabbitMQAdapter.subscribe requires a distinct consumer group: pass options.groupId ' +
          'or configure RabbitMQAdapterConfig.clientId (the service name). A shared default ' +
          'queue would make services compete instead of each receiving the event (PRC-L582).',
      );
    }
    const queueName = buildTenantName(subscriberGroup, `sub.${options.topic}`);
    await this.consumeQueue(queueName, options, handler);
  }

  async dispatch(message: QueueMessage, options?: PublishOptions): Promise<void> {
    // Dispatch uses the same exchange; competing consumers share one queue.
    // PRC-H087: mandatory — a task with no bound work queue must reject so the
    // outbox row is not marked published.
    await this.publishInternal(message, options, true);
  }

  async consume(options: SubscribeOptions, handler: MessageHandler): Promise<void> {
    if (!this.connected || !this.channel) {
      throw new Error('RabbitMQAdapter is not connected. Call connect() first.');
    }

    // W1-SEC-11: reject unscoped caller topics / binding patterns.
    assertTenantScopedSubscribeTopic(options.topic, { surface: 'queue.rabbitmq.consume' });

    // For consume (competing consumers), use a shared queue name
    const queueName = buildTenantName(options.groupId ?? 'workers', `task.${options.topic}`);
    await this.consumeQueue(queueName, options, handler);
  }

  private async consumeQueue(
    queueName: string,
    options: SubscribeOptions,
    handler: MessageHandler,
    register = true,
  ): Promise<void> {
    const channel = this.channel!;
    if (register) this.registrations.push({ queueName, options, handler });

    await this.declareAndBind(channel, queueName, options);
    this.startDepthSampler(queueName, options.topic);
    await this.attachConsumer(channel, queueName, options, handler);
  }

  private async declareAndBind(
    channel: ConfirmChannel,
    queueName: string,
    options: SubscribeOptions,
  ): Promise<void> {
    // Assert queue with dead-letter exchange
    await channel.assertQueue(queueName, {
      durable: this.config.durable ?? true,
      arguments: {
        'x-dead-letter-exchange': this.config.deadLetterExchange ?? '',
        'x-max-priority': 10,
      },
    });

    // Bind queue to exchange with the topic as routing key pattern
    await channel.bindQueue(queueName, this.config.exchange, options.topic);
  }

  private async attachConsumer(
    channel: ConfirmChannel,
    queueName: string,
    options: SubscribeOptions,
    handler: MessageHandler,
  ): Promise<void> {
    const autoAck = options.autoAck ?? false;

    await channel.consume(
      queueName,
      (msg: ConsumeMessage | null) => {
        if (!msg) {
          this.handleBrokerCancel(channel, queueName, options, handler);
          return;
        }
        void this.handleDelivery(channel, queueName, msg, handler, autoAck);
      },
      { noAck: autoAck },
    );
  }

  /**
   * PRT-T07-3: amqplib delivers `null` when the broker cancels the consumer
   * (basic.cancel: the queue was deleted or re-declared, or a node is being
   * drained). The channel stays open, so no close event and no reconnect
   * follow. Log it, re-declare the queue and consume again on the same
   * channel; if that fails, fall back to the PRC-M364 reconnect, which
   * re-creates every consumer.
   */
  private handleBrokerCancel(
    channel: ConfirmChannel,
    queueName: string,
    options: SubscribeOptions,
    handler: MessageHandler,
  ): void {
    // disconnect() or a replaced channel: the close/reconnect path owns it.
    if (this.closing || this.channel !== channel) return;
    this.logger?.warn?.(
      { queue: queueName },
      'rabbitmq consumer cancelled by broker; re-registering',
    );
    void (async () => {
      try {
        await this.declareAndBind(channel, queueName, options);
        await this.attachConsumer(channel, queueName, options, handler);
      } catch (err: unknown) {
        if (this.closing || this.channel !== channel) return;
        this.logger?.error?.(
          { queue: queueName, err: errorMessage(err) },
          'rabbitmq consumer re-register failed; reconnecting',
        );
        this.handleUnexpectedClose('consumer re-register failed');
      }
    })();
  }

  private async handleDelivery(
    channel: ConfirmChannel,
    queueName: string,
    msg: ConsumeMessage,
    handler: MessageHandler,
    autoAck: boolean,
  ): Promise<void> {
    let message: QueueMessage | undefined;
    // PRC-L355: zod envelope + body tenant must equal the routed tenant; a
    // failing delivery is dead-lettered without reaching the handler.
    let body: unknown;
    try {
      body = JSON.parse(msg.content.toString());
    } catch {
      body = undefined;
    }
    const route = effectiveRoutingKey(msg);
    const envelope = checkQueueEnvelope(body, route);
    if (!envelope.ok) {
      reportDeliveryFailure(
        {
          messageId: msg.properties?.messageId as string | undefined,
          type: undefined,
          tenantId: undefined,
          retryCount: 0,
          maxRetries: 0,
          disposition: 'dead-letter',
          error: envelope.reason,
        },
        this.failures,
        this.logger,
        this.onDeliveryFailure,
      );
      if (!autoAck) channel.nack(msg, false, false);
      return;
    }
    try {
      message = envelope.message;
      await handler(message);
      if (!autoAck) channel.ack(msg);
      return;
    } catch (err: unknown) {
      const decision = decideDisposition(message, this.defaultMaxRetries);
      reportDeliveryFailure(
        {
          messageId: message?.id ?? (msg.properties?.messageId as string | undefined),
          type: message?.type,
          tenantId: message?.tenantId,
          retryCount: decision.retryCount,
          maxRetries: decision.maxRetries,
          disposition: decision.disposition,
          error: errorMessage(err),
        },
        this.failures,
        this.logger,
        this.onDeliveryFailure,
      );
      if (autoAck) return; // Broker already considers it delivered.
      if (decision.disposition === 'retry' && message) {
        try {
          // Republish straight to the same work queue (default exchange) with
          // retryCount+1, confirmed, then ack the original delivery.
          const retry = withIncrementedRetry(message);
          await this.confirmedSend(`${retry.id}#retry${decision.retryCount + 1}`, (cb) =>
            channel.sendToQueue(
              queueName,
              Buffer.from(JSON.stringify(retry)),
              {
                ...msg.properties,
                headers: { ...(msg.properties?.headers ?? {}), [ROUTE_HEADER]: route },
                persistent: true,
              },
              cb,
            ),
          );
          channel.ack(msg);
          return;
        } catch {
          // Could not re-enqueue: requeue original so the job is never lost.
          channel.nack(msg, false, true);
          return;
        }
      }
      // Exhausted → dead-letter exchange → DLQ, original payload preserved.
      channel.nack(msg, false, false);
    }
  }

  async healthCheck(): Promise<HealthCheckResult> {
    const start = Date.now();

    try {
      if (!this.connected || !this.channel) {
        return {
          healthy: false,
          backend: 'rabbitmq',
          latencyMs: Date.now() - start,
          error: 'Not connected',
        };
      }

      // Check connection by asserting a temporary queue
      await this.channel.checkExchange(this.config.exchange);

      return {
        healthy: true,
        backend: 'rabbitmq',
        latencyMs: Date.now() - start,
      };
    } catch (error) {
      return {
        healthy: false,
        backend: 'rabbitmq',
        latencyMs: Date.now() - start,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  isConnected(): boolean {
    return this.connected;
  }
}
