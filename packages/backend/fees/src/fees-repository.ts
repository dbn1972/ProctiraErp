import type { PgQueryable } from '@proctira/database';

import type { ReminderSendAuditEntity, ReminderSuppressionEntity } from './reminder-sandbox.js';
/**
 * Fees / finance repository interfaces (plans, invoices, payments, receipts).
 * Tables: parent_fee_* from db/sql/010 + 011.
 */

export type InvoiceStatus = 'open' | 'paid' | 'void' | 'overdue' | 'written_off';
export type PaymentMethod = 'sandbox' | 'upi' | 'card' | 'cash';
export type PaymentStatus = 'pending' | 'succeeded' | 'failed';
export type FeePlanFrequency = 'once' | 'term' | 'month' | 'year';
export type FeePlanStatus = 'active' | 'archived';

export interface FeePlanEntity {
  id: string;
  tenantId: string;
  code: string;
  name: string;
  description: string;
  amountCents: number;
  currency: string;
  frequency: FeePlanFrequency;
  status: FeePlanStatus;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface FeeInvoiceEntity {
  id: string;
  tenantId: string;
  studentId: string;
  planId: string | null;
  title: string;
  description: string;
  amountCents: number;
  currency: string;
  status: InvoiceStatus;
  dueAt: Date | null;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
  invoiceNumber: string | null;
  structureId: string | null;
  classId: string | null;
  gradeId: string | null;
  /**
   * PRT-T10-2: SHA-256 of the caller's subject and Idempotency-Key, unique per tenant
   * (db/sql/398). Null for invoices created without a key (bulk runs, imports).
   */
  idempotencyKey?: string | null;
}

export interface FeePaymentEntity {
  id: string;
  invoiceId: string;
  tenantId: string;
  payerUserId: string;
  amountCents: number;
  method: PaymentMethod;
  status: PaymentStatus;
  paidAt: Date;
  /** W2-FIN-02: optional client/PSP event key; unique per tenant when set. */
  idempotencyKey: string | null;
  createdAt: Date;
}

export interface FeeReceiptEntity {
  id: string;
  tenantId: string;
  paymentId: string;
  invoiceId: string;
  receiptNumber: string;
  amountCents: number;
  currency: string;
  issuedAt: Date;
  createdAt: Date;
}

// ─── Double-entry ledger (G-718) ─────────────────────────────────────────────

export type LedgerAccount = 'accounts_receivable' | 'cash' | 'fee_revenue' | 'bad_debt_expense';
export type LedgerSide = 'debit' | 'credit';

export interface FeeLedgerEntryEntity {
  id: string;
  tenantId: string;
  /** Groups the balanced legs of one financial event. */
  journalId: string;
  invoiceId: string;
  paymentId: string | null;
  receiptId: string | null;
  account: LedgerAccount;
  side: LedgerSide;
  amountCents: number;
  currency: string;
  memo: string | null;
  postedBy: string | null;
  postedAt: Date;
  createdAt: Date;
}

export interface LedgerTrialBalance {
  tenantId: string;
  debitCents: number;
  creditCents: number;
  /** Per-account net (debit − credit). */
  accounts: Record<LedgerAccount, number>;
}

/** Thrown when a journal's debits and credits do not balance. */
/** PRC-M248: list pagination (offset cursor). */
export interface FeesPageRequest {
  limit: number;
  offset: number;
}
export const FEES_DEFAULT_PAGE_LIMIT = 50;
export const FEES_MAX_PAGE_LIMIT = 200;

/**
 * PRC-M247: thrown by recordPaymentOnInvoice when the idempotency key already
 * has a payment (found under the lock or via the unique index); the service
 * turns it into an idempotent replay.
 */
export class PaymentIdempotencyReplay extends Error {
  constructor(readonly payment: FeePaymentEntity) {
    super('Idempotent payment replay');
    this.name = 'PaymentIdempotencyReplay';
  }
}

export class UnbalancedJournalError extends Error {
  constructor(journalId: string, debitCents: number, creditCents: number) {
    super(
      `Fee ledger journal ${journalId} is unbalanced (debit ${debitCents} <> credit ${creditCents})`,
    );
    this.name = 'UnbalancedJournalError';
  }
}

export function assertJournalBalanced(
  entries: ReadonlyArray<Pick<FeeLedgerEntryEntity, 'journalId' | 'side' | 'amountCents'>>,
): void {
  const byJournal = new Map<string, { debit: number; credit: number }>();
  for (const e of entries) {
    const acc = byJournal.get(e.journalId) ?? { debit: 0, credit: 0 };
    if (e.amountCents <= 0) throw new Error('Ledger amountCents must be > 0');
    acc[e.side] += e.amountCents;
    byJournal.set(e.journalId, acc);
  }
  for (const [journalId, { debit, credit }] of byJournal) {
    if (debit !== credit) throw new UnbalancedJournalError(journalId, debit, credit);
  }
}

export type FeeStructureStatus = 'active' | 'archived';
export type ConcessionKind = 'percent' | 'amount';
export type ConcessionStatus = 'pending' | 'approved' | 'rejected';
export type RefundStatus = 'pending' | 'posted' | 'rejected';
export type AdjustmentStatus = 'posted' | 'voided';

export interface FeeStructureEntity {
  id: string;
  tenantId: string;
  institutionId: string | null;
  academicPeriodId: string | null;
  gradeId: string | null;
  classId: string | null;
  category: string;
  term: string | null;
  code: string;
  name: string;
  amountCents: number;
  currency: string;
  status: FeeStructureStatus;
  /** Inclusive validity start (W1-DATA-07). */
  validFrom: string;
  /** Inclusive validity end; null = open-ended (W1-DATA-07). */
  validTo: string | null;
  /** W1-DATA-07 append-only version (non-overlapping per code). */
  version: number;
  /** Prior fee structure version this row supersedes. */
  supersedesId: string | null;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface FeeStructureComponentEntity {
  id: string;
  tenantId: string;
  structureId: string;
  name: string;
  amountCents: number;
  createdAt: Date;
}

export interface FeeStructureInstalmentEntity {
  id: string;
  tenantId: string;
  structureId: string;
  sequence: number;
  amountCents: number;
  dueOffsetDays: number;
  label: string;
  createdAt: Date;
}

export interface FeeConcessionEntity {
  id: string;
  tenantId: string;
  studentId: string;
  structureId: string;
  invoiceId: string | null;
  kind: ConcessionKind;
  percent: number | null;
  amountCents: number | null;
  reason: string;
  /** W2-FIN-09: stable scholarship disbursement key for netting idempotency. */
  sourceDisbursementId: string | null;
  approverId: string | null;
  status: ConcessionStatus;
  createdBy: string | null;
  createdAt: Date;
  /** PRC-M202: fee_ledger_entries journal that posted this adjustment (NULL on legacy rows). */
  journalId?: string | null;
}

export interface FeeCreditNoteEntity {
  id: string;
  tenantId: string;
  invoiceId: string;
  amountCents: number;
  reason: string;
  status: AdjustmentStatus;
  createdBy: string | null;
  createdAt: Date;
  /** PRC-M202: fee_ledger_entries journal that posted this adjustment (NULL on legacy rows). */
  journalId?: string | null;
}

export interface FeeWriteOffEntity {
  id: string;
  tenantId: string;
  invoiceId: string;
  amountCents: number;
  reason: string;
  status: AdjustmentStatus;
  createdBy: string | null;
  createdAt: Date;
  /** PRC-M202: fee_ledger_entries journal that posted this adjustment (NULL on legacy rows). */
  journalId?: string | null;
}

export interface FeeRefundEntity {
  id: string;
  tenantId: string;
  invoiceId: string;
  paymentId: string | null;
  amountCents: number;
  reason: string;
  status: RefundStatus;
  createdBy: string | null;
  createdAt: Date;
  /** PRC-M202: fee_ledger_entries journal that posted this adjustment (NULL on legacy rows). */
  journalId?: string | null;
}

export interface FeeReconciliationBatchEntity {
  id: string;
  tenantId: string;
  filename: string;
  matchedCount: number;
  unmatchedCount: number;
  createdBy: string | null;
  createdAt: Date;
  /** PRC-M251: sha256 of the normalised CSV; a re-import of the same content is idempotent. */
  contentHash?: string | null;
}

export type ReconExceptionStatus = 'none' | 'open' | 'resolved' | 'ignored';

export interface FeeReconciliationRowEntity {
  id: string;
  tenantId: string;
  batchId: string;
  invoiceNumber: string;
  amountCents: number;
  matched: boolean;
  invoiceId: string | null;
  note: string | null;
  exceptionStatus: ReconExceptionStatus;
  resolvedBy: string | null;
  resolvedAt: Date | null;
  resolutionNote: string | null;
  createdAt: Date;
  /** PRC-M251: bank side of the matching key (UTR, amount, value date). */
  bankReference?: string | null;
  /** YYYY-MM-DD as on the bank statement. */
  valueDate?: string | null;
  /** PRC-M251: the succeeded payment a matched line reconciles (once only). */
  paymentId?: string | null;
}

/** PRC-L107: documents numbered from a per-tenant counter (db/sql/324). */
export type FeeDocumentKind = 'invoice' | 'receipt';

/** Invoice balance read under row lock (W3-RACE-03). */
export interface InvoicePaymentBalance {
  invoice: FeeInvoiceEntity;
  paidCents: number;
  remainingCents: number;
  /** PRC-L107: next per-tenant document number, drawn in the payment transaction. */
  nextDocumentNumber: (kind: FeeDocumentKind) => Promise<number>;
}

/** PRC-H058: invoice snapshot + money totals read while the invoice row is locked. */
export interface LockedInvoiceBalance {
  invoice: FeeInvoiceEntity;
  /** Sum of succeeded payments. */
  paidCents: number;
  /** Sum of posted refunds. */
  refundedCents: number;
}

/** Atomic payment settlement payload produced while the invoice row is locked. */
export interface RecordPaymentOnInvoiceSettlement {
  paymentAmountCents: number;
  payment: Omit<FeePaymentEntity, 'createdAt'>;
  receipt: Omit<FeeReceiptEntity, 'createdAt'>;
  ledgerEntries: Omit<FeeLedgerEntryEntity, 'createdAt'>[];
  invoiceStatus: InvoiceStatus;
}

/**
 * PRC-L306: money-movement audit event emitted inside the locked transaction.
 * Carries amounts and before/after status only (no PII).
 */
export interface FeesMoneyAuditEvent {
  kind:
    | 'refund'
    | 'credit_note'
    | 'write_off'
    | 'void'
    | 'concession_approve'
    | 'concession_reject'
    | 'scholarship_netting'
    | 'scholarship_netting_reversal';
  entityId: string;
  /** Null when no invoice was touched (credit reserved / rejected without a target). */
  invoiceId: string | null;
  amountCents: number;
  beforeStatus: string;
  afterStatus: string;
}
/**
 * PRC-L306: called on the transaction-bound repository before COMMIT. A throw
 * rolls the whole money movement back (same contract as payment appendAuditInTxn).
 */
export type FeesMoneyAuditSink = (tx: FeesRepository, event: FeesMoneyAuditEvent) => Promise<void>;
export interface FeesRepository {
  /**
   * PRC-L306: the open transaction client when this repository is bound to a
   * tenant transaction (Pg), else null (in-memory / unbound).
   */
  transactionClient?(): PgQueryable | null;
  /**
   * Post one or more balanced journals atomically. Implementations MUST
   * reject unbalanced journals (in-memory: {@link assertJournalBalanced};
   * Postgres: deferred constraint trigger at COMMIT).
   */
  postLedgerEntries(
    entries: Omit<FeeLedgerEntryEntity, 'createdAt'>[],
  ): Promise<FeeLedgerEntryEntity[]>;
  listLedgerForInvoice(tenantId: string, invoiceId: string): Promise<FeeLedgerEntryEntity[]>;
  trialBalance(tenantId: string): Promise<LedgerTrialBalance>;

