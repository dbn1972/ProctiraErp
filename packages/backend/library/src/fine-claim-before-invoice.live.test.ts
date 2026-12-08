/**
 * PRC-M206 (residual) — assessFine claims the loan's single open-fine slot
 * before posting the fee-ledger invoice (live Postgres, runtime role, RLS).
 *
 * Before (RED, origin/main): assessFine posted the invoice and then inserted the
 * fine, so the loser of two concurrent assessments had already posted an invoice
 * when db/sql/266's library_fines_open_per_loan_uidx refused its fine: an orphan
 * charge on the student's fee ledger.
 * After (GREEN): the fine row is inserted first (the unique index decides the
 * race), then the invoice is posted and its id written onto the fine. Exactly
 * one invoice exists for one loan, and a failed post releases the claim.
 */
import { randomUUID } from 'node:crypto';
import { ConflictError } from '@proctira/common';
import { withPgTenant } from '@proctira/database';
import { ensurePgTestStudent, ensurePgTestTenant } from '@proctira/database/test-fixtures';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InMemoryFeesLedgerPort } from './fees-ledger-port.js';
import { LibraryService } from './library-service.js';
import { PgLibraryRepository } from './pg-library-repository.js';

const SUITE = 'fine-claim-before-invoice.live.test';
const DATABASE_URL = process.env['DATABASE_URL']?.trim() || undefined;
const liveRequired =
  process.env['ALLOW_LIVE_TEST_SKIP'] !== '1' &&
  (process.env['REQUIRE_LIVE_TESTS'] === '1' ||
    process.env['CI'] === 'true' ||
    process.env['CI'] === '1');
if (!DATABASE_URL && liveRequired) {
  throw new Error(`[W3-TEST-03] Live suite "${SUITE}" has no DATABASE_URL.`);
}

/** Holds every findOpenFineForLoan caller until `parties` have read (or 2 s pass). */
class BarrierRepository extends PgLibraryRepository {
  private waiting: Array<() => void> = [];

  constructor(
    pool: pg.Pool,
    private readonly parties: number,
  ) {
    super(pool);
  }

  override async findOpenFineForLoan(tenantId: string, loanId: string) {
    const found = await super.findOpenFineForLoan(tenantId, loanId);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2_000);
      this.waiting.push(() => {
        clearTimeout(timer);
        resolve();
      });
      if (this.waiting.length >= this.parties) {
        const all = this.waiting;
        this.waiting = [];
        all.forEach((go) => go());
      }
    });
    return found;
  }
}

class FailingLedger extends InMemoryFeesLedgerPort {
  override async postFineInvoice(): Promise<never> {
    throw new Error('fees ledger unavailable');
  }
}

describe.skipIf(!DATABASE_URL)('PRC-M206 fine claim before invoice (live)', () => {
  let pool: pg.Pool;
  let repo: PgLibraryRepository;

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 12 });
    repo = new PgLibraryRepository(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  async function overdueLoan() {
    const tenantId = randomUUID();
    const studentId = randomUUID();
    await ensurePgTestTenant(pool, tenantId);
    await ensurePgTestStudent(pool, tenantId, studentId);
    const item = await new LibraryService(repo).createItem(tenantId, { title: 'Overdue Book' });
    const loanId = randomUUID();
    await repo.createLoan({
      id: loanId,
      tenantId,
      itemId: item.id,
      copyId: null,
      barcode: null,
      patronUserId: null,
      studentId,
      checkoutAt: new Date(Date.now() - 20 * 86_400_000),
      dueAt: new Date(Date.now() - 5 * 86_400_000),
      returnedAt: null,
      status: 'checked_out',
    } as never);
    return { tenantId, loanId };
  }

  async function fines(tenantId: string, loanId: string) {
    const res = await withPgTenant(pool, tenantId, (client) =>
      client.query(
        `SELECT status, invoice_id FROM library_fines WHERE tenant_id = $1 AND loan_id = $2`,
        [tenantId, loanId],
      ),
    );
    return res.rows as Array<{ status: string; invoice_id: string | null }>;
  }

  it('two concurrent assessments post exactly one invoice', async () => {
    const { tenantId, loanId } = await overdueLoan();
    const ledger = new InMemoryFeesLedgerPort();
    const racing = new LibraryService(new BarrierRepository(pool, 2), ledger);
    const results = await Promise.allSettled([
      racing.assessFine(tenantId, 'clerk', { loanId }),
      racing.assessFine(tenantId, 'clerk', { loanId }),
    ]);
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(ConflictError);
    expect(ledger.invoices).toHaveLength(1);
    const rows = await fines(tenantId, loanId);
    expect(rows).toEqual([{ status: 'open', invoice_id: ledger.invoices[0]!.id }]);
  });

  it('the returned fine carries the posted invoice id', async () => {
    const { tenantId, loanId } = await overdueLoan();
    const ledger = new InMemoryFeesLedgerPort();
    const result = await new LibraryService(repo, ledger).assessFine(tenantId, 'clerk', { loanId });
    expect(result.invoice?.id).toBe(ledger.invoices[0]!.id);
    expect(result.fine.invoiceId).toBe(ledger.invoices[0]!.id);
  });

  it('a failed invoice post releases the claim, so a retry can assess the loan', async () => {
    const { tenantId, loanId } = await overdueLoan();
    await expect(
      new LibraryService(repo, new FailingLedger()).assessFine(tenantId, 'clerk', { loanId }),
    ).rejects.toThrow(/fees ledger unavailable/);
    expect(await fines(tenantId, loanId)).toEqual([]);
    const ledger = new InMemoryFeesLedgerPort();
    const retry = await new LibraryService(repo, ledger).assessFine(tenantId, 'clerk', { loanId });
    expect(retry.fine.invoiceId).toBe(ledger.invoices[0]!.id);
  });
});
