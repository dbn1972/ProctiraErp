export { privacyPlugin, readPrivacyJobStuckMinutes } from './privacy-plugin.js';
export { CompositeCorrectionApplier } from './correction-applier.js';
export type { CorrectionApplier, CorrectionTarget } from './correction-applier.js';
export {
  PgTableCorrectionApplier,
  createStudentCorrectionApplier,
  createStaffCorrectionApplier,
} from './pg-correction-appliers.js';
export type { PrivacyPluginOptions } from './privacy-plugin.js';
export { PrivacyExecutorNotConfiguredError, PrivacyService } from './privacy-service.js';
export type {
  DestructiveDeleteGuard,
  PrivacyRequestContext,
  PrivacyServiceOptions,
} from './privacy-service.js';
export type {
  AnonymizationJobEntity,
  CorrectionRequestEntity,
  ErasureRequestEntity,
  LegalHoldEntity,
  ListPage,
  OffboardChecklistItem,
  PrivacyAuditDirective,
  PrivacyRepository,
  PrivacyTxnAuditClient,
  PrivacyTxnAuditEvent,
  PrivacyTxnAuditPort,
  StuckPrivacyJobRef,
  TenantOffboardJobEntity,
} from './privacy-repository.js';
export { InMemoryPrivacyRepository } from './in-memory-repository.js';
export {
  getSharedInMemoryPrivacyRepository,
  resetSharedInMemoryPrivacyRepositoryForTests,
} from './shared-store.js';
export { createPrivacyRepository, isPgPrivacyEnabled } from './create-privacy-repository.js';
export type { CreatePrivacyRepositoryOptions } from './create-privacy-repository.js';
export {
  PgPrivacyRepository,
  getSharedPrivacyPool,
  ensurePrivacySchema,
} from './pg-privacy-repository.js';
export {
  LegalHoldScopeEnum,
  ErasureStatusEnum,
  ErasureRequestTypeEnum,
  CorrectionStatusEnum,
  AnonymizationJobStatusEnum,
  OffboardJobStatusEnum,
  PlaceLegalHoldSchema,
  CreateErasureRequestSchema,
  CreateCorrectionRequestSchema,
  RequestTenantOffboardSchema,
} from './schemas.js';
export type {
  LegalHoldScope,
  ErasureStatus,
  ErasureRequestType,
  CorrectionStatus,
  AnonymizationJobStatus,
  OffboardJobStatus,
  PlaceLegalHoldInput,
  CreateErasureRequestInput,
  CreateCorrectionRequestInput,
  RequestTenantOffboardInput,
} from './schemas.js';
export { registerPrivacyRoutes } from './routes.js';
export type { PrivacyRoutesOptions } from './routes.js';
export { RecordingPrivacyAuditPort, NoopPrivacyAuditPort } from './privacy-audit.js';
export type { PrivacyAuditPort, PrivacyAuditEvent } from './privacy-audit.js';
export {
  RecordingSubjectAnonymizer,
  ResidualTenantWipeExecutor,
  DEFAULT_OFFBOARD_DOMAINS,
} from './subject-anonymizer.js';
export type {
  SubjectAnonymizer,
  TenantWipeExecutor,
  AnonymizeSubjectInput,
  AnonymizeSubjectResult,
  TenantWipeInput,
  TenantWipeDomainResult,
} from './subject-anonymizer.js';
export {
  QueuePrivacyAnonymizationPublisher,
  QueuePrivacyOffboardPublisher,
} from './queue-privacy-publisher.js';
export type {
  PrivacyAnonymizationPublisher,
  PrivacyOffboardPublisher,
  PrivacyAnonymizationJobPayload,
  PrivacyTenantOffboardJobPayload,
} from './queue-privacy-publisher.js';
export { createPrivacyQueuePublishersFromEnv } from './privacy-queue-factory.js';
export type { PrivacyQueueHandle } from './privacy-queue-factory.js';
export { createPrivacyAnonymizationWorker, createPrivacyOffboardWorker } from './privacy-worker.js';
export type {
  PrivacyWorker,
  PrivacyWorkerLogger,
  PrivacyAnonymizationProcessor,
  PrivacyOffboardProcessor,
} from './privacy-worker.js';
export {
  COMMUNICATION_RETENTION_TABLES,
  createCommunicationRetentionScheduler,
  DEFAULT_COMMUNICATION_RETENTION_MONTHS,
  purgeExpiredCommunicationLogs,
  readCommunicationRetentionMonths,
} from './communication-retention.js';
export type {
  CommunicationRetentionResult,
  CommunicationRetentionScheduler,
} from './communication-retention.js';
export {
  createConsentRetentionScheduler,
  DEFAULT_CONSENT_RETENTION_YEARS,
  purgeExpiredConsentRecords,
  readConsentRetentionYears,
} from './consent-retention.js';
export type { ConsentRetentionResult, ConsentRetentionScheduler } from './consent-retention.js';
export {
  createWebhookPayloadRetentionScheduler,
  DEFAULT_WEBHOOK_PAYLOAD_RETENTION_DAYS,
  purgeExpiredWebhookPayloads,
  readWebhookPayloadRetentionDays,
} from './webhook-payload-retention.js';
export type {
  WebhookPayloadRetentionResult,
  WebhookPayloadRetentionScheduler,
} from './webhook-payload-retention.js';
export {
  ERASURE_REAPPLY_ACTOR,
  listCompletedErasures,
  reapplyCompletedErasures,
} from './erasure-reapply.js';
export type {
  AnonymizationJobRunner,
  CompletedErasure,
  ErasureReapplyOutcome,
} from './erasure-reapply.js';
export {
  PgDomainSubjectAnonymizer,
  PgTenantWipeExecutor,
  classifyWipeTable,
  createStudentPhotoAnonymizer,
  defaultDomainAnonymizers,
  readFinanceHealthErasureMode,
  studentGuardianLinksAnonymizer,
  studentSiblingsAnonymizer,
  examinationRegistrationsAnonymizer,
} from './domain-anonymizers.js';
export {
  SUBJECT_LINK_COLUMNS,
  SUBJECT_LINK_REGISTRY,
  TENANT_WIPE_REGISTRY,
  subjectKindFor,
  tenantWipeDisposition,
} from './tenant-data-registry.js';
export type {
  SubjectKind,
  SubjectLink,
  SubjectLinkHandling,
  TenantWipeDisposition,
} from './tenant-data-registry.js';
export type {
  DomainSubjectAnonymizer,
  FinanceHealthErasureMode,
  ObjectEraser,
} from './domain-anonymizers.js';
