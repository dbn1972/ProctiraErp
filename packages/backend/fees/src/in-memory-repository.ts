/**
 * In-memory fees repository (unit tests / gateway without DATABASE_URL).
 */
import { BusinessRuleError, NotFoundError } from '@proctira/common';
import type { PgQueryable } from '@proctira/database';

import {
  assertJournalBalanced,
  type FeeConcessionEntity,
  type FeeInvoiceEntity,
  type FeeLedgerEntryEntity,
  type FeePaymentEntity,
  type FeePlanEntity,
  type FeeReceiptEntity,
  type FeeReconciliationBatchEntity,
  type FeeReconciliationRowEntity,
  type FeeCreditNoteEntity,
  type FeeDocumentKind,
  type FeeRefundEntity,
  type FeeWriteOffEntity,
  type FeeStructureComponentEntity,
  type FeeStructureEntity,
  type FeeStructureInstalmentEntity,
  type FeesRepository,
  type InvoicePaymentBalance,
  type LockedInvoiceBalance,
  type LedgerAccount,
  type LedgerTrialBalance,
  type RecordPaymentOnInvoiceSettlement,
  PaymentIdempotencyReplay,
  type FeesPageRequest,
} from './fees-repository.js';
import type { ReminderSendAuditEntity, ReminderSuppressionEntity } from './reminder-sandbox.js';

export class InMemoryFeesRepository implements FeesRepository {
  private readonly reminderSuppressions: ReminderSuppressionEntity[] = [];
  private readonly reminderSendAudits: ReminderSendAuditEntity[] = [];
  private plans: FeePlanEntity[] = [];
  private invoices: FeeInvoiceEntity[] = [];
  private payments: FeePaymentEntity[] = [];
  private receipts: FeeReceiptEntity[] = [];
  private ledger: FeeLedgerEntryEntity[] = [];
  private structures: FeeStructureEntity[] = [];
  private components: FeeStructureComponentEntity[] = [];
  private instalments: FeeStructureInstalmentEntity[] = [];
  private concessions: FeeConcessionEntity[] = [];
  private refunds: FeeRefundEntity[] = [];
  private creditNotes: FeeCreditNoteEntity[] = [];
  private writeOffs: FeeWriteOffEntity[] = [];
  private reconBatches: FeeReconciliationBatchEntity[] = [];
  private reconRows: FeeReconciliationRowEntity[] = [];
  private classRoster = new Map<string, string[]>();
  private readonly invoicePaymentChains = new Map<string, Promise<unknown>>();

  private runSerializedOnInvoice<T>(
    tenantId: string,
    invoiceId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const key = `${tenantId}:${invoiceId}`;
    const prev = this.invoicePaymentChains.get(key) ?? Promise.resolve();
    const result = prev.catch(() => undefined).then(fn);
    this.invoicePaymentChains.set(key, result);
    return result.finally(() => {
      if (this.invoicePaymentChains.get(key) === result) {
        this.invoicePaymentChains.delete(key);
      }
    });
  }

  /**
   * PRC-H058: all-or-nothing semantics for the in-memory adapter — snapshot the
   * mutable financial collections and restore them when `fn` throws.
   */
  private async runAtomically<T>(fn: () => Promise<T>): Promise<T> {
    const snapshot = {
      invoices: this.invoices.map((r) => ({ ...r })),
      payments: this.payments.map((r) => ({ ...r })),
      receipts: this.receipts.map((r) => ({ ...r })),
      ledger: this.ledger.map((r) => ({ ...r })),
      concessions: this.concessions.map((r) => ({ ...r })),
      refunds: this.refunds.map((r) => ({ ...r })),
      creditNotes: this.creditNotes.map((r) => ({ ...r })),
      writeOffs: this.writeOffs.map((r) => ({ ...r })),
      structures: this.structures.map((r) => ({ ...r })),
      instalments: this.instalments.map((r) => ({ ...r })),
    };
    try {
      return await fn();
    } catch (error) {
      this.invoices = snapshot.invoices;
      this.payments = snapshot.payments;
      this.receipts = snapshot.receipts;
      this.ledger = snapshot.ledger;
      this.concessions = snapshot.concessions;
      this.refunds = snapshot.refunds;
      this.creditNotes = snapshot.creditNotes;
      this.writeOffs = snapshot.writeOffs;
      this.structures = snapshot.structures;
      this.instalments = snapshot.instalments;
      throw error;
    }
  }

