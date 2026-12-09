/**
 * PRC-M506 — at most one open loan per library copy (db/sql/368
 * library_loans_open_per_copy_uidx), on a migrated Postgres as the runtime role.
 *
 * Before (RED, origin/main): library_loans had no uniqueness on copy_id; a
 * writer that skipped the copy claim could open a second loan of a copy that
 * was already lent.
 * After (GREEN): the second open loan of a copy is a ConflictError (23505 on
 * the partial index); a returned loan does not block the next one, and
 * item-level loans without a copy stay unconstrained.
 */
import { randomUUID } from 'node:crypto';
import { ConflictError } from '@proctira/common';
import { withPgTenant } from '@proctira/database';
import { ensurePgTestStudent, ensurePgTestTenant } from '@proctira/database/test-fixtures';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LibraryService } from './library-service.js';
import { PgLibraryRepository } from './pg-library-repository.js';

const SUITE = 'loan-open-per-copy.live.test';
const DATABASE_URL = process.env['DATABASE_URL']?.trim() || undefined;
const liveRequired =
  process.env['ALLOW_LIVE_TEST_SKIP'] !== '1' &&
  (process.env['REQUIRE_LIVE_TESTS'] === '1' ||
    process.env['CI'] === 'true' ||
    process.env['CI'] === '1');
if (!DATABASE_URL && liveRequired) {
  throw new Error(`[W3-TEST-03] Live suite "${SUITE}" has no DATABASE_URL.`);
}

describe.skipIf(!DATABASE_URL)('PRC-M506 one open loan per copy (live)', () => {
  let pool: pg.Pool;
  let repo: PgLibraryRepository;
  const tenantId = randomUUID();
  const studentId = randomUUID();
  let itemId: string;
  let copyId: string;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL });
    repo = new PgLibraryRepository(pool);
    await ensurePgTestTenant(pool, tenantId);
    await ensurePgTestStudent(pool, tenantId, studentId);
    const item = await new LibraryService(repo).createItem(tenantId, { title: 'One Copy' });
    itemId = item.id;
    const copies = await withPgTenant(pool, tenantId, (client) =>
      client.query(`SELECT id FROM library_copies WHERE tenant_id = $1 AND item_id = $2`, [
        tenantId,
        itemId,
      ]),
    );
    copyId = String((copies.rows[0] as { id: string }).id);
  });

  afterAll(async () => {
    await pool.end();
  });

  function loan(copy: string | null, status: 'checked_out' | 'overdue' | 'returned') {
    return repo.createLoan({
      id: randomUUID(),
      tenantId,
      itemId,
      copyId: copy,
      barcode: null,
      patronUserId: null,
      studentId,
      checkoutAt: new Date(),
      dueAt: new Date(Date.now() + 7 * 86_400_000),
      returnedAt: status === 'returned' ? new Date() : null,
      status,
    } as never);
  }

  it('a second open loan of the same copy is a ConflictError', async () => {
    const first = await loan(copyId, 'checked_out');
    await expect(loan(copyId, 'checked_out')).rejects.toBeInstanceOf(ConflictError);
    await expect(loan(copyId, 'overdue')).rejects.toBeInstanceOf(ConflictError);
    // Returning the first loan frees the copy for the next one.
    await repo.updateLoan(first.id, tenantId, { status: 'returned', returnedAt: new Date() });
    await expect(loan(copyId, 'checked_out')).resolves.toMatchObject({ copyId });
  });

  it('returned loans of a copy never block, and copy-less loans are unconstrained', async () => {
    await expect(loan(copyId, 'returned')).resolves.toBeDefined();
    await expect(loan(null, 'checked_out')).resolves.toBeDefined();
    await expect(loan(null, 'checked_out')).resolves.toBeDefined();
  });
});
