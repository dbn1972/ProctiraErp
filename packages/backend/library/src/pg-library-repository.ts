/**
 * Postgres-backed library repository (raw `pg` — no Prisma).
 *
 * Catalog/loans: db/sql/009_library_schema.sql
 * Copies/holds/fines: db/sql/039_library_ops_schema.sql
 */
import { ConflictError, NotFoundError } from '@proctira/common';
import type { PaginatedResult, PaginationOptions } from '@proctira/common';
import {
  createDatabaseSchemaReadinessCheck,
  getSharedPgPool,
  withPgTenant,
} from '@proctira/database';
import type pg from 'pg';

import type {
  CopyStatus,
  FineStatus,
  HoldStatus,
  LibraryCopyEntity,
  LibraryFineEntity,
  LibraryFineFilter,
  LibraryFinePolicyEntity,
  LibraryHoldEntity,
  LibraryHoldFilter,
  LibraryItemEntity,
  LibraryItemFilter,
  LibraryLoanEntity,
  LibraryLoanFilter,
  LibraryRepository,
  LoanStatus,
  NewCopy,
  NewFine,
  NewFinePolicy,
  NewHold,
  NewItem,
  NewLoan,
} from './library-repository.js';
import { COPY_ALREADY_ON_LOAN } from './library-repository.js';

export type PgPoolLike = Pick<pg.Pool, 'query' | 'end'> & Partial<Pick<pg.Pool, 'connect'>>;

const ensureLibrarySchemaReady = createDatabaseSchemaReadinessCheck('library', 'library');

export function getSharedLibraryPool(): pg.Pool | null {
  return getSharedPgPool();
}

export async function ensureLibrarySchema(
  pool: PgPoolLike = getSharedLibraryPool()!,
): Promise<void> {
  if (!pool) throw new Error('DATABASE_URL is required for library schema ensure');
  await ensureLibrarySchemaReady(pool);
}

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value));
}

function toDateOrNull(value: unknown): Date | null {
  if (value == null) return null;
  return toDate(value);
}