  async runInTransaction<T>(_tenantId: string, fn: (tx: FeesRepository) => Promise<T>): Promise<T> {
    return this.runAtomically(() => fn(this));
  }

  private readonly documentSequences = new Map<string, number>();

  async nextDocumentNumber(tenantId: string, kind: FeeDocumentKind): Promise<number> {
    const key = `${tenantId}:${kind}`;
    const next = (this.documentSequences.get(key) ?? 0) + 1;
    this.documentSequences.set(key, next);
    return next;
  }

  async withInvoiceLock<T>(
    tenantId: string,
    invoiceId: string,
    fn: (tx: FeesRepository, locked: LockedInvoiceBalance) => Promise<T>,
  ): Promise<T> {
    return this.runSerializedOnInvoice(tenantId, invoiceId, () =>
      this.runAtomically(async () => {
        const invoice = this.invoices.find((i) => i.id === invoiceId && i.tenantId === tenantId);
        if (!invoice) {
          throw new NotFoundError(`Invoice with id '${invoiceId}' not found`);
        }
        const paidCents = this.payments
          .filter(
            (p) => p.tenantId === tenantId && p.invoiceId === invoiceId && p.status === 'succeeded',
          )
          .reduce((sum, p) => sum + p.amountCents, 0);
        const refundedCents = this.refunds
          .filter(
            (r) => r.tenantId === tenantId && r.invoiceId === invoiceId && r.status === 'posted',
          )
          .reduce((sum, r) => sum + r.amountCents, 0);
        return fn(this, { invoice: { ...invoice }, paidCents, refundedCents });
      }),
    );
  }

  async withScholarshipDisbursementLock<T>(
    tenantId: string,
    disbursementId: string,
    fn: (tx: FeesRepository) => Promise<T>,
  ): Promise<T> {
    // Same serialization chain as invoice locks, under a key that cannot clash with an
    // invoice id.
    return this.runSerializedOnInvoice(tenantId, `scholarship-disbursement:${disbursementId}`, () =>
      this.runAtomically(() => fn(this)),
    );
  }

  /** Test helper — students billed when bulk-invoicing a class/grade. */
  seedClassRoster(
    tenantId: string,
    scope: { classId?: string | null; gradeId?: string | null; academicPeriodId?: string | null },
    studentIds: string[],
  ): void {
    if (scope.classId) this.knownClasses.add(`${tenantId}:${scope.classId}`);
    const key = `${tenantId}:${scope.classId ?? ''}:${scope.gradeId ?? ''}`;
    this.classRoster.set(scope.academicPeriodId ? `${key}:${scope.academicPeriodId}` : key, [
      ...studentIds,
    ]);
  }

  // ─── Double-entry ledger (G-718) ──────────────────────────────────────────

  async postLedgerEntries(
    entries: Omit<FeeLedgerEntryEntity, 'createdAt'>[],
  ): Promise<FeeLedgerEntryEntity[]> {
    assertJournalBalanced(entries);
    const now = new Date();
    const rows = entries.map((e) => ({ ...e, createdAt: now }));
    this.ledger.push(...rows);
    return rows.map((r) => ({ ...r }));
  }

  async listLedgerForInvoice(tenantId: string, invoiceId: string): Promise<FeeLedgerEntryEntity[]> {
    return this.ledger
      .filter((e) => e.tenantId === tenantId && e.invoiceId === invoiceId)
      .sort((a, b) => a.postedAt.getTime() - b.postedAt.getTime());
  }

  async trialBalance(tenantId: string): Promise<LedgerTrialBalance> {
    const accounts: Record<LedgerAccount, number> = {
      accounts_receivable: 0,
      cash: 0,
      fee_revenue: 0,
      bad_debt_expense: 0,
    };
    let debitCents = 0;
    let creditCents = 0;
    for (const e of this.ledger) {
      if (e.tenantId !== tenantId) continue;
      if (e.side === 'debit') {
        debitCents += e.amountCents;
        accounts[e.account] += e.amountCents;
      } else {
        creditCents += e.amountCents;
        accounts[e.account] -= e.amountCents;
      }
    }
    return { tenantId, debitCents, creditCents, accounts };
  }

