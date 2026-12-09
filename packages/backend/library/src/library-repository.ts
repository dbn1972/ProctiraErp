/**
 * Library repository interface (catalog, copies, holds, fines).
 */
import type { PaginatedResult, PaginationOptions } from '@proctira/common';

export type LoanStatus = 'checked_out' | 'returned' | 'overdue';
export type CopyStatus = 'available' | 'on_loan' | 'reserved';
export type HoldStatus = 'queued' | 'ready' | 'fulfilled' | 'expired' | 'cancelled';
export type FineStatus = 'open' | 'paid' | 'waived';

export interface LibraryItemEntity {
  id: string;
  tenantId: string;
  isbn: string | null;
  title: string;
  author: string | null;
  copies: number;
  available: number;
  barcode: string | null;
  accessionNo: string | null;
  publisher: string | null;
  publishedYear: number | null;
  /** PRC-L327 (DR49): owning institution; null = legacy item not yet linked. */
  institutionId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** PRC-L327: catalog filter; `institutionId` matches only items linked to it. */
export interface LibraryItemFilter {
  institutionId?: string;
}

export interface LibraryLoanEntity {
  id: string;
  tenantId: string;
  itemId: string;
  copyId: string | null;
  barcode: string | null;
  patronUserId: string | null;
  studentId: string | null;
  checkoutAt: Date;
  dueAt: Date;
  returnedAt: Date | null;
  status: LoanStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface LibraryCopyEntity {
  id: string;
  tenantId: string;
  itemId: string;
  barcode: string;
  accessionNo: string | null;
  status: CopyStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface LibraryHoldEntity {
  id: string;
  tenantId: string;
  itemId: string;
  copyId: string | null;
  patronUserId: string | null;
  studentId: string | null;
  position: number;
  status: HoldStatus;
  expiresAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface LibraryFinePolicyEntity {
  id: string;
  tenantId: string;
  centsPerDay: number;
  capCents: number;
  currency: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface LibraryFineEntity {
  id: string;
  tenantId: string;
  loanId: string;
  studentId: string;
  amountCents: number;
  currency: string;
  overdueDays: number;
  status: FineStatus;
  invoiceId: string | null;
  paidAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type NewItem = Omit<LibraryItemEntity, 'createdAt' | 'updatedAt'>;
export type NewLoan = Omit<LibraryLoanEntity, 'createdAt' | 'updatedAt'>;
export type NewCopy = Omit<LibraryCopyEntity, 'createdAt' | 'updatedAt'>;
export type NewHold = Omit<LibraryHoldEntity, 'createdAt' | 'updatedAt'>;
export type NewFinePolicy = Omit<LibraryFinePolicyEntity, 'createdAt' | 'updatedAt'>;
export type NewFine = Omit<LibraryFineEntity, 'createdAt' | 'updatedAt'>;

/** PRC-M294: loan list filters applied in the repository (SQL), not in Node. */
export interface LibraryLoanFilter {
  studentId?: string;
  patronUserId?: string;
  /** Open (not returned) loans whose due date is before this instant. */
  overdueAt?: Date;
}

/** PRC-M294: hold list filters applied in the repository. */
export interface LibraryHoldFilter {
  itemId?: string;
  studentId?: string;
  patronUserId?: string;
}

/** PRC-M294: fine list filters applied in the repository. */
export interface LibraryFineFilter {
  studentId?: string;
}

/**
 * Refusal reason of {@link LibraryRepository.claimCopyForCheckout} when the
 * requested copy was lent by a concurrent checkout. The service then tries the
 * next free copy of the item (AIT-T05-002).
 */
export const COPY_ALREADY_ON_LOAN = 'copy already on loan';

export interface LibraryRepository {
  createItem(data: NewItem): Promise<LibraryItemEntity>;
  listItems(tenantId: string): Promise<LibraryItemEntity[]>;
  /** PRC-M294: one page of the catalog (COUNT + LIMIT/OFFSET), ordered by title, id. */
  listItemsPage(
    tenantId: string,
    pagination: PaginationOptions,
    filter?: LibraryItemFilter,
  ): Promise<PaginatedResult<LibraryItemEntity>>;
  findItemById(id: string, tenantId: string): Promise<LibraryItemEntity | null>;
  searchItems(tenantId: string, query: string): Promise<LibraryItemEntity[]>;
  updateItem(
    id: string,
    tenantId: string,
    data: Partial<Pick<LibraryItemEntity, 'available' | 'copies'>>,
  ): Promise<LibraryItemEntity | null>;

  /**
   * Atomically claim one available copy of an item for checkout (PRC-M291 / NEW-012).
   *
   * Decrements `library_items.available` only when it is > 0 and, when
   * `copyId` is supplied, flips exactly that copy from `available` to `on_loan`
   * in the same transaction. Returns the claimed copy id (or `null` for
   * copy-less items) when the claim succeeds, or throws when no stock is
   * available. This replaces the previous read-then-write sequence that let two
   * concurrent checkouts of the last copy both succeed.
   */
  claimCopyForCheckout(args: {
    tenantId: string;
    itemId: string;
    copyId?: string | null;
    /**
     * When false the copy is flipped to on_loan without decrementing
     * `available` — used for hold-fulfilment checkouts where availability was
     * already consumed when the copy was reserved on return. Defaults to true.
     */
    decrementAvailable?: boolean;
  }): Promise<{ claimed: true; copyId: string | null } | { claimed: false; reason: string }>;

  createLoan(data: NewLoan): Promise<LibraryLoanEntity>;
  findLoanById(id: string, tenantId: string): Promise<LibraryLoanEntity | null>;
  updateLoan(
    id: string,
    tenantId: string,
    data: Partial<Pick<LibraryLoanEntity, 'returnedAt' | 'status' | 'dueAt'>>,
  ): Promise<LibraryLoanEntity | null>;
  /** All loans for the tenant; `filter.studentId` is applied in the repository (PRC-M294). */
  listLoans(tenantId: string, filter?: { studentId?: string }): Promise<LibraryLoanEntity[]>;
  /** PRC-M294: one page of loans, newest checkout first. */
  listLoansPage(
    tenantId: string,
    filter: LibraryLoanFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<LibraryLoanEntity>>;
  /** PRC-M294: the open (not returned) loan for a copy, if any. */
  findOpenLoanByCopyId(tenantId: string, copyId: string): Promise<LibraryLoanEntity | null>;
  /** PRC-L129: open (not returned) loans held by one borrower (student or patron user). */
  countOpenLoans(
    tenantId: string,
    borrower: { studentId: string } | { patronUserId: string },
  ): Promise<number>;

  createCopy(data: NewCopy): Promise<LibraryCopyEntity>;
  listCopies(tenantId: string, itemId?: string): Promise<LibraryCopyEntity[]>;
  findCopyById(id: string, tenantId: string): Promise<LibraryCopyEntity | null>;
  findCopyByBarcode(tenantId: string, barcode: string): Promise<LibraryCopyEntity | null>;
  updateCopy(
    id: string,
    tenantId: string,
    data: Partial<Pick<LibraryCopyEntity, 'status'>>,
  ): Promise<LibraryCopyEntity | null>;

  createHold(data: NewHold): Promise<LibraryHoldEntity>;
  listHolds(tenantId: string, itemId?: string): Promise<LibraryHoldEntity[]>;
  /** PRC-M294: one page of holds (queue order when `itemId` is given, else oldest first). */
  listHoldsPage(
    tenantId: string,
    filter: LibraryHoldFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<LibraryHoldEntity>>;
  findHoldById(id: string, tenantId: string): Promise<LibraryHoldEntity | null>;
  updateHold(
    id: string,
    tenantId: string,
    data: Partial<Pick<LibraryHoldEntity, 'status' | 'position' | 'copyId' | 'expiresAt'>>,
  ): Promise<LibraryHoldEntity | null>;

  getFinePolicy(tenantId: string): Promise<LibraryFinePolicyEntity | null>;
  upsertFinePolicy(data: NewFinePolicy): Promise<LibraryFinePolicyEntity>;
  createFine(data: NewFine): Promise<LibraryFineEntity>;
  listFines(tenantId: string, studentId?: string): Promise<LibraryFineEntity[]>;
  /** PRC-M294: one page of fines, newest first. */
  listFinesPage(
    tenantId: string,
    filter: LibraryFineFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<LibraryFineEntity>>;
  findFineById(id: string, tenantId: string): Promise<LibraryFineEntity | null>;
  findOpenFineForLoan(tenantId: string, loanId: string): Promise<LibraryFineEntity | null>;
  /**
   * PRC-M206: compensating delete for assessFine. Removes the fine only while it is
   * still open and carries no invoice (the claim made just before a failed
   * fee-ledger post); returns false otherwise.
   */
  deleteUninvoicedOpenFine(id: string, tenantId: string): Promise<boolean>;
  updateFine(
    id: string,
    tenantId: string,
    data: Partial<Pick<LibraryFineEntity, 'status' | 'paidAt' | 'invoiceId'>>,
  ): Promise<LibraryFineEntity | null>;
}
