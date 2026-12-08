/**
 * Library service — catalog, circulation, holds, OPAC, and fines (G-916).
 */
import { BusinessRuleError, ConflictError, NotFoundError, ValidationError } from '@proctira/common';
import type { PaginationOptions } from '@proctira/common';
import { v4 as uuidv4 } from 'uuid';

import type { FeesLedgerPort } from './fees-ledger-port.js';
import { createIsbnLookup, normalizeIsbn, type IsbnLookup } from './isbn-lookup.js';
import {
  computeFineCents,
  DEFAULT_CAP_CENTS,
  DEFAULT_CENTS_PER_DAY,
  holdReadyExpiresAt,
  overdueDaysSince,
} from './library-ops.js';
import {
  COPY_ALREADY_ON_LOAN,
  type LibraryCopyEntity,
  type LibraryHoldEntity,
  type LibraryHoldFilter,
  type LibraryItemEntity,
  type LibraryItemFilter,
  type LibraryRepository,
} from './library-repository.js';
import type { AssessFineInput, CheckoutInput, CreateLibraryItemInput } from './schemas.js';

export interface PlaceHoldInput {
  itemId: string;
  patronUserId?: string;
  studentId?: string;
}

export interface LibraryFinesSummary {
  studentId: string;
  openAmountCents: number;
  paidAmountCents: number;
  openCount: number;
  currency: string;
}

export interface LibraryFinesPort {
  summarizeForStudent(tenantId: string, studentId: string): Promise<LibraryFinesSummary>;
}

function copyBarcode(itemId: string, index: number): string {
  return `LIB-${itemId.replace(/-/g, '').slice(0, 8).toUpperCase()}-${String(index).padStart(3, '0')}`;
}

/** PRC-M104: longest loan a clerk may set at checkout. */
export const LIBRARY_MAX_LOAN_DAYS = 180;

/** PRC-M104: a requested due date must be a real instant, not past, within policy. */
export function resolveRequestedDueAt(raw: string, now: Date = new Date()): Date {
  const dueAt = new Date(raw);
  if (Number.isNaN(dueAt.getTime())) {
    throw new ValidationError('Due date is not a valid date');
  }
  if (dueAt.getTime() < now.getTime()) {
    throw new ValidationError('Due date cannot be in the past');
  }
  if (dueAt.getTime() > now.getTime() + LIBRARY_MAX_LOAN_DAYS * 24 * 60 * 60 * 1000) {
    throw new ValidationError(`Due date cannot be more than ${LIBRARY_MAX_LOAN_DAYS} days away`);
  }
  return dueAt;
}

/** PRC-L129 (DR39): most items one borrower may hold at once. */
export interface LibraryLoanLimits {
  /** Loans recorded against a student. */
  student: number;
  /** Loans recorded against a patron user only (staff). */
  staff: number;
}

/** PRC-L129 (DR39): 3 items for students, 10 for staff unless the tenant sets its own. */
export const DEFAULT_LOAN_LIMITS: Readonly<LibraryLoanLimits> = { student: 3, staff: 10 };

export interface LibraryServiceOptions {
  /** PRC-L129: per-tenant loan limits; DEFAULT_LOAN_LIMITS when absent or unset. */
  loanLimits?: (tenantId: string) => Promise<Partial<LibraryLoanLimits> | null>;
  /**
   * PRC-L129: true when `studentId` is a student of `tenantId`. When set, checkout
   * refuses an unknown student before any copy is claimed.
   */
  studentExists?: (tenantId: string, studentId: string) => Promise<boolean>;
}

export class LibraryService implements LibraryFinesPort {
  constructor(
    private readonly repository: LibraryRepository,
    private readonly feesLedger?: FeesLedgerPort | null,
    private readonly isbnLookup: IsbnLookup = createIsbnLookup(),
    private readonly options: LibraryServiceOptions = {},
  ) {}

