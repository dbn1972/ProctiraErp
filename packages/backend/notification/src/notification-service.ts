/**
 * Notification Service
 *
 * Business logic for multi-channel notification delivery with:
 * - Template-based notifications with variable substitution
 * - Rule-based triggering on Kafka events
 * - Delivery status tracking
 * - Retry with exponential backoff via RabbitMQ dead-letter exchanges
 *
 * Requirements:
 * - 22.1: Multi-channel delivery (email, in-app, push, webhook)
 * - 22.2: Configurable notification rules based on entity events, thresholds, schedules
 * - 22.3: Deliver to all recipients matching configured role and area criteria
 * - 22.4: Template-based notifications with variable substitution
 * - 22.5: Track delivery status (sent, delivered, read, failed)
 * - 22.6: Retry email delivery up to 3 times with exponential backoff
 */
import {
  NotFoundError,
  ValidationError,
  BusinessRuleError,
  resolveProviderDeliveryMode,
} from '@proctira/common';
import { assertPublicHttpsUrlShape } from '@proctira/common/safe-fetch';
import { v4 as uuidv4 } from 'uuid';

import {
  LIVE_EMAIL_UNIMPLEMENTED_NOTE,
  LIVE_PUSH_UNIMPLEMENTED_NOTE,
  LIVE_SMS_UNIMPLEMENTED_NOTE,
} from './channel-sender-factory.js';
import type {
  NotificationRepository,
  NotificationEntity,
  NotificationRuleEntity,
  NotificationTemplateEntity,
  PaginatedNotifications,
} from './notification-repository.js';
import {
  isMandatoryChannel,
  type NotificationCategory,
  type NotificationPrefsStore,
} from './prefs-store.js';
import { msUntilQuietHoursEnd } from './quiet-hours.js';
import type {
  SendNotificationInput,
  CreateNotificationRuleInput,
  UpdateNotificationRuleInput,
  CreateNotificationTemplateInput,
  DeliveryChannel,
  DeliveryStatus,
} from './schemas.js';
import { redactSensitiveVariables } from './sensitive-variables.js';

/**
 * PRC-L333: `live` exactly when the sender factory would build live senders. Env states the
 * factory rejects at config load (unknown mode, silent production sandbox) keep the previous
 * sandbox report here rather than failing the capabilities read.
 */
function wantsLiveDelivery(env: Record<string, string | undefined>): boolean {
  try {
    return resolveProviderDeliveryMode('notification', env) === 'live';
  } catch {
    return false;
  }
}

/**
 * PRC-L257: a template renders for exactly one channel and `send` rejects any other
 * channel, so a rule whose channels differ from its template's channel could never
 * deliver on them. Reject it when the rule is saved instead.
 */
function assertRuleChannelsMatchTemplate(
  channels: readonly DeliveryChannel[],
  template: NotificationTemplateEntity,
): void {
  const mismatched = channels.filter((channel) => channel !== template.channel);
  if (mismatched.length === 0) return;
  throw new ValidationError(
    `Template channel '${template.channel}' does not match rule channel(s) '${mismatched.join("', '")}'`,
    [
      {
        field: 'channels',
        rule: 'template_channel_mismatch',
        message: `The template delivers on '${template.channel}' only`,
      },
    ],
  );
}

// ─── Channel Delivery Interfaces ─────────────────────────────────────────────

/**
 * Interface for sending email notifications.
 */
export interface EmailSender {
  send(params: { to: string; subject: string; body: string; tenantId: string }): Promise<{
    success: boolean;
    messageId?: string;
    error?: string;
    mode?: 'sandbox' | 'live';
    honestyNote?: string;
  }>;
}

/**
 * Interface for sending push notifications (FCM).
 */
export interface PushSender {
  send(params: {
    userId: string;
    title: string;
    body: string;
    data?: Record<string, string>;
    tenantId: string;
  }): Promise<{
    success: boolean;
    messageId?: string;
    error?: string;
    mode?: 'sandbox' | 'live';
    honestyNote?: string;
  }>;
}

/**
 * Interface for sending webhook notifications.
 */
export interface WebhookSender {
  send(params: {
    url: string;
    payload: Record<string, unknown>;
    tenantId: string;
  }): Promise<{ success: boolean; statusCode?: number; error?: string }>;
}

/**
 * Interface for sending SMS notifications.
 */
export interface SmsSender {
  send(params: { to: string; body: string; tenantId: string }): Promise<{
    success: boolean;
    messageId?: string;
    error?: string;
    mode?: 'sandbox' | 'live';
    honestyNote?: string;
  }>;
}

