/**
 * @proctira/backend-fees — fee plans, invoices, sandbox payments, receipts.
 *
 * Persists to parent_fee_* (db/sql/010 + 011) via raw pg + withPgTenant when
 * DATABASE_URL is set; otherwise in-memory. Mounted on api-gateway at `/fees`.
 */

export { feesPlugin, buildSystemMoneyAuditSink } from './fees-plugin.js';
export type { FeesPluginOptions, ParentFeeBinding } from './fees-plugin.js';

export {
  FeesService,
  OnlinePaymentUnavailableError,
  parseReconciliationCsv,
  FEES_REMINDER_SANDBOX_HONESTY_NOTE,
} from './fees-service.js';
export type {
  OnlinePaymentOrder,
  CreateFeePlanInput,
  CreateInvoiceInput,
  RecordPaymentInput,
  CreateFeeStructureInput,
  GenerateInstalmentScheduleInput,
  BulkInvoiceInput,
  ApplyConcessionInput,
  RecordRefundInput,
  IssueCreditNoteInput,
  WriteOffInvoiceInput,
  ReminderChannel,
  ReminderSendAuditEntity,
  ReminderSuppressionEntity,
  AddReminderSuppressionInput,
  SendRemindersInput,
  NettableScholarshipDisbursement,
  ScholarshipDisbursementLookup,
} from './fees-service.js';
export type { ReminderDeliveryPort, ReminderProvider } from './reminder-sandbox.js';
export type {
  FeePlanEntity,
  FeeInvoiceEntity,
  FeePaymentEntity,
  FeeReceiptEntity,
  FeesRepository,
  FeePlanFrequency,
  FeePlanStatus,
  InvoiceStatus,
  PaymentMethod,
  PaymentStatus,
  FeeLedgerEntryEntity,
  LedgerAccount,
  LedgerSide,
  LedgerTrialBalance,
  FeeStructureEntity,
  FeeStructureInstalmentEntity,
  FeeConcessionEntity,
  FeeCreditNoteEntity,
  FeeWriteOffEntity,
  FeeRefundEntity,
} from './fees-repository.js';
export { UnbalancedJournalError, assertJournalBalanced } from './fees-repository.js';

export {
  allocateInstalments,
  allocateByShares,
  concessionDiscountCents,
  remainingRefundableCents,
  assertRefundWithinPaid,
} from './instalment-schedule.js';

export { InMemoryFeesRepository } from './in-memory-repository.js';

export {
  createFeesRepository,
  isPgFeesEnabled,
  resetSharedFeesRepositoryForTests,
} from './create-fees-repository.js';
export {
  PgFeesRepository,
  createPgFeesRepository,
  getSharedFeesPool,
  ensureFeesSchema,
} from './pg-fees-repository.js';

export {
  SandboxPaymentAdapter,
  UnimplementedLivePaymentAdapter,
  OfflineTenderPaymentAdapter,
  createPaymentAdapterFromEnv,
} from './payment-adapter.js';
export type {
  PaymentAdapter,
  ChargeInput,
  ChargeResult,
  OnlineCheckoutInfo,
  OnlineOrderBinding,
  ProviderRefundResult,
} from './payment-adapter.js';
export {
  RazorpayPaymentAdapter,
  RazorpayApiError,
  RazorpayWebhookSignatureError,
  RazorpayMalformedCaptureError,
  loadRazorpayConfigFromEnv,
  resolveRazorpayWebhookConfig,
  parseRazorpayWebhook,
  verifyRazorpayWebhookSignature,
} from './razorpay-payment-adapter.js';
export type {
  RazorpayConfig,
  RazorpayCapturedEvent,
  RazorpayCapturedPayment,
} from './razorpay-payment-adapter.js';
export { settleRazorpayWebhook, RAZORPAY_PSP_ACTOR } from './razorpay-webhook.js';
export type {
  RazorpayOrderResolver,
  RazorpayUnappliedCapture,
  RazorpayUnappliedReason,
  RazorpayWebhookOutcome,
} from './razorpay-webhook.js';

export { assertFeesAccess, hasFeesAccess, normalizeFeesRoles } from './fees-access.js';
export type { FeesAction } from './fees-access.js';

export {
  majorUnitsToCents,
  centsToMajorUnits,
  assertMajorMatchesCents,
  pgIntegerCents,
  pgOptionalIntegerCents,
  pgNumericMajorToCents,
  majorUnitsNumberFromCents,
} from './money-cents.js';