  /** PRC-L129: refuse an unknown student and a borrower already at the loan limit. */
  private async assertBorrowerMayCheckout(tenantId: string, input: CheckoutInput): Promise<void> {
    if (input.studentId && this.options.studentExists) {
      if (!(await this.options.studentExists(tenantId, input.studentId))) {
        // Same answer for "unknown" and "another tenant's student".
        throw new NotFoundError(`Student with id '${input.studentId}' not found`);
      }
    }
    const configured = (await this.options.loanLimits?.(tenantId)) ?? {};
    const borrower = input.studentId
      ? { studentId: input.studentId }
      : { patronUserId: input.patronUserId ?? '' };
    const limit = input.studentId
      ? (configured.student ?? DEFAULT_LOAN_LIMITS.student)
      : (configured.staff ?? DEFAULT_LOAN_LIMITS.staff);
    const open = await this.repository.countOpenLoans(tenantId, borrower);
    if (open >= limit) {
      throw new BusinessRuleError(
        `Loan limit reached: this borrower already has ${open} of ${limit} items on loan`,
      );
    }
  }

  async lookupIsbn(isbn: string) {
    const result = await this.isbnLookup.lookup(isbn);
    if (!result) {
      throw new NotFoundError(`No catalog metadata for ISBN '${isbn}'`);
    }
    return result;
  }

  async createItem(tenantId: string, input: CreateLibraryItemInput) {
    const copies = input.copies ?? 1;
    const item = await this.repository.createItem({
      id: uuidv4(),
      tenantId,
      // PRC-L130: one catalog row per ISBN per tenant (db/sql/266); compare normalised.
      isbn: input.isbn != null ? normalizeIsbn(input.isbn) : null,
      title: input.title,
      author: input.author ?? null,
      copies,
      available: copies,
      barcode: input.barcode ?? null,
      accessionNo: input.accessionNo ?? null,
      publisher: input.publisher ?? null,
      publishedYear: input.publishedYear ?? null,
      institutionId: input.institutionId ?? null,
    });
    await this.ensureCopies(item, copies);
    return item;
  }

  async importFromIsbn(tenantId: string, isbn: string, copies = 1, institutionId?: string) {
    const meta = await this.lookupIsbn(isbn);
    return this.createItem(tenantId, {
      isbn: meta.isbn,
      title: meta.title,
      author: meta.author ?? undefined,
      copies,
      publisher: meta.publisher ?? undefined,
      publishedYear: meta.publishedYear ?? undefined,
      institutionId,
    });
  }

  async listItems(tenantId: string) {
    return this.repository.listItems(tenantId);
  }

  /** PRC-M294: one page of the catalog. */
  async listItemsPage(tenantId: string, pagination: PaginationOptions, filter?: LibraryItemFilter) {
    return this.repository.listItemsPage(tenantId, pagination, filter);
  }

  async getItem(tenantId: string, id: string) {
    const item = await this.repository.findItemById(id, tenantId);
    if (!item) {
      throw new NotFoundError(`Library item with id '${id}' not found`);
    }
    return item;
  }

  async searchOpac(tenantId: string, query: string) {
    return this.repository.searchItems(tenantId, query);
  }

  async listCopies(tenantId: string, itemId?: string) {
    return this.repository.listCopies(tenantId, itemId);
  }

  async lookupBarcode(tenantId: string, barcode: string) {
    const copy = await this.repository.findCopyByBarcode(tenantId, barcode);
    if (!copy) {
      throw new NotFoundError(`Copy with barcode '${barcode}' not found`);
    }
    const item = await this.repository.findItemById(copy.itemId, tenantId);
    return { copy, item };
  }

