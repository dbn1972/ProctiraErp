/**
 * AIT-T05-002 — concurrent item checkouts use every free copy.
 *
 * Before the fix, every concurrent checkout of an item picked the first
 * available copy and the atomic claim refused the losers with
 * "copy already on loan" while other copies were still free.
 */
import { describe, expect, it } from 'vitest';
import { InMemoryFeesLedgerPort } from './fees-ledger-port.js';
import { InMemoryLibraryRepository } from './in-memory-repository.js';
import { StubIsbnLookup } from './isbn-lookup.js';
import { LibraryService } from './library-service.js';

const TENANT = '550e8400-e29b-41d4-a716-446655440000';
const studentId = (n: number) => `55555555-5555-4555-8555-${String(n).padStart(12, '0')}`;

function service(repository = new InMemoryLibraryRepository()) {
  return {
    repository,
    lib: new LibraryService(repository, new InMemoryFeesLedgerPort(), new StubIsbnLookup()),
  };
}

describe('concurrent item checkout (AIT-T05-002)', () => {
  it('lends one copy per concurrent checkout until the copies run out', async () => {
    const { lib } = service();
    const item = await lib.createItem(TENANT, { title: 'Three copies', copies: 3 });

    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) =>
        lib.checkout(TENANT, { itemId: item.id, studentId: studentId(i + 1) }),
      ),
    );

    const loans = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    expect(loans).toHaveLength(3);
    expect(new Set(loans.map((l) => l.copyId)).size).toBe(3);
    const after = await lib.getItem(TENANT, item.id);
    expect(after.available).toBe(0);
    const copies = await lib.listCopies(TENANT, item.id);
    expect(copies.every((c) => c.status === 'on_loan')).toBe(true);
  });

  it('tries the next free copy when the first claim loses the race', async () => {
    const { repository, lib } = service();
    const item = await lib.createItem(TENANT, { title: 'Two copies', copies: 2 });
    const [first, second] = await lib.listCopies(TENANT, item.id);

    const claim = repository.claimCopyForCheckout.bind(repository);
    let calls = 0;
    repository.claimCopyForCheckout = async (args) => {
      calls += 1;
      if (args.copyId === first!.id) return { claimed: false, reason: 'copy already on loan' };
      return claim(args);
    };

    const loan = await lib.checkout(TENANT, { itemId: item.id, studentId: studentId(1) });
    expect(calls).toBe(2);
    expect(loan.copyId).toBe(second!.id);
    expect(loan.barcode).toBe(second!.barcode);
  });

  it('keeps the refusal when no copy can be claimed', async () => {
    const { lib } = service();
    const item = await lib.createItem(TENANT, { title: 'One copy', copies: 1 });
    await lib.checkout(TENANT, { itemId: item.id, studentId: studentId(1) });
    await expect(
      lib.checkout(TENANT, { itemId: item.id, studentId: studentId(2) }),
    ).rejects.toThrow(/No copies available/);
  });
});