  async createFeePlan(
    data: Omit<FeePlanEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<FeePlanEntity> {
    const now = new Date();
    const entity: FeePlanEntity = { ...data, createdAt: now, updatedAt: now };
    this.plans.push(entity);
    return entity;
  }

  async listFeePlans(tenantId: string): Promise<FeePlanEntity[]> {
    return this.plans.filter((plan) => plan.tenantId === tenantId);
  }

  async findFeePlanById(id: string, tenantId: string): Promise<FeePlanEntity | null> {
    return this.plans.find((plan) => plan.id === id && plan.tenantId === tenantId) ?? null;
  }

  async createInvoice(
    data: Omit<FeeInvoiceEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<FeeInvoiceEntity> {
    // PRT-T10-2: same rule as uq_parent_fee_invoices_tenant_idempotency (db/sql/398).
    if (
      data.idempotencyKey &&
      this.invoices.some(
        (i) => i.tenantId === data.tenantId && i.idempotencyKey === data.idempotencyKey,
      )
    ) {
      throw Object.assign(new Error('duplicate invoice idempotency key'), {
        code: '23505',
        constraint: 'uq_parent_fee_invoices_tenant_idempotency',
      });
    }
    const now = new Date();
    const entity: FeeInvoiceEntity = {
      ...data,
      idempotencyKey: data.idempotencyKey ?? null,
      invoiceNumber: data.invoiceNumber ?? null,
      structureId: data.structureId ?? null,
      classId: data.classId ?? null,
      gradeId: data.gradeId ?? null,
      createdAt: now,
      updatedAt: now,
    };
    this.invoices.push(entity);
    return entity;
  }

  async listInvoicesForTenant(tenantId: string): Promise<FeeInvoiceEntity[]> {
    return this.invoices.filter((invoice) => invoice.tenantId === tenantId);
  }
  async findInvoiceByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<FeeInvoiceEntity | null> {
    return (
      this.invoices.find((i) => i.tenantId === tenantId && i.idempotencyKey === idempotencyKey) ??
      null
    );
  }

  async listInvoicesForStudentIds(
    tenantId: string,
    studentIds: string[],
  ): Promise<FeeInvoiceEntity[]> {
    if (studentIds.length === 0) return [];
    const idSet = new Set(studentIds);
    return this.invoices.filter(
      (invoice) => invoice.tenantId === tenantId && idSet.has(invoice.studentId),
    );
  }

  async findInvoiceById(id: string, tenantId: string): Promise<FeeInvoiceEntity | null> {
    return (
      this.invoices.find((invoice) => invoice.id === id && invoice.tenantId === tenantId) ?? null
    );
  }

  async findInvoiceByNumber(
    tenantId: string,
    invoiceNumber: string,
  ): Promise<FeeInvoiceEntity | null> {
    return (
      this.invoices.find(
        (invoice) => invoice.tenantId === tenantId && invoice.invoiceNumber === invoiceNumber,
      ) ?? null
    );
  }

  async findInvoiceForStructureStudent(
    tenantId: string,
    structureId: string,
    studentId: string,
  ): Promise<FeeInvoiceEntity | null> {
    return (
      this.invoices.find(
        (invoice) =>
          invoice.tenantId === tenantId &&
          invoice.structureId === structureId &&
          invoice.studentId === studentId &&
          invoice.status !== 'void',
      ) ?? null
    );
  }

  async updateInvoice(
    id: string,
    tenantId: string,
    data: Partial<Pick<FeeInvoiceEntity, 'status' | 'amountCents'>>,
  ): Promise<FeeInvoiceEntity | null> {
    const index = this.invoices.findIndex(
      (invoice) => invoice.id === id && invoice.tenantId === tenantId,
    );
    if (index === -1) return null;
    const updated: FeeInvoiceEntity = {
      ...this.invoices[index]!,
      ...data,
      updatedAt: new Date(),
    };
    this.invoices[index] = updated;
    return updated;
  }

  /** Classes known to this in-memory tenant (seeded or implied by a roster). */
  private readonly knownClasses = new Set<string>();
  seedClass(tenantId: string, classId: string): void {
    this.knownClasses.add(`${tenantId}:${classId}`);
  }
  async classExists(tenantId: string, classId: string): Promise<boolean> {
    return this.knownClasses.has(`${tenantId}:${classId}`);
  }

  async listStudentIdsForScope(
    tenantId: string,
    scope: { classId?: string | null; gradeId?: string | null; academicPeriodId?: string | null },
  ): Promise<string[]> {
    const key = `${tenantId}:${scope.classId ?? ''}:${scope.gradeId ?? ''}`;
    // AIT-T06-003: a roster seeded for the period wins; a roster seeded without a
    // period stands for enrolments whose period the test does not model.
    if (scope.academicPeriodId) {
      const forPeriod = this.classRoster.get(`${key}:${scope.academicPeriodId}`);
      if (forPeriod) return forPeriod;
    }
    return this.classRoster.get(key) ?? [];
  }

  async createFeeStructure(
    data: Omit<FeeStructureEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<FeeStructureEntity> {
    const now = new Date();
    const entity: FeeStructureEntity = {
      ...data,
      validFrom: data.validFrom ?? now.toISOString().slice(0, 10),
      validTo: data.validTo ?? null,
      version: data.version ?? 1,
      supersedesId: data.supersedesId ?? null,
      createdAt: now,
      updatedAt: now,
    };
    // Non-overlapping active windows for the same code.
    for (const row of this.structures) {
      if (row.tenantId !== entity.tenantId || row.code !== entity.code) continue;
      if (row.status !== 'active' || entity.status !== 'active') continue;
      const aTo = row.validTo ?? '9999-12-31';
      const bTo = entity.validTo ?? '9999-12-31';
      if (row.validFrom <= bTo && entity.validFrom <= aTo) {
        throw new Error(
          `fee_structures version overlap for code ${entity.code} (conflicts with ${row.id})`,
        );
      }
    }
    this.structures.push(entity);
    return entity;
  }

  async closeFeeStructureValidTo(
    tenantId: string,
    id: string,
    validTo: string,
  ): Promise<FeeStructureEntity | null> {
    const index = this.structures.findIndex((row) => row.id === id && row.tenantId === tenantId);
    if (index === -1) return null;
    const current = this.structures[index]!;
    if (current.validTo != null && validTo > current.validTo) {
      throw new Error(
        'fee_structures valid_to can only narrow; insert a successor version to extend',
      );
    }
    if (validTo < current.validFrom) {
      throw new Error('fee_structures valid_to must be on or after valid_from');
    }
    const updated: FeeStructureEntity = { ...current, validTo, updatedAt: new Date() };
    this.structures[index] = updated;
    return { ...updated };
  }

  async listFeeStructures(
    tenantId: string,
    options?: { asOf?: string },
  ): Promise<FeeStructureEntity[]> {
    return this.structures.filter((row) => {
      if (row.tenantId !== tenantId) return false;
      if (!options?.asOf) return true;
      if (row.validFrom > options.asOf) return false;
      if (row.validTo && row.validTo < options.asOf) return false;
      return true;
    });
  }

  async findFeeStructureById(id: string, tenantId: string): Promise<FeeStructureEntity | null> {
    return this.structures.find((row) => row.id === id && row.tenantId === tenantId) ?? null;
  }

  async replaceStructureInstalments(
    tenantId: string,
    structureId: string,
    rows: Omit<FeeStructureInstalmentEntity, 'createdAt'>[],
  ): Promise<FeeStructureInstalmentEntity[]> {
    this.instalments = this.instalments.filter(
      (row) => !(row.tenantId === tenantId && row.structureId === structureId),
    );
    const now = new Date();
    const created = rows.map((row) => ({ ...row, createdAt: now }));
    this.instalments.push(...created);
    return created.map((row) => ({ ...row }));
  }

  async listStructureInstalments(
    tenantId: string,
    structureId: string,
  ): Promise<FeeStructureInstalmentEntity[]> {
    return this.instalments
      .filter((row) => row.tenantId === tenantId && row.structureId === structureId)
      .sort((a, b) => a.sequence - b.sequence);
  }

  async replaceStructureComponents(
    tenantId: string,
    structureId: string,
    rows: Omit<FeeStructureComponentEntity, 'createdAt'>[],
  ): Promise<FeeStructureComponentEntity[]> {
    this.components = this.components.filter(
      (row) => !(row.tenantId === tenantId && row.structureId === structureId),
    );
    const now = new Date();
    const created = rows.map((row) => ({ ...row, createdAt: now }));
    this.components.push(...created);
    return created.map((row) => ({ ...row }));
  }

  async listStructureComponents(
    tenantId: string,
    structureId: string,
  ): Promise<FeeStructureComponentEntity[]> {
    return this.components.filter(
      (row) => row.tenantId === tenantId && row.structureId === structureId,
    );
  }

  async createConcession(
    data: Omit<FeeConcessionEntity, 'createdAt'>,
  ): Promise<FeeConcessionEntity> {
    const entity: FeeConcessionEntity = { ...data, createdAt: new Date() };
    this.concessions.push(entity);
    return entity;
  }

  async findConcessionForStudentStructure(
    tenantId: string,
    studentId: string,
    structureId: string,
  ): Promise<FeeConcessionEntity | null> {
    return (
      this.concessions.find(
        (row) =>
          row.tenantId === tenantId &&
          row.studentId === studentId &&
          row.structureId === structureId &&
          row.status !== 'rejected',
      ) ?? null
    );
  }

  async listInvoicedStudentIdsForStructure(
    tenantId: string,
    structureId: string,
    studentIds: string[],
  ): Promise<Set<string>> {
    const wanted = new Set(studentIds);
    return new Set(
      this.invoices
        .filter(
          (i) =>
            i.tenantId === tenantId &&
            i.structureId === structureId &&
            i.status !== 'void' &&
            wanted.has(i.studentId),
        )
        .map((i) => i.studentId),
    );
  }

  async listActiveConcessionsForStructure(
    tenantId: string,
    structureId: string,
    studentIds: string[],
  ): Promise<FeeConcessionEntity[]> {
    const wanted = new Set(studentIds);
    return this.concessions.filter(
      (c) =>
        c.tenantId === tenantId &&
        c.structureId === structureId &&
        c.status !== 'rejected' &&
        wanted.has(c.studentId),
    );
  }

  async listConcessions(tenantId: string): Promise<FeeConcessionEntity[]> {
    return this.concessions.filter((row) => row.tenantId === tenantId);
  }

  async findConcessionById(id: string, tenantId: string): Promise<FeeConcessionEntity | null> {
    return this.concessions.find((row) => row.id === id && row.tenantId === tenantId) ?? null;
  }

  async findConcessionBySourceDisbursementId(
    tenantId: string,
    sourceDisbursementId: string,
  ): Promise<FeeConcessionEntity | null> {
    return (
      this.concessions.find(
        (row) => row.tenantId === tenantId && row.sourceDisbursementId === sourceDisbursementId,
      ) ?? null
    );
  }

  async listConcessionsBySourceDisbursementId(
    tenantId: string,
    sourceDisbursementId: string,
  ): Promise<FeeConcessionEntity[]> {
    return this.concessions.filter(
      (row) => row.tenantId === tenantId && row.sourceDisbursementId === sourceDisbursementId,
    );
  }

  async updateConcession(
    id: string,
    tenantId: string,
    data: Partial<Pick<FeeConcessionEntity, 'invoiceId' | 'status' | 'approverId' | 'journalId'>>,
  ): Promise<FeeConcessionEntity | null> {
    const index = this.concessions.findIndex((row) => row.id === id && row.tenantId === tenantId);
    if (index === -1) return null;
    const updated = { ...this.concessions[index]!, ...data };
    this.concessions[index] = updated;
    return updated;
  }

  async createCreditNote(
    data: Omit<FeeCreditNoteEntity, 'createdAt'>,
  ): Promise<FeeCreditNoteEntity> {
    const entity: FeeCreditNoteEntity = { ...data, createdAt: new Date() };
    this.creditNotes.push(entity);
    return entity;
  }

  async listCreditNotesForInvoice(
    tenantId: string,
    invoiceId: string,
  ): Promise<FeeCreditNoteEntity[]> {
    return this.creditNotes.filter(
      (row) => row.tenantId === tenantId && row.invoiceId === invoiceId,
    );
  }

  async listCreditNotesForTenant(tenantId: string): Promise<FeeCreditNoteEntity[]> {
    return this.creditNotes.filter((row) => row.tenantId === tenantId);
  }

  async createWriteOff(data: Omit<FeeWriteOffEntity, 'createdAt'>): Promise<FeeWriteOffEntity> {
    const entity: FeeWriteOffEntity = { ...data, createdAt: new Date() };
    this.writeOffs.push(entity);
    return entity;
  }

  async listWriteOffsForInvoice(tenantId: string, invoiceId: string): Promise<FeeWriteOffEntity[]> {
    return this.writeOffs.filter((row) => row.tenantId === tenantId && row.invoiceId === invoiceId);
  }

  async listWriteOffsForTenant(tenantId: string): Promise<FeeWriteOffEntity[]> {
    return this.writeOffs.filter((row) => row.tenantId === tenantId);
  }

  async createRefund(data: Omit<FeeRefundEntity, 'createdAt'>): Promise<FeeRefundEntity> {
    const entity: FeeRefundEntity = { ...data, createdAt: new Date() };
    this.refunds.push(entity);
    return entity;
  }

  async listRefundsForInvoice(tenantId: string, invoiceId: string): Promise<FeeRefundEntity[]> {
    return this.refunds.filter((row) => row.tenantId === tenantId && row.invoiceId === invoiceId);
  }

  async listRefundsForTenant(tenantId: string): Promise<FeeRefundEntity[]> {
    return this.refunds.filter((row) => row.tenantId === tenantId);
  }

  async createReconciliationBatch(
    data: Omit<FeeReconciliationBatchEntity, 'createdAt'>,
  ): Promise<FeeReconciliationBatchEntity> {
    const entity: FeeReconciliationBatchEntity = { ...data, createdAt: new Date() };
    this.reconBatches.push(entity);
    return entity;
  }

  async findReconciliationBatchByContentHash(
    tenantId: string,
    contentHash: string,
  ): Promise<FeeReconciliationBatchEntity | null> {
    const found = this.reconBatches.find(
      (b) => b.tenantId === tenantId && b.contentHash === contentHash,
    );
    return found ? { ...found } : null;
  }

  async listMatchedReconciliationRows(
    tenantId: string,
    filter: { paymentIds: string[]; bankReferences: string[] },
  ): Promise<FeeReconciliationRowEntity[]> {
    return this.reconRows
      .filter(
        (r) =>
          r.tenantId === tenantId &&
          r.matched &&
          ((r.paymentId != null && filter.paymentIds.includes(r.paymentId)) ||
            (r.bankReference != null && filter.bankReferences.includes(r.bankReference))),
      )
      .map((r) => ({ ...r }));
  }

  async createReconciliationRows(
    rows: Omit<FeeReconciliationRowEntity, 'createdAt'>[],
  ): Promise<FeeReconciliationRowEntity[]> {
    const now = new Date();
    const created = rows.map((row) => ({ ...row, createdAt: now }));
    this.reconRows.push(...created);
    return created.map((row) => ({ ...row }));
  }

  async listReconciliationBatches(tenantId: string): Promise<FeeReconciliationBatchEntity[]> {
    return this.reconBatches
      .filter((row) => row.tenantId === tenantId)
      .slice()
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  async listReconciliationRows(
    tenantId: string,
    batchId: string,
  ): Promise<FeeReconciliationRowEntity[]> {
    return this.reconRows.filter((row) => row.tenantId === tenantId && row.batchId === batchId);
  }

  async findReconciliationRowById(
    tenantId: string,
    rowId: string,
  ): Promise<FeeReconciliationRowEntity | null> {
    return this.reconRows.find((row) => row.tenantId === tenantId && row.id === rowId) ?? null;
  }

  async updateReconciliationRow(
    tenantId: string,
    rowId: string,
    data: Partial<
      Pick<
        FeeReconciliationRowEntity,
        'exceptionStatus' | 'resolvedBy' | 'resolvedAt' | 'resolutionNote' | 'note'
      >
    >,
  ): Promise<FeeReconciliationRowEntity | null> {
    const idx = this.reconRows.findIndex((row) => row.tenantId === tenantId && row.id === rowId);
    if (idx < 0) return null;
    const current = this.reconRows[idx]!;
    const next = { ...current, ...data };
    this.reconRows[idx] = next;
    return { ...next };
  }

  async recordPaymentOnInvoice(
    tenantId: string,
    invoiceId: string,
    build: (balance: InvoicePaymentBalance) => Promise<RecordPaymentOnInvoiceSettlement>,
    options?: {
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
  }> {
    return this.runSerializedOnInvoice(tenantId, invoiceId, async () => {
      const invoice = this.invoices.find(
        (row) => row.id === invoiceId && row.tenantId === tenantId,
      );
      if (!invoice) {
        throw new NotFoundError(`Invoice with id '${invoiceId}' not found`);
      }
      if (options?.idempotencyKey) {
        const prior = this.payments.find(
          (p) => p.tenantId === tenantId && p.idempotencyKey === options.idempotencyKey,
        );
        if (prior) throw new PaymentIdempotencyReplay({ ...prior });
      }
      if (invoice.status !== 'open') {
        throw new BusinessRuleError('Invoice is not open for payment');
      }

      const paidCents = this.payments
        .filter(
          (payment) =>
            payment.tenantId === tenantId &&
            payment.invoiceId === invoiceId &&
            payment.status === 'succeeded',
        )
        .reduce((sum, payment) => sum + payment.amountCents, 0);
      const remainingCents = invoice.amountCents - paidCents;
      if (remainingCents <= 0) {
        throw new BusinessRuleError('Invoice has no remaining balance');
      }

      const settlement = await build({
        invoice,
        paidCents,
        remainingCents,
        nextDocumentNumber: (kind) => this.nextDocumentNumber(tenantId, kind),
      });
      if (!Number.isInteger(settlement.paymentAmountCents) || settlement.paymentAmountCents <= 0) {
        throw new BusinessRuleError('Payment amountCents must be a positive integer');
      }
      if (settlement.paymentAmountCents > remainingCents) {
        throw new BusinessRuleError(
          `Payment amountCents ${settlement.paymentAmountCents} exceeds remaining balance ${remainingCents}`,
        );
      }
      assertJournalBalanced(settlement.ledgerEntries);

      const payment = await this.createPayment(settlement.payment);
      const receipt = await this.createReceipt(settlement.receipt);
      await this.postLedgerEntries(settlement.ledgerEntries);
      const updatedInvoice = await this.updateInvoice(invoiceId, tenantId, {
        status: settlement.invoiceStatus,
      });

      // W1-SEC-12: production refuses in-memory fees. Same-txn audit requires PG;
      // memory skips the binder so unit tests keep working without a SQL client.
      if (options?.appendAuditInTxn) {
        // no-op — callers should only attach binders when PgFeesRepository is active
      }

      return { invoice: updatedInvoice!, payment, receipt };
    });
  }

  async createPayment(data: Omit<FeePaymentEntity, 'createdAt'>): Promise<FeePaymentEntity> {
    const entity: FeePaymentEntity = { ...data, createdAt: new Date() };
    this.payments.push(entity);
    return entity;
  }

  async listPaymentsForTenant(tenantId: string): Promise<FeePaymentEntity[]> {
    this.tenantScans += 1;
    return this.payments.filter((payment) => payment.tenantId === tenantId);
  }

  /** Test probe (PRC-M248): count of tenant-wide payment/receipt scans. */
  tenantScans = 0;

  async listPaymentsForInvoice(tenantId: string, invoiceId: string): Promise<FeePaymentEntity[]> {
    return this.payments.filter((p) => p.tenantId === tenantId && p.invoiceId === invoiceId);
  }

  async findReceiptByPaymentId(tenantId: string, paymentId: string) {
    return this.receipts.find((r) => r.tenantId === tenantId && r.paymentId === paymentId) ?? null;
  }

  async listReceiptsForInvoiceIds(tenantId: string, invoiceIds: string[]) {
    const ids = new Set(invoiceIds);
    return this.receipts.filter((r) => r.tenantId === tenantId && ids.has(r.invoiceId));
  }

  async sumSucceededPaymentsByInvoice(tenantId: string, invoiceIds: string[]) {
    const ids = new Set(invoiceIds);
    const out = new Map<string, number>();
    for (const p of this.payments) {
      if (p.tenantId !== tenantId || p.status !== 'succeeded' || !ids.has(p.invoiceId)) continue;
      out.set(p.invoiceId, (out.get(p.invoiceId) ?? 0) + p.amountCents);
    }
    return out;
  }

  async receivableByInvoiceAsOf(tenantId: string, asOf: Date) {
    const out = new Map<string, number>();
    for (const e of this.ledger) {
      if (e.tenantId !== tenantId || e.account !== 'accounts_receivable') continue;
      if (e.postedAt.getTime() >= asOf.getTime()) continue;
      const signed = e.side === 'debit' ? e.amountCents : -e.amountCents;
      out.set(e.invoiceId, (out.get(e.invoiceId) ?? 0) + signed);
    }
    return out;
  }

  async listInvoicesPage(tenantId: string, page: FeesPageRequest) {
    return this.invoices
      .filter((i) => i.tenantId === tenantId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(page.offset, page.offset + page.limit + 1);
  }

  async listInvoicesOffsetPage(tenantId: string, page: FeesPageRequest & { status?: string }) {
    const rows = this.invoices
      .filter((i) => i.tenantId === tenantId && (!page.status || i.status === page.status))
      .sort(
        (a, b) =>
          b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
      );
    return { data: rows.slice(page.offset, page.offset + page.limit), totalItems: rows.length };
  }

  async listPaymentsPage(tenantId: string, page: FeesPageRequest) {
    return this.payments
      .filter((p) => p.tenantId === tenantId)
      .sort((a, b) => b.paidAt.getTime() - a.paidAt.getTime())
      .slice(page.offset, page.offset + page.limit + 1);
  }

  async listReceiptsPage(tenantId: string, page: FeesPageRequest) {
    return this.receipts
      .filter((r) => r.tenantId === tenantId)
      .sort((a, b) => b.issuedAt.getTime() - a.issuedAt.getTime())
      .slice(page.offset, page.offset + page.limit + 1);
  }

  async findPaymentById(id: string, tenantId: string): Promise<FeePaymentEntity | null> {
    return (
      this.payments.find((payment) => payment.id === id && payment.tenantId === tenantId) ?? null
    );
  }

  async findPaymentByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<FeePaymentEntity | null> {
    return (
      this.payments.find(
        (payment) => payment.tenantId === tenantId && payment.idempotencyKey === idempotencyKey,
      ) ?? null
    );
  }

  async createReceipt(data: Omit<FeeReceiptEntity, 'createdAt'>): Promise<FeeReceiptEntity> {
    const entity: FeeReceiptEntity = { ...data, createdAt: new Date() };
    this.receipts.push(entity);
    return entity;
  }

  async listReceiptsForTenant(tenantId: string): Promise<FeeReceiptEntity[]> {
    this.tenantScans += 1;
    return this.receipts.filter((receipt) => receipt.tenantId === tenantId);
  }

  async findReceiptById(id: string, tenantId: string): Promise<FeeReceiptEntity | null> {
    return (
      this.receipts.find((receipt) => receipt.id === id && receipt.tenantId === tenantId) ?? null
    );
  }

  async listReminderSuppressions(tenantId: string): Promise<ReminderSuppressionEntity[]> {
    return this.reminderSuppressions
      .filter((row) => row.tenantId === tenantId)
      .map((row) => ({ ...row }));
  }

  async createReminderSuppression(
    data: ReminderSuppressionEntity,
  ): Promise<ReminderSuppressionEntity> {
    this.reminderSuppressions.push(data);
    return { ...data };
  }

  async deleteReminderSuppression(tenantId: string, suppressionId: string): Promise<boolean> {
    const index = this.reminderSuppressions.findIndex(
      (row) => row.tenantId === tenantId && row.id === suppressionId,
    );
    if (index < 0) return false;
    this.reminderSuppressions.splice(index, 1);
    return true;
  }

  async listReminderSendAudits(tenantId: string): Promise<ReminderSendAuditEntity[]> {
    return this.reminderSendAudits
      .filter((row) => row.tenantId === tenantId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((row) => ({ ...row }));
  }

  async createReminderSendAudit(data: ReminderSendAuditEntity): Promise<ReminderSendAuditEntity> {
    this.reminderSendAudits.push(data);
    return { ...data };
  }
}