  async checkout(tenantId: string, input: CheckoutInput) {
    if (!input.patronUserId && !input.studentId) {
      throw new BusinessRuleError('Either patronUserId or studentId is required');
    }
    await this.assertBorrowerMayCheckout(tenantId, input);

    let copy: LibraryCopyEntity | null = null;
    let item: LibraryItemEntity | null = null;
    // AIT-T05-002: an item checkout may lend any free copy. Concurrent requests
    // read the same list, so the claim below falls through to the next free copy
    // when another checkout won the race for this one.
    let freeCopies: LibraryCopyEntity[] = [];

    if (input.barcode) {
      const found = await this.lookupBarcode(tenantId, input.barcode);
      copy = found.copy;
      item = found.item;
    } else if (input.itemId) {
      item = await this.repository.findItemById(input.itemId, tenantId);
      if (!item) {
        throw new NotFoundError(`Library item with id '${input.itemId}' not found`);
      }
      await this.ensureCopies(item, item.copies);
      const copies = await this.repository.listCopies(tenantId, item.id);
      freeCopies = copies.filter((c) => c.status === 'available');
      copy = freeCopies[0] ?? null;
    } else {
      throw new BusinessRuleError('Either itemId or barcode is required');
    }

    if (!item) {
      throw new NotFoundError('Library item not found');
    }

    let fulfilsReservedHold = false;
    if (copy) {
      await this.expireReadyHolds(tenantId, item.id);
      // A barcode names one copy, so its state decides. An item checkout picked
      // a copy that was free when listed; the claim loop below skips copies lent
      // since then (AIT-T05-002).
      const namedCopy = freeCopies.length === 0;
      if (namedCopy && copy.status === 'on_loan') {
        throw new BusinessRuleError('Copy is already on loan');
      }
      if (namedCopy && copy.status === 'reserved') {
        const reservedCopyId = copy.id;
        const holds = await this.repository.listHolds(tenantId, item.id);
        const ready = holds.find((h) => h.status === 'ready' && h.copyId === reservedCopyId);
        if (ready && !this.holdMatchesPatron(ready, input)) {
          throw new BusinessRuleError('Copy is reserved for another patron');
        }
        if (ready) {
          await this.repository.updateHold(ready.id, tenantId, { status: 'fulfilled' });
        }
        // Availability for a reserved copy was already consumed when the copy was
        // reserved on return, so a hold-fulfilment checkout must not decrement again.
        fulfilsReservedHold = true;
      } else if (item.available <= 0) {
        throw new BusinessRuleError('No copies available for checkout');
      }
    } else if (item.available <= 0) {
      throw new BusinessRuleError('No copies available for checkout');
    }

    const dueAt = input.dueAt
      ? resolveRequestedDueAt(input.dueAt)
      : new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);

    // PRC-M291 / NEW-012: atomically claim one copy (decrement available + flip
    // copy to on_loan) before recording the loan. This replaces the previous
    // read-then-write that let two concurrent checkouts of the last copy both
    // decrement available (double checkout / lost update).
    // AIT-T05-002: on an item checkout, a copy lost to a concurrent checkout is
    // skipped and the next free copy is claimed; any other refusal is final.
    const candidates: Array<LibraryCopyEntity | null> =
      copy && freeCopies.length > 0 ? freeCopies : [copy];
    let claim: Awaited<ReturnType<LibraryRepository['claimCopyForCheckout']>> | null = null;
    for (const candidate of candidates) {
      claim = await this.repository.claimCopyForCheckout({
        tenantId,
        itemId: item.id,
        copyId: candidate?.id ?? null,
        decrementAvailable: !fulfilsReservedHold,
      });
      if (claim.claimed) {
        copy = candidate;
        break;
      }
      if (claim.reason !== COPY_ALREADY_ON_LOAN) break;
    }
    if (!claim || !claim.claimed) {
      throw new BusinessRuleError(`Checkout failed: ${claim?.reason ?? 'no copy claimed'}`);
    }

    const loan = await this.repository.createLoan({
      id: uuidv4(),
      tenantId,
      itemId: item.id,
      copyId: copy?.id ?? null,
      barcode: copy?.barcode ?? input.barcode ?? null,
      patronUserId: input.patronUserId ?? null,
      studentId: input.studentId ?? null,
      checkoutAt: new Date(),
      dueAt,
      returnedAt: null,
      status: 'checked_out',
    });

