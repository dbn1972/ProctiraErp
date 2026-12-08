/**
 * @proctira/backend-notification - Notification domain service
 *
 * Provides multi-channel notification delivery with:
 * - Email, in-app, push (FCM), and webhook channels
 * - Template-based notifications with variable substitution
 * - Rule-based triggering on Kafka events (entity events, thresholds, schedules)
 * - Delivery status tracking (sent, delivered, read, failed)
 * - Retry with exponential backoff via RabbitMQ dead-letter exchanges
 *
 * Requirements: 22.1, 22.2, 22.3, 22.4, 22.5, 22.6
 */

// Plugin
export { notificationPlugin } from './notification-plugin.js';
export type { NotificationPluginOptions } from './notification-plugin.js';

// Service
export {
  NotificationService,
  NO_EMAIL_ON_FILE,
  NO_PHONE_ON_FILE,
  sendLimitsFromEnv,
} from './notification-service.js';
export {
  createNotificationRuleConsumer,
  ruleEventAllowListFromEnv,
} from './notification-rule-consumer.js';
export type {
  NotificationRuleConsumer,
  NotificationRuleEventInput,
  RuleConsumerResult,
  RuleTriggerEvent,
} from './notification-rule-consumer.js';
export type {
  EmailSender,
  PushSender,
  WebhookSender,
  SmsSender,
  NotificationQueuePublisher,
  NotificationServiceConfig,
  RecipientContactResolver,
  ProcessEventReport,
  RuleSendFailure,
} from './notification-service.js';

export { createSandboxEmailSender, EMAIL_SANDBOX_HONESTY_NOTE } from './sandbox-email-sender.js';
export { createSandboxPushSender, PUSH_SANDBOX_HONESTY_NOTE } from './sandbox-push-sender.js';
export { createSandboxSmsSender, SMS_SANDBOX_HONESTY_NOTE } from './sandbox-sms-sender.js';
export { createSafeFetchWebhookSender, createWebhookSenderFromEnv } from './webhook-sender.js';
export type { SafeFetchWebhookSenderDeps } from './webhook-sender.js';
export {
  REDACTED_MARKER,
  isSensitiveVariableName,
  redactSensitiveVariables,
  hasSensitiveVariables,
} from './sensitive-variables.js';
export {
  createEmailSenderFromEnv,
  createPushSenderFromEnv,
  createSmsSenderFromEnv,
  createUnimplementedLiveEmailSender,
  createUnimplementedLivePushSender,
  createUnimplementedLiveSmsSender,
  LIVE_EMAIL_UNIMPLEMENTED_NOTE,
  LIVE_PUSH_UNIMPLEMENTED_NOTE,
  LIVE_SMS_UNIMPLEMENTED_NOTE,
} from './channel-sender-factory.js';
export {
  createFcmPushSender,
  createMsg91SmsSender,
  createSesEmailSender,
  loadFcmConfigFromEnv,
  loadMsg91ConfigFromEnv,
  loadSesConfigFromEnv,
  signAwsV4,
} from './live-channel-senders.js';
export type {
  DeviceTokenLookup,
  FcmConfig,
  Msg91Config,
  SesConfig,
} from './live-channel-senders.js';

// Repository
export type {
  NotificationRepository,
  NotificationEntity,
  NotificationRuleEntity,
  NotificationTemplateEntity,
  NotificationQueryOptions,
  PaginatedNotifications,
} from './notification-repository.js';

// In-memory repository (for testing)
export { InMemoryNotificationRepository } from './in-memory-repository.js';

// Prefs / devices
export {
  createNotificationPrefsStore,
  createPgNotificationPrefsStore,
  defaultPreferences,
  InMemoryNotificationPrefsStore,
  isPgNotificationPrefsEnabled,
  MANDATORY_CATEGORY_CHANNELS,
  isMandatoryChannel,
  applyMandatoryChannels,
} from './prefs-store.js';
export type {
  CategoryPreference,
  DigestFrequency,
  NotificationCategory,
  NotificationChannel as PreferenceNotificationChannel,
  NotificationDevice,
  NotificationPreferencesData,
  NotificationPrefsStore,
  QuietHours,
} from './prefs-store.js';

export { createNotificationStack } from './create-notification-stack.js';
export type { NotificationStack } from './create-notification-stack.js';
export {
  createPgNotificationRepository,
  ensureNotificationSchema,
  HybridNotificationRepository,
  isPgNotificationEnabled,
} from './pg-notification-repository.js';

// Schemas
export {
  DeliveryChannelSchema,
  DeliveryStatusSchema,
  PrioritySchema,
  RecipientQuerySchema,
  SendNotificationSchema,
  CreateNotificationRuleSchema,
  UpdateNotificationRuleSchema,
  CreateNotificationTemplateSchema,
  GetUserNotificationsQuerySchema,
  NotificationIdParamsSchema,
  RuleIdParamsSchema,
  NotificationRecordResponseSchema,
  NotificationRuleResponseSchema,
  NotificationRuleEventSchema,
} from './schemas.js';
export type {
  DeliveryChannel,
  DeliveryStatus,
  Priority,
  RecipientQuery,
  SendNotificationInput,
  CreateNotificationRuleInput,
  UpdateNotificationRuleInput,
  CreateNotificationTemplateInput,
  GetUserNotificationsQuery,
  NotificationIdParams,
  RuleIdParams,
  NotificationRecordResponse,
  NotificationRuleResponse,
  NotificationRuleEvent,
} from './schemas.js';

// Routes
export { registerNotificationRoutes } from './routes.js';
export type { NotificationRoutesOptions } from './routes.js';

// Durable delivery queue spine (W2-JOB-01)
export { QueueNotificationDeliveryPublisher } from './queue-notification-publisher.js';
export type { NotificationDeliveryJobPayload } from './queue-notification-publisher.js';
export { createNotificationDeliveryPublisherFromEnv } from './notification-delivery-publisher-factory.js';
export type { NotificationDeliveryPublisherHandle } from './notification-delivery-publisher-factory.js';
export { createNotificationDeliveryWorker } from './notification-delivery-worker.js';
export type {
  NotificationDeliveryWorker,
  NotificationDeliveryWorkerOptions,
  NotificationDeliveryProcessor,
  NotificationDeliveryWorkerLogger,
} from './notification-delivery-worker.js';

// Default Templates (using {{brand_name}} variable substitution)
export {
  DEFAULT_TEMPLATES,
  welcomeEmailTemplate,
  passwordResetEmailTemplate,
  enrollmentConfirmationEmailTemplate,
  absenceAlertEmailTemplate,
  transferNotificationEmailTemplate,
  pushWelcomeTemplate,
  pushAbsenceAlertTemplate,
  pushAssessmentResultTemplate,
  inAppWelcomeTemplate,
  inAppWorkflowAssignedTemplate,
  inAppCertificationExpiryTemplate,
} from './templates/index.js';
export type { DefaultTemplate } from './templates/index.js';

export {
  normalizeNotificationRoles,
  hasNotificationAccess,
  assertNotificationAccess,
  isNotificationStaffPath,
  notificationActionForPath,
} from './notification-access.js';
export type { NotificationAction } from './notification-access.js';
export {
  notificationRequestRoles,
  notificationHasUser,
  requireNotificationAction,
  enforceNotificationRouteAccess,
} from './notification-http-guard.js';