/**
 * Interface for queuing notifications for retry via RabbitMQ.
 */
export interface NotificationQueuePublisher {
  /**
   * Queue a notification for delivery with optional delay (exponential backoff).
   */
  queueForDelivery(notification: NotificationEntity, delayMs: number): Promise<void>;
}

// ─── Recipient contacts ──────────────────────────────────────────────────────

/**
 * PR A T1.8 (D8): resolves a recipient user's delivery address. Live email/SMS use
 * only these results; the recipient user id is never used as an address. `null`
 * means "nothing on file" and the delivery fails closed.
 */
export interface RecipientContactResolver {
  email(tenantId: string, userId: string): Promise<string | null>;
  phone(tenantId: string, userId: string): Promise<string | null>;
}

export const NO_EMAIL_ON_FILE = 'No email address on file';
export const NO_PHONE_ON_FILE = 'No phone number on file';

// ─── Service Configuration ───────────────────────────────────────────────────

export interface NotificationServiceConfig {
  /** Base delay for exponential backoff in milliseconds (default: 1000) */
  retryBaseDelayMs: number;
  /** Maximum retries for email delivery (default: 3) */
  emailMaxRetries: number;
  /** Maximum retries for push delivery (default: 2) */
  pushMaxRetries: number;
  /** Maximum retries for webhook delivery (default: 2) */
  webhookMaxRetries: number;
  /** Maximum retries for SMS delivery (default: 3) */
  smsMaxRetries: number;
  /** PRC-L576: a delivery claim older than this is abandoned and may be re-claimed (default: 5 min) */
  deliveryClaimLeaseMs: number;
  /** PR A T1.8: recipient address lookup for live email/SMS (absent -> live sends fail closed). */
  contactResolver?: RecipientContactResolver;
  /**
   * PRC-M529: a send resolving to more recipients than this is rejected before any row is
   * written. `null` (default) enforces no cap, which is today's behaviour; the owner sets the
   * value (NOTIFICATION_MAX_RECIPIENTS_PER_SEND).
   */
  maxRecipientsPerSend: number | null;
  /**
   * PRC-M529: how many recipients of one send are delivered in parallel. Only throttles,
   * never drops. Default 1 (sequential, today's behaviour); NOTIFICATION_SEND_CONCURRENCY.
   */
  sendConcurrency: number;
  /**
   * PRC-M310: recipient preferences consulted on every send. A recipient who switched off
   * the send's category on its channel is skipped (no row), unless the channel is mandatory
   * for that category (PRC-L269). Quiet hours defer email/push/SMS until the window ends.
   * Without a store, sends behave as before.
   */
  preferences?: NotificationPrefsStore | null;
  /**
   * PRC-M310: categories that are delivered during quiet hours. Empty by default; the
   * owner supplies the safety classes (topic 14).
   */
  quietHoursBypassCategories: readonly NotificationCategory[];
  /** PRC-M310: tenant IANA timezone for quiet-hours HH:MM (default UTC). */
  timeZone?: (tenantId: string) => Promise<string>;
  /** Clock (tests). */
  now?: () => Date;
}

/** PRC-M310: channels that wake a person and therefore honour quiet hours. */
const QUIET_HOURS_CHANNELS: ReadonlySet<DeliveryChannel> = new Set(['email', 'push', 'sms']);

type PreferenceGate = { kind: 'deliver' } | { kind: 'skip' } | { kind: 'defer'; delayMs: number };

/** PRC-M529: one rule/channel send that failed inside {@link NotificationService.processEvent}. */
export interface RuleSendFailure {
  ruleId: string;
  channel: DeliveryChannel;
  error: string;
}

export interface ProcessEventReport {
  notifications: NotificationEntity[];
  failures: RuleSendFailure[];
}

/** PRC-M529: env-derived send limits; unset or invalid values keep the defaults. */
export function sendLimitsFromEnv(
  env: Record<string, string | undefined> = process.env,
): Partial<Pick<NotificationServiceConfig, 'maxRecipientsPerSend' | 'sendConcurrency'>> {
  const out: Partial<Pick<NotificationServiceConfig, 'maxRecipientsPerSend' | 'sendConcurrency'>> =
    {};
  const cap = Number(env['NOTIFICATION_MAX_RECIPIENTS_PER_SEND'] ?? '');
  if (Number.isInteger(cap) && cap > 0) out.maxRecipientsPerSend = cap;
  const concurrency = Number(env['NOTIFICATION_SEND_CONCURRENCY'] ?? '');
  if (Number.isInteger(concurrency) && concurrency > 0) out.sendConcurrency = concurrency;
  return out;
}