    return loan;
  }

  async returnLoan(tenantId: string, loanId: string) {
    const loan = await this.repository.findLoanById(loanId, tenantId);
    if (!loan) {
      throw new NotFoundError(`Loan with id '${loanId}' not found`);
    }
    if (loan.status === 'returned') {
      throw new BusinessRuleError('Loan is already returned');
    }

    const updated = await this.repository.updateLoan(loanId, tenantId, {
      returnedAt: new Date(),
      status: 'returned',
    });

    const item = await this.repository.findItemById(loan.itemId, tenantId);
    if (item) {
      await this.expireReadyHolds(tenantId, item.id);
      const copyId =
        loan.copyId ??
        (await this.repository.listCopies(tenantId, item.id)).find((c) => c.status === 'on_loan')
          ?.id;
      const held = copyId ? await this.promoteHoldOrReleaseCopy(tenantId, item.id, copyId) : false;
      if (!held) {
        await this.repository.updateItem(item.id, tenantId, {
          available: Math.min(item.copies, item.available + 1),
        });
      }
    }

    return updated!;
  }

  async returnByBarcode(tenantId: string, barcode: string) {
    const copy = await this.repository.findCopyByBarcode(tenantId, barcode);
    if (!copy) {
      throw new NotFoundError(`Copy with barcode '${barcode}' not found`);
    }
    // PRC-M294: look the open loan up in the repository instead of loading every loan.
    const open = await this.repository.findOpenLoanByCopyId(tenantId, copy.id);
    if (!open) {
      throw new NotFoundError(`No open loan for barcode '${barcode}'`);
    }
    return this.returnLoan(tenantId, open.id);
  }

  /**
   * Extend due date for an open loan (default +14 days from current dueAt or now).
   */
  async renewLoan(tenantId: string, loanId: string, extendDays = 14) {
    const loan = await this.repository.findLoanById(loanId, tenantId);
    if (!loan) {
      throw new NotFoundError(`Loan with id '${loanId}' not found`);
    }
    if (loan.status === 'returned') {
      throw new BusinessRuleError('Cannot renew a returned loan');
    }

    const base = loan.dueAt.getTime() > Date.now() ? loan.dueAt : new Date();
    const dueAt = new Date(base.getTime() + extendDays * 24 * 60 * 60 * 1000);

    const updated = await this.repository.updateLoan(loanId, tenantId, {
      dueAt,
      status: 'checked_out',
    });
    return updated!;
  }

  async listOverdues(tenantId: string) {
    const now = new Date();
    const loans = await this.repository.listLoans(tenantId);
    return loans.filter(
      (loan) => loan.status !== 'returned' && loan.dueAt.getTime() < now.getTime(),
    );
  }

  /** PRC-M294: one page of open loans past their due date (filtered in the repository). */
  async listOverduesPage(tenantId: string, pagination: PaginationOptions) {
    return this.repository.listLoansPage(tenantId, { overdueAt: new Date() }, pagination);
  }

  async listLoans(tenantId: string, studentId?: string) {
    return this.repository.listLoans(tenantId, studentId ? { studentId } : {});
  }

  /** PRC-M294: one page of loans, student/patron filters applied in the repository. */
  async listLoansPage(
    tenantId: string,
    filter: { studentId?: string; patronUserId?: string },
    pagination: PaginationOptions,
  ) {
    return this.repository.listLoansPage(tenantId, filter, pagination);
  }

  /**
   * Student-transfer checklist hook: clear when no open loans remain.
   */
  async getStudentClearance(tenantId: string, studentId: string) {
    // PRC-M294: the student filter runs in the repository.
    const loans = await this.repository.listLoans(tenantId, { studentId });
    const openLoans = loans.filter((loan) => loan.status !== 'returned');
    const overdueCount = openLoans.filter((loan) => loan.dueAt.getTime() < Date.now()).length;

    // PRC-L131: a student with unpaid library fines is not clear for transfer.
    const fines = await this.repository.listFines(tenantId, studentId);
    const openFines = fines.filter((f) => f.status === 'open');
    const openFineAmountCents = openFines.reduce((sum, f) => sum + f.amountCents, 0);

    return {
      studentId,
      clear: openLoans.length === 0 && openFines.length === 0,
      openLoanCount: openLoans.length,
      overdueCount,
      openFineCount: openFines.length,
      openFineAmountCents,
      openLoans,
      checkedAt: new Date(),
    };
  }

  async placeHold(tenantId: string, input: PlaceHoldInput) {
    if (!input.patronUserId && !input.studentId) {
      throw new BusinessRuleError('Either patronUserId or studentId is required');
    }
    const item = await this.repository.findItemById(input.itemId, tenantId);
    if (!item) {
      throw new NotFoundError(`Library item with id '${input.itemId}' not found`);
    }
    await this.expireReadyHolds(tenantId, item.id);
    const fresh = (await this.repository.findItemById(item.id, tenantId)) ?? item;
    if (fresh.available > 0) {
      throw new BusinessRuleError('Copies are available — checkout instead of placing a hold');
    }

    const holds = await this.repository.listHolds(tenantId, item.id);
    const active = holds.filter((h) => h.status === 'queued' || h.status === 'ready');
    const duplicate = active.find((h) => this.holdMatchesPatron(h, input));
    if (duplicate) {
      throw new ConflictError('Patron already has an active hold on this title');
    }
    const queued = active.filter((h) => h.status === 'queued');
    const position = queued.length + 1;

    return this.repository.createHold({
      id: uuidv4(),
      tenantId,
      itemId: item.id,
      copyId: null,
      patronUserId: input.patronUserId ?? null,
      studentId: input.studentId ?? null,
      position,
      status: 'queued',
      expiresAt: null,
    });
  }

  async listHolds(tenantId: string, itemId?: string) {
    if (itemId) {
      await this.expireReadyHolds(tenantId, itemId);
    }
    return this.repository.listHolds(tenantId, itemId);
  }

  /** PRC-M294: one page of holds; expires stale ready holds first when scoped to an item. */
  async listHoldsPage(tenantId: string, filter: LibraryHoldFilter, pagination: PaginationOptions) {
    if (filter.itemId) {
      await this.expireReadyHolds(tenantId, filter.itemId);
    }
    return this.repository.listHoldsPage(tenantId, filter, pagination);
  }

  async cancelHold(tenantId: string, holdId: string) {
    const hold = await this.repository.findHoldById(holdId, tenantId);
    if (!hold) {
      throw new NotFoundError(`Hold with id '${holdId}' not found`);
    }
    if (hold.status === 'fulfilled' || hold.status === 'cancelled') {
      throw new BusinessRuleError(`Hold is already ${hold.status}`);
    }
    const updated = await this.repository.updateHold(holdId, tenantId, {
      status: 'cancelled',
    });
    if (hold.copyId && hold.status === 'ready') {
      const held = await this.promoteHoldOrReleaseCopy(tenantId, hold.itemId, hold.copyId);
      if (!held) {
        const item = await this.repository.findItemById(hold.itemId, tenantId);
        if (item) {
          await this.repository.updateItem(item.id, tenantId, {
            available: Math.min(item.copies, item.available + 1),
          });
        }
      }
    }
    await this.reindexQueued(tenantId, hold.itemId);
    return updated!;
  }

  async getFinePolicy(tenantId: string) {
    const existing = await this.repository.getFinePolicy(tenantId);
    if (existing) return existing;
    // PRC-L131: a GET must be side-effect free. Return the default policy in
    // memory without persisting a row. The policy is only written when staff
    // explicitly PUT it via upsertFinePolicy.
    const now = new Date();
    return {
      id: uuidv4(),
      tenantId,
      centsPerDay: DEFAULT_CENTS_PER_DAY,
      capCents: DEFAULT_CAP_CENTS,
      currency: 'INR',
      createdAt: now,
      updatedAt: now,
    };
  }

  async upsertFinePolicy(
    tenantId: string,
    input: { centsPerDay: number; capCents: number; currency?: string },
  ) {
    const existing = await this.repository.getFinePolicy(tenantId);
    return this.repository.upsertFinePolicy({
      id: existing?.id ?? uuidv4(),
      tenantId,
      centsPerDay: input.centsPerDay,
      capCents: input.capCents,
      currency: input.currency ?? existing?.currency ?? 'INR',
    });
  }

  /**
   * Assess an overdue fine from the tenant policy (per-day rate + cap).
   * Optionally posts to the fees ledger when the G-603 port is wired.
   */
  async assessFine(tenantId: string, actorId: string, input: AssessFineInput) {
    const loan = await this.repository.findLoanById(input.loanId, tenantId);
    if (!loan) {
      throw new NotFoundError(`Loan with id '${input.loanId}' not found`);
    }
    if (!loan.studentId) {
      throw new BusinessRuleError('Fine requires a studentId on the loan');
    }
    const days = overdueDaysSince(loan.dueAt);
    if (days <= 0) {
      throw new BusinessRuleError('Loan is not overdue');
    }

    const existing = await this.repository.findOpenFineForLoan(tenantId, loan.id);
    if (existing) {
      throw new ConflictError('An open fine already exists for this loan');
    }

    const policy = await this.getFinePolicy(tenantId);
    const centsPerDay = input.centsPerDay ?? policy.centsPerDay;
    const capCents = input.capCents ?? policy.capCents;
    const amountCents = input.amountCents ?? computeFineCents(days, centsPerDay, capCents);

    if (amountCents <= 0) {
      throw new BusinessRuleError('Fine amountCents must be positive');
    }

    // PRC-M526: the fine amount is money posted to the student's fee ledger.
    // A library.write clerk must not be able to override the amount above the
    // server-side policy cap. Any explicit override (amountCents/centsPerDay/
    // capCents) is validated against the tenant policy cap; the cap itself may
    // never be raised per-request.
    if (input.capCents !== undefined && input.capCents > policy.capCents) {
      throw new BusinessRuleError(
        `Fine cap ${input.capCents} exceeds the tenant policy cap ${policy.capCents}`,
      );
    }
    if (policy.capCents > 0 && amountCents > policy.capCents) {
      throw new BusinessRuleError(
        `Fine amount ${amountCents} exceeds the tenant policy cap ${policy.capCents}`,
      );
    }

    // PRC-M526: the currency is the tenant policy currency, never a client value.
    const currency = policy.currency;

    const item = await this.repository.findItemById(loan.itemId, tenantId);
    const title = input.title ?? `Library fine — ${item?.title ?? loan.itemId}`;
    const description =
      input.description ??
      `Overdue loan ${loan.id} (${days} day(s) past due ${loan.dueAt.toISOString()})`;

    // PRC-M206: claim the loan's single open-fine slot (db/sql/266
    // library_fines_open_per_loan_uidx) BEFORE posting money. A concurrent second
    // assessment now gets its 409 here, before any fee-ledger invoice exists;
    // previously it posted an invoice first and then hit the unique index, leaving
    // an orphan invoice on the student's ledger.
    let fine = await this.repository.createFine({
      id: uuidv4(),
      tenantId,
      loanId: loan.id,
      studentId: loan.studentId,
      amountCents,
      currency,
      overdueDays: days,
      status: 'open',
      invoiceId: null,
      paidAt: null,
    });

    let invoice: Awaited<ReturnType<FeesLedgerPort['postFineInvoice']>> | null = null;
    if (this.feesLedger) {
      try {
        invoice = await this.feesLedger.postFineInvoice(tenantId, actorId, {
          studentId: loan.studentId,
          title,
          description,
          amountCents,
          currency,
          loanId: loan.id,
        });
      } catch (error) {
        // No invoice was posted: release the claim so the loan can be assessed again.
        await this.repository.deleteUninvoicedOpenFine(fine.id, tenantId);
        throw error;
      }
      fine = (await this.repository.updateFine(fine.id, tenantId, { invoiceId: invoice.id })) ?? {
        ...fine,
        invoiceId: invoice.id,
      };
    }

    return {
      loanId: loan.id,
      studentId: loan.studentId,
      overdueDays: days,
      amountCents,
      invoice,
      fine,
    };
  }

  async listFines(tenantId: string, studentId?: string) {
    return this.repository.listFines(tenantId, studentId);
  }

  /** PRC-M294: one page of fines. */
  async listFinesPage(
    tenantId: string,
    studentId: string | undefined,
    pagination: PaginationOptions,
  ) {
    return this.repository.listFinesPage(tenantId, studentId ? { studentId } : {}, pagination);
  }

  async markFinePaid(
    tenantId: string,
    fineId: string,
    actorId = 'library-system',
    payment?: { paymentMethod: string; reference: string },
  ) {
    const fine = await this.repository.findFineById(fineId, tenantId);
    if (!fine) {
      throw new NotFoundError(`Fine with id '${fineId}' not found`);
    }
    if (fine.status === 'paid') {
      throw new BusinessRuleError('Fine is already paid');
    }
    // PRC-H025: settle the fee-ledger invoice first so the student's dues clear.
    // The local fine is only flipped to 'paid' after the ledger settlement
    // succeeds; if settlement throws, the fine stays open (no silent divergence).
    // Use the real receipt reference supplied by staff (payment method +
    // reference) instead of a synthetic `library-fine:<id>` stand-in.
    if (fine.invoiceId && this.feesLedger?.settleFineInvoice) {
      const reference = payment
        ? `${payment.paymentMethod}:${payment.reference}`
        : `library-fine:${fine.id}`;
      await this.feesLedger.settleFineInvoice(tenantId, actorId, {
        invoiceId: fine.invoiceId,
        amountCents: fine.amountCents,
        reference,
      });
    }
    const updated = await this.repository.updateFine(fineId, tenantId, {
      status: 'paid',
      paidAt: new Date(),
    });
    return updated!;
  }

  async summarizeForStudent(tenantId: string, studentId: string): Promise<LibraryFinesSummary> {
    const fines = await this.repository.listFines(tenantId, studentId);
    const open = fines.filter((f) => f.status === 'open');
    const paid = fines.filter((f) => f.status === 'paid');
    return {
      studentId,
      openAmountCents: open.reduce((sum, f) => sum + f.amountCents, 0),
      paidAmountCents: paid.reduce((sum, f) => sum + f.amountCents, 0),
      openCount: open.length,
      currency: fines[0]?.currency ?? 'INR',
    };
  }

  private holdMatchesPatron(
    hold: LibraryHoldEntity,
    input: { patronUserId?: string; studentId?: string },
  ): boolean {
    if (input.studentId && hold.studentId === input.studentId) return true;
    if (input.patronUserId && hold.patronUserId === input.patronUserId) return true;
    return false;
  }

  private async ensureCopies(item: LibraryItemEntity, count: number): Promise<void> {
    const existing = await this.repository.listCopies(item.tenantId, item.id);
    if (existing.length >= count) return;
    for (let i = existing.length + 1; i <= count; i += 1) {
      const barcode = copyBarcode(item.id, i);
      await this.repository.createCopy({
        id: uuidv4(),
        tenantId: item.tenantId,
        itemId: item.id,
        barcode,
        accessionNo: barcode,
        status: 'available',
      });
    }
  }

  private async expireReadyHolds(tenantId: string, itemId: string): Promise<void> {
    const now = Date.now();
    const holds = await this.repository.listHolds(tenantId, itemId);
    for (const hold of holds) {
      if (hold.status === 'ready' && hold.expiresAt && hold.expiresAt.getTime() < now) {
        await this.repository.updateHold(hold.id, tenantId, { status: 'expired' });
        if (hold.copyId) {
          const held = await this.promoteHoldOrReleaseCopy(tenantId, itemId, hold.copyId);
          if (!held) {
            const item = await this.repository.findItemById(itemId, tenantId);
            if (item) {
              await this.repository.updateItem(item.id, tenantId, {
                available: Math.min(item.copies, item.available + 1),
              });
            }
          }
        }
      }
    }
    await this.reindexQueued(tenantId, itemId);
  }

  private async promoteHoldOrReleaseCopy(
    tenantId: string,
    itemId: string,
    copyId: string,
  ): Promise<boolean> {
    const holds = await this.repository.listHolds(tenantId, itemId);
    const next = holds
      .filter((h) => h.status === 'queued')
      .sort((a, b) => a.position - b.position || a.createdAt.getTime() - b.createdAt.getTime())[0];
    if (!next) {
      await this.repository.updateCopy(copyId, tenantId, { status: 'available' });
      return false;
    }
    await this.repository.updateHold(next.id, tenantId, {
      status: 'ready',
      copyId,
      expiresAt: holdReadyExpiresAt(),
    });
    await this.repository.updateCopy(copyId, tenantId, { status: 'reserved' });
    await this.reindexQueued(tenantId, itemId);
    return true;
  }

  private async reindexQueued(tenantId: string, itemId: string): Promise<void> {
    const holds = await this.repository.listHolds(tenantId, itemId);
    const queued = holds
      .filter((h) => h.status === 'queued')
      .sort((a, b) => a.position - b.position || a.createdAt.getTime() - b.createdAt.getTime());
    let position = 1;
    for (const hold of queued) {
      if (hold.position !== position) {
        await this.repository.updateHold(hold.id, tenantId, { position });
      }
      position += 1;
    }
  }
}