  createFeePlan(data: Omit<FeePlanEntity, 'createdAt' | 'updatedAt'>): Promise<FeePlanEntity>;
  listFeePlans(tenantId: string): Promise<FeePlanEntity[]>;
  findFeePlanById(id: string, tenantId: string): Promise<FeePlanEntity | null>;

  createInvoice(data: Omit<FeeInvoiceEntity, 'createdAt' | 'updatedAt'>): Promise<FeeInvoiceEntity>;
  listInvoicesForTenant(tenantId: string): Promise<FeeInvoiceEntity[]>;
  listInvoicesForStudentIds(tenantId: string, studentIds: string[]): Promise<FeeInvoiceEntity[]>;
  findInvoiceById(id: string, tenantId: string): Promise<FeeInvoiceEntity | null>;
  findInvoiceByNumber(tenantId: string, invoiceNumber: string): Promise<FeeInvoiceEntity | null>;
  findInvoiceForStructureStudent(
    tenantId: string,
    structureId: string,
    studentId: string,
  ): Promise<FeeInvoiceEntity | null>;
  updateInvoice(
    id: string,
    tenantId: string,
    data: Partial<Pick<FeeInvoiceEntity, 'status' | 'amountCents'>>,
  ): Promise<FeeInvoiceEntity | null>;
  /**
   * AIT-T06-006: accounts-receivable balance (debit − credit) per invoice from the
   * ledger legs posted before `asOf`. Invoices with no leg before `asOf` are absent.
   */
  receivableByInvoiceAsOf(tenantId: string, asOf: Date): Promise<Map<string, number>>;
  /**
   * ENROLLED students of a class or grade. AIT-T06-003: with `academicPeriodId`, only
   * enrolments of that period (a rollover leaves previous-year rows ENROLLED).
   */
  listStudentIdsForScope(
    tenantId: string,
    scope: {
      classId?: string | null;
      gradeId?: string | null;
      academicPeriodId?: string | null;
    },
  ): Promise<string[]>;
  /**
   * PRC-M087: true only when `classId` is a live row of the tenant's
   * `classes` table (not a timetable section id).
   */
  classExists(tenantId: string, classId: string): Promise<boolean>;