const DEFAULT_CONFIG: NotificationServiceConfig = {
  retryBaseDelayMs: 1000,
  emailMaxRetries: 3,
  pushMaxRetries: 2,
  webhookMaxRetries: 2,
  smsMaxRetries: 3,
  deliveryClaimLeaseMs: 5 * 60_000,
  maxRecipientsPerSend: null,
  sendConcurrency: 1,
  quietHoursBypassCategories: [],
};

// ─── Service ─────────────────────────────────────────────────────────────────

export class NotificationService {
  private readonly config: NotificationServiceConfig;

  constructor(
    private readonly repository: NotificationRepository,
    private readonly emailSender?: EmailSender,
    private readonly pushSender?: PushSender,
    private readonly webhookSender?: WebhookSender,
    private readonly smsSender?: SmsSender,
    private readonly queuePublisher?: NotificationQueuePublisher,
    config?: Partial<NotificationServiceConfig>,
  ) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  // ─── Send Notification ─────────────────────────────────────────────────

  /**
   * Send a notification to all resolved recipients.
   *
   * Requirement 22.3: Deliver to all recipients matching configured role and area criteria.
   * Requirement 22.4: Template-based notifications with variable substitution.
   *
   * @returns Array of created notification records (one per recipient)
   */
  async send(tenantId: string, input: SendNotificationInput): Promise<NotificationEntity[]> {
    // Resolve template
    const template = await this.repository.getTemplateById(tenantId, input.templateId);
    if (!template) {
      throw new NotFoundError(`Notification template '${input.templateId}' not found`);
    }

    // Validate channel matches template channel
    if (template.channel !== input.channel) {
      throw new ValidationError(
        `Template channel '${template.channel}' does not match requested channel '${input.channel}'`,
        [
          {
            field: 'channel',
            rule: 'mismatch',
            message: `Template is for '${template.channel}' but '${input.channel}' was requested`,
          },
        ],
      );
    }

    // Resolve recipients
    const recipientIds = await this.repository.resolveRecipients(tenantId, input.recipients);
    if (recipientIds.length === 0) {
      throw new BusinessRuleError('No recipients found matching the specified criteria');
    }
    // PRC-M529: an over-cap send is refused before any notification row exists.
    const cap = this.config.maxRecipientsPerSend;
    if (cap !== null && recipientIds.length > cap) {
      throw new BusinessRuleError(
        `Send resolves to ${recipientIds.length} recipients; the limit per send is ${cap}`,
      );
    }

    // Determine max retries based on channel
    const maxRetries = this.getMaxRetriesForChannel(input.channel);
    const priority = input.priority ?? 'normal';

    // g7_platform-004: never persist sensitive variable values (reset links, OTPs, tokens) in
    // plaintext. The redacted copy is stored and returned by inbox/status APIs; the ORIGINAL
    // (unredacted) values are used only transiently to render + deliver the outbound message on
    // this first attempt and are never written to the repository.
    const redactedVariables = redactSensitiveVariables(input.variables, template);
    // PRC-M310: a deferred delivery renders from the stored (redacted) row, so a send that
    // carries sensitive values is never deferred; it goes out now with the original values.
    const carriesSensitiveValues = Object.keys(input.variables).some(
      (key) => redactedVariables[key] !== input.variables[key],
    );

    const deliverTo = async (recipientUserId: string): Promise<NotificationEntity | null> => {
      const gate = await this.preferenceGate(tenantId, recipientUserId, input);
      // PRC-M310: an opted-out recipient gets no notification on this channel.
      if (gate.kind === 'skip') return null;
      const notification: NotificationEntity = {
        id: uuidv4(),
        tenantId,
        channel: input.channel,
        templateId: input.templateId,
        recipientUserId,
        variables: redactedVariables,
        status: 'sent',
        priority,
        retryCount: 0,
        maxRetries,
        sentAt: new Date(),
        deliveredAt: null,
        readAt: null,
        failedAt: null,
        failureReason: null,
        webhookUrl: input.webhookUrl ?? null,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const created = await this.repository.createNotification(notification);

      // PRC-M310: inside the recipient's quiet hours the row is kept and delivery is queued
      // for the end of the window (the delivery worker attempts it then).
      if (gate.kind === 'defer' && this.queuePublisher && !carriesSensitiveValues) {
        await this.queuePublisher.queueForDelivery(created, gate.delayMs);
        return created;
      }

      // Attempt delivery using the ORIGINAL variables (so the recipient receives the real reset
      // link/OTP), while the persisted record keeps only the redacted copy.
      await this.attemptDelivery({ ...created, variables: input.variables }, template);

      // Fetch the updated notification (status may have changed after delivery)
      const updated = await this.repository.getNotificationById(tenantId, created.id);
      return updated ?? created;
    };

    // PRC-M529: bounded parallelism; results keep the recipient order.
    const notifications = new Array<NotificationEntity | null>(recipientIds.length);
    const workers = Math.max(1, Math.min(this.config.sendConcurrency, recipientIds.length));
    let next = 0;
    await Promise.all(
      Array.from({ length: workers }, async () => {
        while (next < recipientIds.length) {
          const index = next++;
          notifications[index] = await deliverTo(recipientIds[index]!);
        }
      }),
    );
    return notifications.filter((n): n is NotificationEntity => n !== null);
  }

  /**
   * PRC-M310: decide, from the recipient's stored preferences, whether this send is
   * delivered now, skipped (category/channel opt-out) or deferred (quiet hours).
   */
  private async preferenceGate(
    tenantId: string,
    userId: string,
    input: SendNotificationInput,
  ): Promise<PreferenceGate> {
    const store = this.config.preferences;
    if (!store) return { kind: 'deliver' };
    const prefs = await store.getPreferences(tenantId, userId);
    const category = input.category;
    if (category) {
      const optedOut =
        prefs.categories.find((c) => c.category === category)?.channels[input.channel] === false;
      if (optedOut && !isMandatoryChannel(category, input.channel)) return { kind: 'skip' };
    }
    if (
      !QUIET_HOURS_CHANNELS.has(input.channel) ||
      (category !== undefined && this.config.quietHoursBypassCategories.includes(category)) ||
      !this.queuePublisher
    ) {
      return { kind: 'deliver' };
    }
    const timeZone = this.config.timeZone ? await this.config.timeZone(tenantId) : 'UTC';
    const now = this.config.now?.() ?? new Date();
    const delayMs = msUntilQuietHoursEnd(now, prefs.quietHours, timeZone);
    return delayMs > 0 ? { kind: 'defer', delayMs } : { kind: 'deliver' };
  }

  // ─── Delivery Attempt ──────────────────────────────────────────────────

  /**
   * Attempt to deliver a notification through its channel.
   * On failure, queues for retry with exponential backoff if retries remain.
   *
   * Requirement 22.5: Track delivery status (sent, delivered, read, failed).
   * Requirement 22.6: Retry email delivery up to 3 times with exponential backoff.
   */
  async attemptDelivery(
    notification: NotificationEntity,
    template: NotificationTemplateEntity,
  ): Promise<void> {
    // PRC-L576: only the attempt that wins the delivery claim (db/sql/271) may send.
    const claimToken = uuidv4();
    const claimed = await this.repository.claimForDelivery(
      notification.tenantId,
      notification.id,
      claimToken,
      this.config.deliveryClaimLeaseMs,
    );
    if (!claimed) return;

    const renderedBody = this.renderTemplate(template.body, notification.variables);
    const renderedSubject = template.subject
      ? this.renderTemplate(template.subject, notification.variables)
      : undefined;

    let success = false;
    let errorMessage: string | undefined;
    // PRC-M308: a sandbox sender, or no sender at all, accepts the message without
    // handing it to a provider. That is not a delivery: the row stays 'sent'.
    let confirmed = false;
    // PR A T1.8: live delivery addresses resolved contacts only (never the user id).
    const live = wantsLiveDelivery(process.env);
    try {
      switch (notification.channel) {
        case 'email':
          if (this.emailSender) {
            const to = live
              ? await this.resolveContact('email', notification)
              : notification.recipientUserId;
            if (to === null) {
              success = false;
              errorMessage = NO_EMAIL_ON_FILE;
              break;
            }
            const result = await this.emailSender.send({
              to,
              subject: renderedSubject ?? 'Notification',
              body: renderedBody,
              tenantId: notification.tenantId,
            });
            success = result.success;
            errorMessage = result.error;
            confirmed = result.mode !== 'sandbox';
          } else {
            // No email sender configured: accepted in-process, nothing was sent.
            success = true;
          }
          break;

        case 'in_app':
          // In-app notifications are delivered by creating the record (already done)
          success = true;
          confirmed = true;
          break;

        case 'push':
          if (this.pushSender) {
            const result = await this.pushSender.send({
              userId: notification.recipientUserId,
              title: renderedSubject ?? 'Notification',
              body: renderedBody,
              tenantId: notification.tenantId,
            });
            success = result.success;
            errorMessage = result.error;
            confirmed = result.mode !== 'sandbox';
          } else {
            // No push sender configured: accepted in-process, nothing was sent.
            success = true;
          }
          break;

        case 'webhook':
          // g7_platform-002: a webhook channel notification MUST have a configured sender and a
          // valid, SSRF-safe https URL. Without a sender we fail closed (never mark 'delivered'
          // when nothing was sent); an unsafe/invalid URL also fails the attempt.
          if (!notification.webhookUrl) {
            success = false;
            errorMessage = 'Webhook notification has no target URL';
          } else if (!this.webhookSender) {
            success = false;
            errorMessage = 'No webhook sender configured; delivery cannot be confirmed';
          } else {
            assertPublicHttpsUrlShape(notification.webhookUrl);
            const result = await this.webhookSender.send({
              url: notification.webhookUrl,
              payload: {
                notificationId: notification.id,
                templateId: notification.templateId,
                variables: notification.variables,
                renderedBody,
              },
              tenantId: notification.tenantId,
            });
            success = result.success;
            errorMessage = result.error;
            confirmed = true;
          }
          break;

        case 'sms':
          if (this.smsSender) {
            const to = live
              ? await this.resolveContact('phone', notification)
              : notification.recipientUserId;
            if (to === null) {
              success = false;
              errorMessage = NO_PHONE_ON_FILE;
              break;
            }
            const result = await this.smsSender.send({
              to,
              body: renderedBody,
              tenantId: notification.tenantId,
            });
            success = result.success;
            errorMessage = result.error;
            confirmed = result.mode !== 'sandbox';
          } else {
            // No SMS sender configured: sandbox accept (honesty via delivery-capabilities).
            success = true;
          }
          break;
      }
    } catch (error: unknown) {
      success = false;
      errorMessage = error instanceof Error ? error.message : 'Unknown delivery error';
    }

    if (success && confirmed) {
      await this.repository.updateNotificationStatus(notification.id, notification.tenantId, {
        status: 'delivered',
        deliveredAt: new Date(),
        releaseClaimToken: claimToken,
      });
    } else if (success) {
      // PRC-M308: accepted without a provider (sandbox / no sender). Keep 'sent' with
      // no deliveredAt so inbox and status readers never report a delivery that did not happen.
      await this.repository.updateNotificationStatus(notification.id, notification.tenantId, {
        status: 'sent',
        sentAt: notification.sentAt ?? new Date(),
        deliveredAt: null,
        releaseClaimToken: claimToken,
      });
    } else {
      await this.handleDeliveryFailure(notification, errorMessage ?? 'Delivery failed', claimToken);
    }
  }

  /** PR A T1.8: resolved, non-blank contact for live delivery, or null (fail closed). */
  private async resolveContact(
    kind: 'email' | 'phone',
    notification: NotificationEntity,
  ): Promise<string | null> {
    const resolver = this.config.contactResolver;
    if (!resolver) return null;
    const value = await resolver[kind](notification.tenantId, notification.recipientUserId);
    const trimmed = value?.trim();
    return trimmed ? trimmed : null;
  }

  /**
   * Idempotent handler for durable queue consumers (W2-JOB-01).
   *
   * Re-loads the notification + template and re-attempts delivery. Already
   * delivered/read notifications are no-ops so redelivery after crash is safe.
   *
   * @returns true when delivery was attempted or already complete; false if missing
   */
  async processQueuedDelivery(tenantId: string, notificationId: string): Promise<boolean> {
    const notification = await this.repository.getNotificationById(tenantId, notificationId);
    if (!notification) {
      return false;
    }

    if (notification.status === 'delivered' || notification.status === 'read') {
      return true;
    }

    const template = await this.repository.getTemplateById(tenantId, notification.templateId);
    if (!template) {
      await this.handleDeliveryFailure(
        notification,
        `Template '${notification.templateId}' not found`,
      );
      return true;
    }

    await this.attemptDelivery(notification, template);
    return true;
  }

  /**
   * Handle a delivery failure — either queue for retry or mark as permanently failed.
   *
   * Requirement 22.6: Retry email delivery up to 3 times with exponential backoff.
   *
   * PRC-L333 (owner decision 2026-11-21): `maxRetries` counts retries after the
   * first attempt, so a notification gets up to `maxRetries + 1` attempts.
   * `retryCount` is the number of failed attempts so far.
   */
  private async handleDeliveryFailure(
    notification: NotificationEntity,
    errorMessage: string,
    claimToken?: string,
  ): Promise<void> {
    const newRetryCount = notification.retryCount + 1;

    if (newRetryCount <= notification.maxRetries) {
      // Queue for retry with exponential backoff
      const delayMs = this.calculateBackoffDelay(newRetryCount);

      await this.repository.updateNotificationStatus(notification.id, notification.tenantId, {
        status: 'failed',
        failedAt: new Date(),
        failureReason: errorMessage,
        retryCount: newRetryCount,
        releaseClaimToken: claimToken,
      });

      // Queue for retry via RabbitMQ dead-letter exchange
      if (this.queuePublisher) {
        const updatedNotification = await this.repository.getNotificationById(
          notification.tenantId,
          notification.id,
        );
        if (updatedNotification) {
          await this.queuePublisher.queueForDelivery(updatedNotification, delayMs);
        }
      }
    } else {
      // Max retries exhausted — mark as permanently failed
      await this.repository.updateNotificationStatus(notification.id, notification.tenantId, {
        status: 'failed',
        failedAt: new Date(),
        failureReason: `${errorMessage} (max retries exhausted)`,
        retryCount: newRetryCount,
        releaseClaimToken: claimToken,
      });
    }
  }

  /**
   * Calculate exponential backoff delay.
   * Formula: baseDelay * 2^(retryCount - 1)
   *
   * For baseDelay=1000ms:
   * - Retry 1: 1000ms (1s)
   * - Retry 2: 2000ms (2s)
   * - Retry 3: 4000ms (4s)
   */
  calculateBackoffDelay(retryCount: number): number {
    return this.config.retryBaseDelayMs * Math.pow(2, retryCount - 1);
  }

  // ─── Template Rendering ────────────────────────────────────────────────

  /**
   * Render a template by substituting {{variable}} placeholders with values.
   *
   * Requirement 22.4: Template-based notifications with variable substitution.
   */
  renderTemplate(template: string, variables: Record<string, string>): string {
    return template.replace(/\{\{(\w+)\}\}/g, (match, key: string) => {
      return variables[key] ?? match;
    });
  }

  // ─── Delivery Status ───────────────────────────────────────────────────

  /**
   * Get delivery status for a notification.
   *
   * Requirement 22.5: Track delivery status per notification instance.
   */
  async getDeliveryStatus(tenantId: string, notificationId: string): Promise<NotificationEntity> {
    const notification = await this.repository.getNotificationById(tenantId, notificationId);
    if (!notification) {
      throw new NotFoundError(`Notification '${notificationId}' not found`);
    }
    return notification;
  }

  /**
   * Mark a notification as read (for in-app notifications).
   */
  async markAsRead(tenantId: string, notificationId: string): Promise<NotificationEntity> {
    const notification = await this.repository.getNotificationById(tenantId, notificationId);
    if (!notification) {
      throw new NotFoundError(`Notification '${notificationId}' not found`);
    }

    // PRC-L576: conditional write. An already-read notification is returned unchanged
    // (idempotent; the first read_at is kept) instead of being overwritten. A failed
    // notification gets read_at but keeps status 'failed' (owner decision, option c).
    const updated = await this.repository.markNotificationRead(
      tenantId,
      notificationId,
      new Date(),
    );
    if (updated) return updated;
    const current = await this.repository.getNotificationById(tenantId, notificationId);
    if (!current) {
      throw new NotFoundError(`Notification '${notificationId}' not found`);
    }
    return current;
  }

  /**
   * Get notifications for a user with pagination.
   */
  async getUserNotifications(
    tenantId: string,
    userId: string,
    options: {
      page?: number;
      pageSize?: number;
      status?: DeliveryStatus;
      channel?: DeliveryChannel;
      unread?: 'true' | 'false';
    },
  ): Promise<PaginatedNotifications> {
    return this.repository.getUserNotifications(tenantId, userId, {
      page: options.page ?? 1,
      pageSize: options.pageSize ?? 20,
      status: options.status,
      channel: options.channel,
      unreadOnly: options.unread === 'true',
    });
  }

  // ─── Rule Management ───────────────────────────────────────────────────

  /**
   * Create a notification rule.
   *
   * Requirement 22.2: Configurable notification rules based on entity events,
   * thresholds, and schedules.
   */
  async createRule(
    tenantId: string,
    input: CreateNotificationRuleInput,
  ): Promise<NotificationRuleEntity> {
    // Validate template exists
    const template = await this.repository.getTemplateById(tenantId, input.templateId);
    if (!template) {
      throw new NotFoundError(`Notification template '${input.templateId}' not found`);
    }
    assertRuleChannelsMatchTemplate(input.channels, template);

    const rule: NotificationRuleEntity = {
      id: uuidv4(),
      tenantId,
      name: input.name,
      entityType: input.entityType,
      event: input.event,
      conditions: input.conditions,
      templateId: input.templateId,
      channels: input.channels,
      recipientQuery: input.recipientQuery,
      isActive: input.isActive ?? true,
      schedule: input.schedule ?? null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    return this.repository.createRule(rule);
  }

  /**
   * Update a notification rule.
   */
  async updateRule(
    tenantId: string,
    ruleId: string,
    input: UpdateNotificationRuleInput,
  ): Promise<NotificationRuleEntity> {
    const existing = await this.repository.getRuleById(tenantId, ruleId);
    if (!existing) {
      throw new NotFoundError(`Notification rule '${ruleId}' not found`);
    }

    // If templateId is being updated, validate it exists
    if (input.templateId) {
      const template = await this.repository.getTemplateById(tenantId, input.templateId);
      if (!template) {
        throw new NotFoundError(`Notification template '${input.templateId}' not found`);
      }
    }
    // PRC-L257: a changed template or channel list must stay consistent with each other.
    if (input.templateId || input.channels) {
      const templateId = input.templateId ?? existing.templateId;
      const template = await this.repository.getTemplateById(tenantId, templateId);
      if (!template) {
        throw new NotFoundError(`Notification template '${templateId}' not found`);
      }
      assertRuleChannelsMatchTemplate(input.channels ?? existing.channels, template);
    }

    const updated = await this.repository.updateRule(ruleId, tenantId, {
      ...input,
      updatedAt: new Date(),
    });

    return updated!;
  }

  /**
   * Delete a notification rule.
   */
  async deleteRule(tenantId: string, ruleId: string): Promise<void> {
    const deleted = await this.repository.deleteRule(tenantId, ruleId);
    if (!deleted) {
      throw new NotFoundError(`Notification rule '${ruleId}' not found`);
    }
  }

  /**
   * Get a notification rule by ID.
   */
  async getRule(tenantId: string, ruleId: string): Promise<NotificationRuleEntity> {
    const rule = await this.repository.getRuleById(tenantId, ruleId);
    if (!rule) {
      throw new NotFoundError(`Notification rule '${ruleId}' not found`);
    }
    return rule;
  }

  /**
   * List all notification rules for a tenant.
   */
  async listRules(tenantId: string): Promise<NotificationRuleEntity[]> {
    return this.repository.listRules(tenantId);
  }

  // ─── Rule-Based Triggering ─────────────────────────────────────────────

  /**
   * Process a domain event and trigger matching notification rules.
   *
   * Requirement 22.2: Rule-based triggering on entity events, thresholds, schedules.
   * Requirement 22.3: Deliver to all recipients matching configured role and area criteria.
   *
   * This method is called by the Kafka event consumer when domain events arrive.
   */
  async processEvent(
    tenantId: string,
    entityType: string,
    event: 'create' | 'update' | 'delete' | 'threshold',
    payload: Record<string, unknown>,
  ): Promise<NotificationEntity[]> {
    return (await this.processEventWithReport(tenantId, entityType, event, payload)).notifications;
  }

  /**
   * PRC-M529: like {@link processEvent}, but a failed rule/channel send is reported instead of
   * being swallowed. Other channels and rules still run.
   */
  async processEventWithReport(
    tenantId: string,
    entityType: string,
    event: 'create' | 'update' | 'delete' | 'threshold',
    payload: Record<string, unknown>,
  ): Promise<ProcessEventReport> {
    // Find matching active rules
    const rules = await this.repository.getActiveRulesForEvent(tenantId, entityType, event);

    const allNotifications: NotificationEntity[] = [];
    const failures: RuleSendFailure[] = [];

    for (const rule of rules) {
      // Check if conditions match
      if (!this.evaluateConditions(rule.conditions, payload)) {
        continue;
      }

      // Build variables from payload
      const variables: Record<string, string> = {};
      for (const [key, value] of Object.entries(payload)) {
        if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
          variables[key] = String(value);
        }
      }

      // Send notification on each configured channel
      for (const channel of rule.channels) {
        try {
          const notifications = await this.send(tenantId, {
            channel,
            templateId: rule.templateId,
            recipients: rule.recipientQuery,
            variables,
          });
          allNotifications.push(...notifications);
        } catch (error: unknown) {
          // Continue with the other channels/rules, but report the failure.
          failures.push({
            ruleId: rule.id,
            channel,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }

    return { notifications: allNotifications, failures };
  }

  /**
   * Evaluate rule conditions against event payload.
   * Simple key-value matching: all conditions must match.
   */
  evaluateConditions(
    conditions: Record<string, unknown>,
    payload: Record<string, unknown>,
  ): boolean {
    for (const [key, expectedValue] of Object.entries(conditions)) {
      const actualValue = payload[key];

      if (typeof expectedValue === 'object' && expectedValue !== null) {
        // Support comparison operators
        const ops = expectedValue as Record<string, unknown>;
        if ('$gt' in ops && typeof actualValue === 'number' && typeof ops['$gt'] === 'number') {
          if (actualValue <= ops['$gt']) return false;
        }
        if ('$gte' in ops && typeof actualValue === 'number' && typeof ops['$gte'] === 'number') {
          if (actualValue < ops['$gte']) return false;
        }
        if ('$lt' in ops && typeof actualValue === 'number' && typeof ops['$lt'] === 'number') {
          if (actualValue >= ops['$lt']) return false;
        }
        if ('$lte' in ops && typeof actualValue === 'number' && typeof ops['$lte'] === 'number') {
          if (actualValue > ops['$lte']) return false;
        }
        if ('$eq' in ops) {
          if (actualValue !== ops['$eq']) return false;
        }
        if ('$ne' in ops) {
          if (actualValue === ops['$ne']) return false;
        }
        if ('$in' in ops && Array.isArray(ops['$in'])) {
          if (!ops['$in'].includes(actualValue)) return false;
        }
      } else {
        // Direct equality check
        if (actualValue !== expectedValue) return false;
      }
    }

    return true;
  }

  // ─── Template Management ───────────────────────────────────────────────

  /**
   * Create a notification template.
   */
  async createTemplate(
    tenantId: string,
    input: CreateNotificationTemplateInput,
  ): Promise<NotificationTemplateEntity> {
    const template: NotificationTemplateEntity = {
      id: uuidv4(),
      tenantId,
      name: input.name,
      channel: input.channel,
      subject: input.subject ?? null,
      body: input.body,
      variables: input.variables,
      sensitiveVariables: input.sensitiveVariables ?? [],
      publicVariables: input.publicVariables ?? [],
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    return this.repository.createTemplate(template);
  }

  /**
   * Get a template by ID.
   */
  async getTemplate(tenantId: string, templateId: string): Promise<NotificationTemplateEntity> {
    const template = await this.repository.getTemplateById(tenantId, templateId);
    if (!template) {
      throw new NotFoundError(`Notification template '${templateId}' not found`);
    }
    return template;
  }

  /**
   * List all templates for a tenant.
   */
  async listTemplates(tenantId: string): Promise<NotificationTemplateEntity[]> {
    return this.repository.listTemplates(tenantId);
  }

  // ─── Helpers ───────────────────────────────────────────────────────────

  private getMaxRetriesForChannel(channel: DeliveryChannel): number {
    switch (channel) {
      case 'email':
        return this.config.emailMaxRetries;
      case 'push':
        return this.config.pushMaxRetries;
      case 'webhook':
        return this.config.webhookMaxRetries;
      case 'sms':
        return this.config.smsMaxRetries;
      case 'in_app':
        return 0; // In-app notifications don't need retries
    }
  }

  /**
   * Honesty metadata for channel delivery modes (prefs UI / ops banners).
   * Defaults report sandbox until live SMTP/FCM/Twilio adapters replace the stubs.
   *
   * PRC-L333: follows the same provider-mode policy as `channel-sender-factory.ts`; under
   * `PROVIDER_MODE=live` the env-built senders are the fail-closed live stubs, so report
   * `live` with their notes instead of claiming sandbox delivery.
   */
  getDeliveryCapabilities(env: Record<string, string | undefined> = process.env) {
    if (wantsLiveDelivery(env)) {
      return {
        email: { mode: 'live' as const, honestyNote: LIVE_EMAIL_UNIMPLEMENTED_NOTE },
        push: { mode: 'live' as const, honestyNote: LIVE_PUSH_UNIMPLEMENTED_NOTE },
        sms: { mode: 'live' as const, honestyNote: LIVE_SMS_UNIMPLEMENTED_NOTE },
      };
    }
    return {
      email: {
        mode: 'sandbox' as const,
        honestyNote:
          'Sandbox email — preference toggles and sends are accepted without calling SMTP. Wire SMTP/SendGrid (or equivalent) credentials for production delivery.',
      },
      push: {
        mode: 'sandbox' as const,
        honestyNote:
          'Sandbox push — device registration and sends are accepted without calling FCM/APNs. Wire FCM credentials for production delivery.',
      },
      sms: {
        mode: 'sandbox' as const,
        honestyNote:
          'Sandbox SMS — preference toggles and sends are accepted without calling a carrier. Wire Twilio (or equivalent) credentials for production delivery.',
      },
    };
  }
}