function mapItem(row: Record<string, unknown>): LibraryItemEntity {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    isbn: row.isbn == null ? null : String(row.isbn),
    title: String(row.title),
    author: row.author == null ? null : String(row.author),
    copies: Number(row.copies),
    available: Number(row.available),
    barcode: row.barcode == null ? null : String(row.barcode),
    accessionNo: row.accession_no == null ? null : String(row.accession_no),
    publisher: row.publisher == null ? null : String(row.publisher),
    publishedYear: row.published_year == null ? null : Number(row.published_year),
    institutionId: row.institution_id == null ? null : String(row.institution_id),
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

function mapLoan(row: Record<string, unknown>): LibraryLoanEntity {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    itemId: String(row.item_id),
    copyId: row.copy_id == null ? null : String(row.copy_id),
    barcode: row.barcode == null ? null : String(row.barcode),
    patronUserId: row.patron_user_id == null ? null : String(row.patron_user_id),
    studentId: row.student_id == null ? null : String(row.student_id),
    checkoutAt: toDate(row.checkout_at),
    dueAt: toDate(row.due_at),
    returnedAt: toDateOrNull(row.returned_at),
    status: String(row.status) as LoanStatus,
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

function mapCopy(row: Record<string, unknown>): LibraryCopyEntity {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    itemId: String(row.item_id),
    barcode: String(row.barcode),
    accessionNo: row.accession_no == null ? null : String(row.accession_no),
    status: String(row.status) as CopyStatus,
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

function mapHold(row: Record<string, unknown>): LibraryHoldEntity {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    itemId: String(row.item_id),
    copyId: row.copy_id == null ? null : String(row.copy_id),
    patronUserId: row.patron_user_id == null ? null : String(row.patron_user_id),
    studentId: row.student_id == null ? null : String(row.student_id),
    position: Number(row.position),
    status: String(row.status) as HoldStatus,
    expiresAt: toDateOrNull(row.expires_at),
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

function mapPolicy(row: Record<string, unknown>): LibraryFinePolicyEntity {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    centsPerDay: Number(row.cents_per_day),
    capCents: Number(row.cap_cents),
    currency: String(row.currency),
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

function mapFine(row: Record<string, unknown>): LibraryFineEntity {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    loanId: String(row.loan_id),
    studentId: String(row.student_id),
    amountCents: Number(row.amount_cents),
    currency: String(row.currency),
    overdueDays: Number(row.overdue_days),
    status: String(row.status) as FineStatus,
    invoiceId: row.invoice_id == null ? null : String(row.invoice_id),
    paidAt: toDateOrNull(row.paid_at),
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

/**
 * db/sql/266 unique indexes: catalog identity (PRC-L130) and one open fine per loan
 * (PRC-M206). Their 23505 is a business conflict; report a 409, not a raw 500.
 */
const UNIQUE_CONFLICT_MESSAGES: Record<string, string> = {
  library_items_tenant_isbn_uidx: 'A catalog item with this ISBN already exists',
  library_items_tenant_barcode_uidx: 'A catalog item with this barcode already exists',
  // PRC-M206: one open fine per loan (same message as the service pre-check).
  library_fines_open_per_loan_uidx: 'An open fine already exists for this loan',
  // PRC-M506: one open loan per physical copy (db/sql/368).
  library_loans_open_per_copy_uidx: 'This copy is already on loan',
};

/**
 * PRC-L327: an institution outside the caller's tenant (or unknown) fails
 * library_items_institution_id_tenant_fk; report it as the same 404 an unknown
 * id gives (no existence oracle).
 */
function rethrowInstitutionFk(error: unknown, institutionId: string | null): never {
  const pgError = error as { code?: unknown; constraint?: unknown } | null;
  if (
    pgError?.code === '23503' &&
    pgError.constraint === 'library_items_institution_id_tenant_fk' &&
    institutionId
  ) {
    throw new NotFoundError(`Institution with id '${institutionId}' not found`);
  }
  throw error;
}

function rethrowUniqueConflict(error: unknown): never {
  const pgError = error as { code?: unknown; constraint?: unknown } | null;
  const message =
    pgError?.code === '23505' && typeof pgError.constraint === 'string'
      ? UNIQUE_CONFLICT_MESSAGES[pgError.constraint]
      : undefined;
  if (message) throw new ConflictError(message);
  throw error;
}

export class PgLibraryRepository implements LibraryRepository {
  constructor(private readonly pool: PgPoolLike) {}

  /** G-710: every query runs with the tenant GUC bound so RLS applies. */
  private query(tenantId: string, text: string, values?: unknown[]): Promise<pg.QueryResult> {
    return withPgTenant(
      this.pool,
      tenantId,
      (client) => client.query(text, values) as unknown as Promise<pg.QueryResult>,
    );
  }

  /**
   * PRC-M294: COUNT + LIMIT/OFFSET page under one tenant-bound connection.
   * `where` uses `$1..$n` for `params`; LIMIT/OFFSET are appended after them.
   */
  private page<T>(
    tenantId: string,
    table: string,
    where: string,
    params: unknown[],
    orderBy: string,
    pagination: PaginationOptions,
    map: (row: Record<string, unknown>) => T,
  ): Promise<PaginatedResult<T>> {
    return withPgTenant(this.pool, tenantId, async (client) => {
      const count = (await client.query(
        `SELECT COUNT(*)::int AS total FROM ${table} WHERE ${where}`,
        params,
      )) as unknown as pg.QueryResult;
      const totalItems = Number((count.rows[0] as { total: number }).total);
      const offset = (pagination.page - 1) * pagination.pageSize;
      const rows = (await client.query(
        `SELECT * FROM ${table} WHERE ${where} ORDER BY ${orderBy}
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, pagination.pageSize, offset],
      )) as unknown as pg.QueryResult;
      return {
        data: (rows.rows as Record<string, unknown>[]).map(map),
        meta: {
          page: pagination.page,
          pageSize: pagination.pageSize,
          totalItems,
          totalPages: Math.ceil(totalItems / pagination.pageSize),
        },
      };
    });
  }

  async ensureSchema(): Promise<void> {
    await ensureLibrarySchema(this.pool);
  }

  async createItem(data: NewItem): Promise<LibraryItemEntity> {
    await this.ensureSchema();
    const result = await this.query(
      data.tenantId,
      `INSERT INTO library_items (
         id, tenant_id, isbn, title, author, copies, available,
         barcode, accession_no, publisher, published_year, institution_id
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [
        data.id,
        data.tenantId,
        data.isbn,
        data.title,
        data.author,
        data.copies,
        data.available,
        data.barcode,
        data.accessionNo,
        data.publisher,
        data.publishedYear,
        data.institutionId,
      ],
    )
      .catch((err: unknown) => rethrowInstitutionFk(err, data.institutionId))
      .catch(rethrowUniqueConflict);
    return mapItem(result.rows[0] as Record<string, unknown>);
  }

  async listItems(tenantId: string): Promise<LibraryItemEntity[]> {
    await this.ensureSchema();
    const result = await this.query(
      tenantId,
      `SELECT * FROM library_items WHERE tenant_id = $1 ORDER BY title`,
      [tenantId],
    );
    return result.rows.map((row) => mapItem(row as Record<string, unknown>));
  }

  async listItemsPage(
    tenantId: string,
    pagination: PaginationOptions,
    filter?: LibraryItemFilter,
  ): Promise<PaginatedResult<LibraryItemEntity>> {
    await this.ensureSchema();
    // PRC-L327 (DR49): the institution filter matches only items linked to it.
    const byInstitution = filter?.institutionId !== undefined;
    return this.page(
      tenantId,
      'library_items',
      byInstitution ? 'tenant_id = $1 AND institution_id = $2' : 'tenant_id = $1',
      byInstitution ? [tenantId, filter.institutionId] : [tenantId],
      'title, id',
      pagination,
      mapItem,
    );
  }

  async findItemById(id: string, tenantId: string): Promise<LibraryItemEntity | null> {
    await this.ensureSchema();
    const result = await this.query(
      tenantId,
      `SELECT * FROM library_items WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
      [id, tenantId],
    );
    if (!result.rows[0]) return null;
    return mapItem(result.rows[0] as Record<string, unknown>);
  }

  async searchItems(tenantId: string, query: string): Promise<LibraryItemEntity[]> {
    await this.ensureSchema();
    const q = query.trim();
    if (!q) return this.listItems(tenantId);
    const result = await this.query(
      tenantId,
      `SELECT * FROM library_items
       WHERE tenant_id = $1
         AND (
           title ILIKE $2 OR COALESCE(author, '') ILIKE $2
           OR COALESCE(isbn, '') ILIKE $2 OR COALESCE(barcode, '') ILIKE $2
         )
       ORDER BY title`,
      [tenantId, `%${q}%`],
    );
    return result.rows.map((row) => mapItem(row as Record<string, unknown>));
  }

  async updateItem(
    id: string,
    tenantId: string,
    data: Partial<Pick<LibraryItemEntity, 'available' | 'copies'>>,
  ): Promise<LibraryItemEntity | null> {
    await this.ensureSchema();
    const sets: string[] = [];
    const values: unknown[] = [];
    let i = 1;
    if (data.available !== undefined) {
      sets.push(`available = $${i++}`);
      values.push(data.available);
    }
    if (data.copies !== undefined) {
      sets.push(`copies = $${i++}`);
      values.push(data.copies);
    }
    if (sets.length === 0) return this.findItemById(id, tenantId);
    sets.push(`updated_at = now()`);
    values.push(id, tenantId);
    const result = await this.query(
      tenantId,
      `UPDATE library_items SET ${sets.join(', ')}
       WHERE id = $${i++} AND tenant_id = $${i}
       RETURNING *`,
      values,
    );
    if (!result.rows[0]) return null;
    return mapItem(result.rows[0] as Record<string, unknown>);
  }

  // PRC-M291 / NEW-012: atomic claim. withPgTenant runs this inside BEGIN/COMMIT
  // on a dedicated client, so the SELECT ... FOR UPDATE lock, the conditional
  // decrement and the copy flip all commit together. Two concurrent checkouts of
  // the last copy can no longer both pass the availability check.
  async claimCopyForCheckout(args: {
    tenantId: string;
    itemId: string;
    copyId?: string | null;
    decrementAvailable?: boolean;
  }): Promise<{ claimed: true; copyId: string | null } | { claimed: false; reason: string }> {
    await this.ensureSchema();
    const decrement = args.decrementAvailable ?? true;
    return withPgTenant(this.pool, args.tenantId, async (client) => {
      const itemRes = await client.query(
        `SELECT available FROM library_items WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
        [args.itemId, args.tenantId],
      );
      if (!itemRes.rows[0]) {
        return { claimed: false as const, reason: 'item not found' };
      }
      if (decrement && Number((itemRes.rows[0] as Record<string, unknown>).available) <= 0) {
        return { claimed: false as const, reason: 'no copies available' };
      }

      if (args.copyId) {
        // Flip exactly one available copy to on_loan; row is locked by this UPDATE.
        const copyRes = await client.query(
          `UPDATE library_copies SET status = 'on_loan', updated_at = now()
           WHERE id = $1 AND tenant_id = $2 AND status <> 'on_loan'
           RETURNING id`,
          [args.copyId, args.tenantId],
        );
        if (!copyRes.rows[0]) {
          return { claimed: false as const, reason: COPY_ALREADY_ON_LOAN };
        }
      }

      if (decrement) {
        // Conditional decrement — WHERE available > 0 guards against underflow.
        const decRes = await client.query(
          `UPDATE library_items SET available = available - 1, updated_at = now()
           WHERE id = $1 AND tenant_id = $2 AND available > 0
           RETURNING id`,
          [args.itemId, args.tenantId],
        );
        if (!decRes.rows[0]) {
          // Should not happen under FOR UPDATE, but fail closed if it does.
          throw new Error('library checkout: concurrent decrement race detected');
        }
      }
      return { claimed: true as const, copyId: args.copyId ?? null };
    });
  }

  async createLoan(data: NewLoan): Promise<LibraryLoanEntity> {
    await this.ensureSchema();
    const result = await this.query(
      data.tenantId,
      `INSERT INTO library_loans (
         id, tenant_id, item_id, copy_id, barcode, patron_user_id, student_id,
         checkout_at, due_at, returned_at, status
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [
        data.id,
        data.tenantId,
        data.itemId,
        data.copyId,
        data.barcode,
        data.patronUserId,
        data.studentId,
        data.checkoutAt,
        data.dueAt,
        data.returnedAt,
        data.status,
      ],
    ).catch(rethrowUniqueConflict);
    return mapLoan(result.rows[0] as Record<string, unknown>);
  }

  async findLoanById(id: string, tenantId: string): Promise<LibraryLoanEntity | null> {
    await this.ensureSchema();
    const result = await this.query(
      tenantId,
      `SELECT * FROM library_loans WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
      [id, tenantId],
    );
    if (!result.rows[0]) return null;
    return mapLoan(result.rows[0] as Record<string, unknown>);
  }

  async updateLoan(
    id: string,
    tenantId: string,
    data: Partial<Pick<LibraryLoanEntity, 'returnedAt' | 'status' | 'dueAt'>>,
  ): Promise<LibraryLoanEntity | null> {
    await this.ensureSchema();
    const sets: string[] = [];
    const values: unknown[] = [];
    let i = 1;

    if (data.returnedAt !== undefined) {
      sets.push(`returned_at = $${i++}`);
      values.push(data.returnedAt);
    }
    if (data.status !== undefined) {
      sets.push(`status = $${i++}`);
      values.push(data.status);
    }
    if (data.dueAt !== undefined) {
      sets.push(`due_at = $${i++}`);
      values.push(data.dueAt);
    }

    if (sets.length === 0) {
      return this.findLoanById(id, tenantId);
    }

    sets.push(`updated_at = now()`);
    values.push(id, tenantId);

    const result = await this.query(
      tenantId,
      `UPDATE library_loans
       SET ${sets.join(', ')}
       WHERE id = $${i++} AND tenant_id = $${i}
       RETURNING *`,
      values,
    );
    if (!result.rows[0]) return null;
    return mapLoan(result.rows[0] as Record<string, unknown>);
  }

  async listLoans(
    tenantId: string,
    filter: { studentId?: string } = {},
  ): Promise<LibraryLoanEntity[]> {
    await this.ensureSchema();
    const params: unknown[] = [tenantId];
    let where = 'tenant_id = $1';
    if (filter.studentId !== undefined) {
      params.push(filter.studentId);
      where += ` AND student_id = $${params.length}`;
    }
    const result = await this.query(
      tenantId,
      `SELECT * FROM library_loans WHERE ${where} ORDER BY checkout_at DESC`,
      params,
    );
    return result.rows.map((row) => mapLoan(row as Record<string, unknown>));
  }

  async listLoansPage(
    tenantId: string,
    filter: LibraryLoanFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<LibraryLoanEntity>> {
    await this.ensureSchema();
    const params: unknown[] = [tenantId];
    const conditions = ['tenant_id = $1'];
    if (filter.studentId !== undefined) {
      params.push(filter.studentId);
      conditions.push(`student_id = $${params.length}`);
    }
    if (filter.patronUserId !== undefined) {
      params.push(filter.patronUserId);
      conditions.push(`patron_user_id = $${params.length}`);
    }
    if (filter.overdueAt !== undefined) {
      params.push(filter.overdueAt);
      conditions.push(`status <> 'returned' AND due_at < $${params.length}`);
    }
    return this.page(
      tenantId,
      'library_loans',
      conditions.join(' AND '),
      params,
      'checkout_at DESC, id DESC',
      pagination,
      mapLoan,
    );
  }

  async findOpenLoanByCopyId(tenantId: string, copyId: string): Promise<LibraryLoanEntity | null> {
    await this.ensureSchema();
    const result = await this.query(
      tenantId,
      `SELECT * FROM library_loans
       WHERE tenant_id = $1 AND copy_id = $2 AND status <> 'returned'
       ORDER BY checkout_at DESC
       LIMIT 1`,
      [tenantId, copyId],
    );
    if (!result.rows[0]) return null;
    return mapLoan(result.rows[0] as Record<string, unknown>);
  }

  async countOpenLoans(
    tenantId: string,
    borrower: { studentId: string } | { patronUserId: string },
  ): Promise<number> {
    await this.ensureSchema();
    const byStudent = 'studentId' in borrower;
    const result = await this.query(
      tenantId,
      `SELECT count(*)::int AS open_loans FROM library_loans
       WHERE tenant_id = $1 AND status <> 'returned' AND ${
         byStudent ? 'student_id = $2' : 'student_id IS NULL AND patron_user_id = $2'
       }`,
      [tenantId, byStudent ? borrower.studentId : borrower.patronUserId],
    );
    return Number((result.rows[0] as { open_loans?: unknown } | undefined)?.open_loans ?? 0);
  }

  async createCopy(data: NewCopy): Promise<LibraryCopyEntity> {
    await this.ensureSchema();
    const result = await this.query(
      data.tenantId,
      `INSERT INTO library_copies (id, tenant_id, item_id, barcode, accession_no, status)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [data.id, data.tenantId, data.itemId, data.barcode, data.accessionNo, data.status],
    );
    return mapCopy(result.rows[0] as Record<string, unknown>);
  }

  async listCopies(tenantId: string, itemId?: string): Promise<LibraryCopyEntity[]> {
    await this.ensureSchema();
    if (itemId) {
      const result = await this.query(
        tenantId,
        `SELECT * FROM library_copies WHERE tenant_id = $1 AND item_id = $2 ORDER BY accession_no, barcode`,
        [tenantId, itemId],
      );
      return result.rows.map((row) => mapCopy(row as Record<string, unknown>));
    }
    const result = await this.query(
      tenantId,
      `SELECT * FROM library_copies WHERE tenant_id = $1 ORDER BY barcode`,
      [tenantId],
    );
    return result.rows.map((row) => mapCopy(row as Record<string, unknown>));
  }

  async findCopyById(id: string, tenantId: string): Promise<LibraryCopyEntity | null> {
    await this.ensureSchema();
    const result = await this.query(
      tenantId,
      `SELECT * FROM library_copies WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
      [id, tenantId],
    );
    if (!result.rows[0]) return null;
    return mapCopy(result.rows[0] as Record<string, unknown>);
  }

  async findCopyByBarcode(tenantId: string, barcode: string): Promise<LibraryCopyEntity | null> {
    await this.ensureSchema();
    const result = await this.query(
      tenantId,
      `SELECT * FROM library_copies WHERE tenant_id = $1 AND barcode = $2 LIMIT 1`,
      [tenantId, barcode.trim()],
    );
    if (!result.rows[0]) return null;
    return mapCopy(result.rows[0] as Record<string, unknown>);
  }

  async updateCopy(
    id: string,
    tenantId: string,
    data: Partial<Pick<LibraryCopyEntity, 'status'>>,
  ): Promise<LibraryCopyEntity | null> {
    await this.ensureSchema();
    if (data.status === undefined) return this.findCopyById(id, tenantId);
    const result = await this.query(
      tenantId,
      `UPDATE library_copies SET status = $1, updated_at = now()
       WHERE id = $2 AND tenant_id = $3 RETURNING *`,
      [data.status, id, tenantId],
    );
    if (!result.rows[0]) return null;
    return mapCopy(result.rows[0] as Record<string, unknown>);
  }

  async createHold(data: NewHold): Promise<LibraryHoldEntity> {
    await this.ensureSchema();
    const result = await this.query(
      data.tenantId,
      `INSERT INTO library_holds (
         id, tenant_id, item_id, copy_id, patron_user_id, student_id,
         position, status, expires_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [
        data.id,
        data.tenantId,
        data.itemId,
        data.copyId,
        data.patronUserId,
        data.studentId,
        data.position,
        data.status,
        data.expiresAt,
      ],
    );
    return mapHold(result.rows[0] as Record<string, unknown>);
  }

  async listHolds(tenantId: string, itemId?: string): Promise<LibraryHoldEntity[]> {
    await this.ensureSchema();
    if (itemId) {
      const result = await this.query(
        tenantId,
        `SELECT * FROM library_holds WHERE tenant_id = $1 AND item_id = $2
         ORDER BY position, created_at`,
        [tenantId, itemId],
      );
      return result.rows.map((row) => mapHold(row as Record<string, unknown>));
    }
    const result = await this.query(
      tenantId,
      `SELECT * FROM library_holds WHERE tenant_id = $1 ORDER BY created_at`,
      [tenantId],
    );
    return result.rows.map((row) => mapHold(row as Record<string, unknown>));
  }

  async listHoldsPage(
    tenantId: string,
    filter: LibraryHoldFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<LibraryHoldEntity>> {
    await this.ensureSchema();
    const params: unknown[] = [tenantId];
    const conditions = ['tenant_id = $1'];
    if (filter.itemId !== undefined) {
      params.push(filter.itemId);
      conditions.push(`item_id = $${params.length}`);
    }
    if (filter.studentId !== undefined) {
      params.push(filter.studentId);
      conditions.push(`student_id = $${params.length}`);
    }
    if (filter.patronUserId !== undefined) {
      params.push(filter.patronUserId);
      conditions.push(`patron_user_id = $${params.length}`);
    }
    return this.page(
      tenantId,
      'library_holds',
      conditions.join(' AND '),
      params,
      filter.itemId !== undefined ? 'position, created_at, id' : 'created_at, id',
      pagination,
      mapHold,
    );
  }

  async findHoldById(id: string, tenantId: string): Promise<LibraryHoldEntity | null> {
    await this.ensureSchema();
    const result = await this.query(
      tenantId,
      `SELECT * FROM library_holds WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
      [id, tenantId],
    );
    if (!result.rows[0]) return null;
    return mapHold(result.rows[0] as Record<string, unknown>);
  }

  async updateHold(
    id: string,
    tenantId: string,
    data: Partial<Pick<LibraryHoldEntity, 'status' | 'position' | 'copyId' | 'expiresAt'>>,
  ): Promise<LibraryHoldEntity | null> {
    await this.ensureSchema();
    const sets: string[] = [];
    const values: unknown[] = [];
    let i = 1;
    if (data.status !== undefined) {
      sets.push(`status = $${i++}`);
      values.push(data.status);
    }
    if (data.position !== undefined) {
      sets.push(`position = $${i++}`);
      values.push(data.position);
    }
    if (data.copyId !== undefined) {
      sets.push(`copy_id = $${i++}`);
      values.push(data.copyId);
    }
    if (data.expiresAt !== undefined) {
      sets.push(`expires_at = $${i++}`);
      values.push(data.expiresAt);
    }
    if (sets.length === 0) return this.findHoldById(id, tenantId);
    sets.push(`updated_at = now()`);
    values.push(id, tenantId);
    const result = await this.query(
      tenantId,
      `UPDATE library_holds SET ${sets.join(', ')}
       WHERE id = $${i++} AND tenant_id = $${i} RETURNING *`,
      values,
    );
    if (!result.rows[0]) return null;
    return mapHold(result.rows[0] as Record<string, unknown>);
  }

  async getFinePolicy(tenantId: string): Promise<LibraryFinePolicyEntity | null> {
    await this.ensureSchema();
    const result = await this.query(
      tenantId,
      `SELECT * FROM library_fine_policies WHERE tenant_id = $1 LIMIT 1`,
      [tenantId],
    );
    if (!result.rows[0]) return null;
    return mapPolicy(result.rows[0] as Record<string, unknown>);
  }

  async upsertFinePolicy(data: NewFinePolicy): Promise<LibraryFinePolicyEntity> {
    await this.ensureSchema();
    const result = await this.query(
      data.tenantId,
      `INSERT INTO library_fine_policies (id, tenant_id, cents_per_day, cap_cents, currency)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (tenant_id) DO UPDATE
         SET cents_per_day = EXCLUDED.cents_per_day,
             cap_cents = EXCLUDED.cap_cents,
             currency = EXCLUDED.currency,
             updated_at = now()
       RETURNING *`,
      [data.id, data.tenantId, data.centsPerDay, data.capCents, data.currency],
    );
    return mapPolicy(result.rows[0] as Record<string, unknown>);
  }

  async createFine(data: NewFine): Promise<LibraryFineEntity> {
    await this.ensureSchema();
    const result = await this.query(
      data.tenantId,
      `INSERT INTO library_fines (
         id, tenant_id, loan_id, student_id, amount_cents, currency,
         overdue_days, status, invoice_id, paid_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [
        data.id,
        data.tenantId,
        data.loanId,
        data.studentId,
        data.amountCents,
        data.currency,
        data.overdueDays,
        data.status,
        data.invoiceId,
        data.paidAt,
      ],
    ).catch(rethrowUniqueConflict);
    return mapFine(result.rows[0] as Record<string, unknown>);
  }

  async listFines(tenantId: string, studentId?: string): Promise<LibraryFineEntity[]> {
    await this.ensureSchema();
    if (studentId) {
      const result = await this.query(
        tenantId,
        `SELECT * FROM library_fines WHERE tenant_id = $1 AND student_id = $2
         ORDER BY created_at DESC`,
        [tenantId, studentId],
      );
      return result.rows.map((row) => mapFine(row as Record<string, unknown>));
    }
    const result = await this.query(
      tenantId,
      `SELECT * FROM library_fines WHERE tenant_id = $1 ORDER BY created_at DESC`,
      [tenantId],
    );
    return result.rows.map((row) => mapFine(row as Record<string, unknown>));
  }

  async listFinesPage(
    tenantId: string,
    filter: LibraryFineFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<LibraryFineEntity>> {
    await this.ensureSchema();
    const params: unknown[] = [tenantId];
    let where = 'tenant_id = $1';
    if (filter.studentId !== undefined) {
      params.push(filter.studentId);
      where += ` AND student_id = $${params.length}`;
    }
    return this.page(
      tenantId,
      'library_fines',
      where,
      params,
      'created_at DESC, id DESC',
      pagination,
      mapFine,
    );
  }

  async findFineById(id: string, tenantId: string): Promise<LibraryFineEntity | null> {
    await this.ensureSchema();
    const result = await this.query(
      tenantId,
      `SELECT * FROM library_fines WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
      [id, tenantId],
    );
    if (!result.rows[0]) return null;
    return mapFine(result.rows[0] as Record<string, unknown>);
  }

  async findOpenFineForLoan(tenantId: string, loanId: string): Promise<LibraryFineEntity | null> {
    await this.ensureSchema();
    const result = await this.query(
      tenantId,
      `SELECT * FROM library_fines
       WHERE tenant_id = $1 AND loan_id = $2 AND status = 'open' LIMIT 1`,
      [tenantId, loanId],
    );
    if (!result.rows[0]) return null;
    return mapFine(result.rows[0] as Record<string, unknown>);
  }

  async deleteUninvoicedOpenFine(id: string, tenantId: string): Promise<boolean> {
    await this.ensureSchema();
    const result = await this.query(
      tenantId,
      `DELETE FROM library_fines
        WHERE id = $1 AND tenant_id = $2 AND status = 'open' AND invoice_id IS NULL`,
      [id, tenantId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async updateFine(
    id: string,
    tenantId: string,
    data: Partial<Pick<LibraryFineEntity, 'status' | 'paidAt' | 'invoiceId'>>,
  ): Promise<LibraryFineEntity | null> {
    await this.ensureSchema();
    const sets: string[] = [];
    const values: unknown[] = [];
    let i = 1;
    if (data.status !== undefined) {
      sets.push(`status = $${i++}`);
      values.push(data.status);
    }
    if (data.paidAt !== undefined) {
      sets.push(`paid_at = $${i++}`);
      values.push(data.paidAt);
    }
    if (data.invoiceId !== undefined) {
      sets.push(`invoice_id = $${i++}`);
      values.push(data.invoiceId);
    }
    if (sets.length === 0) return this.findFineById(id, tenantId);
    sets.push(`updated_at = now()`);
    values.push(id, tenantId);
    const result = await this.query(
      tenantId,
      `UPDATE library_fines SET ${sets.join(', ')}
       WHERE id = $${i++} AND tenant_id = $${i} RETURNING *`,
      values,
    );
    if (!result.rows[0]) return null;
    return mapFine(result.rows[0] as Record<string, unknown>);
  }
}

export function createPgLibraryRepository(): PgLibraryRepository | null {
  const pool = getSharedLibraryPool();
  if (!pool) return null;
  return new PgLibraryRepository(pool);
}