  createFeeStructure(
    data: Omit<FeeStructureEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<FeeStructureEntity>;
  /** W1-DATA-07: narrow/close valid_to only (never reopen/extend via this path). */
  closeFeeStructureValidTo(
    tenantId: string,
    id: string,
    validTo: string,
  ): Promise<FeeStructureEntity | null>;
  listFeeStructures(tenantId: string, options?: { asOf?: string }): Promise<FeeStructureEntity[]>;
  findFeeStructureById(id: string, tenantId: string): Promise<FeeStructureEntity | null>;
  replaceStructureInstalments(
    tenantId: string,
    structureId: string,
    rows: Omit<FeeStructureInstalmentEntity, 'createdAt'>[],
  ): Promise<FeeStructureInstalmentEntity[]>;
  listStructureInstalments(
    tenantId: string,
    structureId: string,
  ): Promise<FeeStructureInstalmentEntity[]>;
  replaceStructureComponents(
    tenantId: string,
    structureId: string,
    rows: Omit<FeeStructureComponentEntity, 'createdAt'>[],
  ): Promise<FeeStructureComponentEntity[]>;
  listStructureComponents(
    tenantId: string,
    structureId: string,
  ): Promise<FeeStructureComponentEntity[]>;

  createConcession(data: Omit<FeeConcessionEntity, 'createdAt'>): Promise<FeeConcessionEntity>;
  findConcessionForStudentStructure(
    tenantId: string,
    studentId: string,
    structureId: string,
  ): Promise<FeeConcessionEntity | null>;
  listConcessions(tenantId: string): Promise<FeeConcessionEntity[]>;
  /** PRC-M250: set-based bulk-invoice lookups (one query each, not per student). */
  listInvoicedStudentIdsForStructure(
    tenantId: string,
    structureId: string,
    studentIds: string[],
  ): Promise<Set<string>>;
  listActiveConcessionsForStructure(
    tenantId: string,
    structureId: string,
    studentIds: string[],
  ): Promise<FeeConcessionEntity[]>;
  updateConcession(
    id: string,
    tenantId: string,
    data: Partial<Pick<FeeConcessionEntity, 'invoiceId' | 'status' | 'approverId' | 'journalId'>>,
  ): Promise<FeeConcessionEntity | null>;
  findConcessionById(id: string, tenantId: string): Promise<FeeConcessionEntity | null>;
  findConcessionBySourceDisbursementId(
    tenantId: string,
    sourceDisbursementId: string,
  ): Promise<FeeConcessionEntity | null>;
  /**
   * F-D2: every netting row for one scholarship disbursement (one per credited invoice),
   * oldest first, including reversed (`rejected`) rows.
   */
  listConcessionsBySourceDisbursementId(
    tenantId: string,
    sourceDisbursementId: string,
  ): Promise<FeeConcessionEntity[]>;

  createCreditNote(data: Omit<FeeCreditNoteEntity, 'createdAt'>): Promise<FeeCreditNoteEntity>;
  listCreditNotesForInvoice(tenantId: string, invoiceId: string): Promise<FeeCreditNoteEntity[]>;
  listCreditNotesForTenant(tenantId: string): Promise<FeeCreditNoteEntity[]>;

  createWriteOff(data: Omit<FeeWriteOffEntity, 'createdAt'>): Promise<FeeWriteOffEntity>;
  listWriteOffsForInvoice(tenantId: string, invoiceId: string): Promise<FeeWriteOffEntity[]>;
  listWriteOffsForTenant(tenantId: string): Promise<FeeWriteOffEntity[]>;

  createRefund(data: Omit<FeeRefundEntity, 'createdAt'>): Promise<FeeRefundEntity>;
  listRefundsForInvoice(tenantId: string, invoiceId: string): Promise<FeeRefundEntity[]>;
  listRefundsForTenant(tenantId: string): Promise<FeeRefundEntity[]>;

  createReconciliationBatch(
    data: Omit<FeeReconciliationBatchEntity, 'createdAt'>,
  ): Promise<FeeReconciliationBatchEntity>;
  createReconciliationRows(
    rows: Omit<FeeReconciliationRowEntity, 'createdAt'>[],
  ): Promise<FeeReconciliationRowEntity[]>;
  listReconciliationBatches(tenantId: string): Promise<FeeReconciliationBatchEntity[]>;
  /** PRC-M251: the batch already imported with this content hash, if any. */
  findReconciliationBatchByContentHash(
    tenantId: string,
    contentHash: string,
  ): Promise<FeeReconciliationBatchEntity | null>;
  /** PRC-M251: matched rows that already reconcile one of these payments or bank lines. */
  listMatchedReconciliationRows(
    tenantId: string,
    filter: { paymentIds: string[]; bankReferences: string[] },
  ): Promise<FeeReconciliationRowEntity[]>;
  listReconciliationRows(tenantId: string, batchId: string): Promise<FeeReconciliationRowEntity[]>;
  findReconciliationRowById(
    tenantId: string,
    rowId: string,
  ): Promise<FeeReconciliationRowEntity | null>;
  updateReconciliationRow(
    tenantId: string,
    rowId: string,
    data: Partial<
      Pick<
        FeeReconciliationRowEntity,
        'exceptionStatus' | 'resolvedBy' | 'resolvedAt' | 'resolutionNote' | 'note'
      >
    >,
  ): Promise<FeeReconciliationRowEntity | null>;

  /**
   * Lock the invoice row, read succeeded payment total, run `build`, then persist
   * payment + receipt + ledger + invoice status in the same transaction (Pg: FOR UPDATE).
   *
   * W1-SEC-10: optional `appendAuditInTxn` runs on the same client before COMMIT
   * so a forced audit failure rolls back the payment write.
   */
  recordPaymentOnInvoice(
    tenantId: string,
    invoiceId: string,
    build: (balance: InvoicePaymentBalance) => Promise<RecordPaymentOnInvoiceSettlement>,
    options?: {
      /**
       * PRC-M247: re-check this key under the invoice lock (before the status
       * check and before `build` charges). A hit throws PaymentIdempotencyReplay.
       */
      idempotencyKey?: string | null;
      appendAuditInTxn?: (
        client: PgQueryable,
        settled: {
          invoice: FeeInvoiceEntity;
          payment: FeePaymentEntity;
          receipt: FeeReceiptEntity;
        },
      ) => Promise<void>;
    },
  ): Promise<{
    invoice: FeeInvoiceEntity;
    payment: FeePaymentEntity;
    receipt: FeeReceiptEntity;
  }>;

  /**
   * PRC-H058: run `fn` in ONE tenant transaction with no invoice lock. Every
   * repository call made through `tx` shares the transaction; any throw rolls
   * all of them back (e.g. invoice row + issuance journal).
   */
  runInTransaction<T>(tenantId: string, fn: (tx: FeesRepository) => Promise<T>): Promise<T>;
  /**
   * PRC-L107: next value of the tenant's invoice or receipt counter (1, 2, ...).
   * Call it on a transaction-bound repository so the number commits or rolls
   * back with the document that uses it.
   */
  nextDocumentNumber(tenantId: string, kind: FeeDocumentKind): Promise<number>;

  /**
   * PRC-H058: lock the invoice row (Pg: SELECT … FOR UPDATE), compute succeeded
   * payment and posted refund totals by SQL SUM under the lock, then run `fn`
   * with a transaction-bound repository. Check + row write + ledger journal +
   * invoice update commit or roll back together, and concurrent money movements
   * on the same invoice serialize.
   */
  withInvoiceLock<T>(
    tenantId: string,
    invoiceId: string,
    fn: (tx: FeesRepository, locked: LockedInvoiceBalance) => Promise<T>,
  ): Promise<T>;
  /**
   * F-D1/F-D2: run `fn` in ONE tenant transaction holding an exclusive per-disbursement
   * lock (Pg: transaction-scoped advisory lock), so concurrent nettings or reversals of
   * the same scholarship disbursement serialize. `fn` may take invoice locks through
   * `tx.withInvoiceLock` (always disbursement lock first, then invoice lock).
   */
  withScholarshipDisbursementLock<T>(
    tenantId: string,
    disbursementId: string,
    fn: (tx: FeesRepository) => Promise<T>,
  ): Promise<T>;

  // PRC-M248: per-invoice / bounded reads (no tenant-wide scans on hot paths).
  listPaymentsForInvoice(tenantId: string, invoiceId: string): Promise<FeePaymentEntity[]>;
  findReceiptByPaymentId(tenantId: string, paymentId: string): Promise<FeeReceiptEntity | null>;
  listReceiptsForInvoiceIds(tenantId: string, invoiceIds: string[]): Promise<FeeReceiptEntity[]>;
  /** SUM(amount) of succeeded payments per invoice (SQL aggregate). */
  sumSucceededPaymentsByInvoice(
    tenantId: string,
    invoiceIds: string[],
  ): Promise<Map<string, number>>;
  /** Newest first; returns up to `page.limit + 1` rows. */
  listInvoicesPage(tenantId: string, page: FeesPageRequest): Promise<FeeInvoiceEntity[]>;
  /**
   * PRT-T01-2: one page (newest first) of the tenant's invoices, optionally of one
   * status, plus the filtered total, for page/pageSize list screens.
   */
  listInvoicesOffsetPage(
    tenantId: string,
    page: FeesPageRequest & { status?: string },
  ): Promise<{ data: FeeInvoiceEntity[]; totalItems: number }>;
  listPaymentsPage(tenantId: string, page: FeesPageRequest): Promise<FeePaymentEntity[]>;
  listReceiptsPage(tenantId: string, page: FeesPageRequest): Promise<FeeReceiptEntity[]>;

  createPayment(data: Omit<FeePaymentEntity, 'createdAt'>): Promise<FeePaymentEntity>;
  listPaymentsForTenant(tenantId: string): Promise<FeePaymentEntity[]>;
  findPaymentById(id: string, tenantId: string): Promise<FeePaymentEntity | null>;
  findPaymentByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<FeePaymentEntity | null>;
  /** PRT-T10-2: the invoice a keyed create already stored, if any. */
  findInvoiceByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<FeeInvoiceEntity | null>;

  createReceipt(data: Omit<FeeReceiptEntity, 'createdAt'>): Promise<FeeReceiptEntity>;
  listReceiptsForTenant(tenantId: string): Promise<FeeReceiptEntity[]>;
  findReceiptById(id: string, tenantId: string): Promise<FeeReceiptEntity | null>;

  /** W2-FIN-06 durable dunning state */
  listReminderSuppressions(tenantId: string): Promise<ReminderSuppressionEntity[]>;
  createReminderSuppression(data: ReminderSuppressionEntity): Promise<ReminderSuppressionEntity>;
  deleteReminderSuppression(tenantId: string, suppressionId: string): Promise<boolean>;
  listReminderSendAudits(tenantId: string): Promise<ReminderSendAuditEntity[]>;
  createReminderSendAudit(data: ReminderSendAuditEntity): Promise<ReminderSendAuditEntity>;
}
