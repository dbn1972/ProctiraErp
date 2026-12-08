/**
 * PRC-L129 (DR39): a student may hold at most 3 items and a staff patron 10, unless the
 * tenant sets its own limits. With a student directory wired, checkout refuses a student
 * who is not in the tenant before any copy is claimed.
 */
import { BusinessRuleError, NotFoundError } from '@proctira/common';
import { v4 as uuidv4 } from 'uuid';
import { describe, expect, it } from 'vitest';

import { InMemoryLibraryRepository } from './in-memory-repository.js';
import { DEFAULT_LOAN_LIMITS, LibraryService } from './library-service.js';

const TENANT = uuidv4();

async function libraryWith(copies: number, service: LibraryService) {
  return service.createItem(TENANT, { title: 'Field Guide', copies });
}

describe('PRC-L129 loan limits and borrower existence', () => {
  it('defaults to 3 items per student and 10 per staff patron', () => {
    expect(DEFAULT_LOAN_LIMITS).toEqual({ student: 3, staff: 10 });
  });

  it('refuses a fourth open loan for a student, and allows it again after a return', async () => {
    const service = new LibraryService(new InMemoryLibraryRepository());
    const item = await libraryWith(5, service);
    const studentId = uuidv4();
    const loans = [];
    for (let i = 0; i < 3; i += 1) {
      loans.push(await service.checkout(TENANT, { itemId: item.id, studentId }));
    }
    await expect(service.checkout(TENANT, { itemId: item.id, studentId })).rejects.toThrow(
      BusinessRuleError,
    );
    // The refused checkout claimed no copy.
    expect((await service.getItem(TENANT, item.id)).available).toBe(2);

    await service.returnLoan(TENANT, loans[0]!.id);
    await expect(service.checkout(TENANT, { itemId: item.id, studentId })).resolves.toMatchObject({
      studentId,
    });
  });

  it('applies the staff limit to patron-only loans and keeps borrowers separate', async () => {
    const service = new LibraryService(new InMemoryLibraryRepository(), null, undefined, {
      loanLimits: async () => ({ staff: 2 }),
    });
    const item = await libraryWith(6, service);
    await service.checkout(TENANT, { itemId: item.id, patronUserId: 'teacher-1' });
    await service.checkout(TENANT, { itemId: item.id, patronUserId: 'teacher-1' });
    await expect(
      service.checkout(TENANT, { itemId: item.id, patronUserId: 'teacher-1' }),
    ).rejects.toThrow(BusinessRuleError);
    await expect(
      service.checkout(TENANT, { itemId: item.id, patronUserId: 'teacher-2' }),
    ).resolves.toBeTruthy();
  });

  it('uses the tenant limit for students when one is configured', async () => {
    const service = new LibraryService(new InMemoryLibraryRepository(), null, undefined, {
      loanLimits: async (tenantId) => (tenantId === TENANT ? { student: 1 } : null),
    });
    const item = await libraryWith(3, service);
    const studentId = uuidv4();
    await service.checkout(TENANT, { itemId: item.id, studentId });
    await expect(service.checkout(TENANT, { itemId: item.id, studentId })).rejects.toThrow(
      'Loan limit reached',
    );
  });

  it('refuses an unknown student before claiming a copy', async () => {
    const known = uuidv4();
    const service = new LibraryService(new InMemoryLibraryRepository(), null, undefined, {
      studentExists: async (_tenantId, studentId) => studentId === known,
    });
    const item = await libraryWith(1, service);
    await expect(
      service.checkout(TENANT, { itemId: item.id, studentId: uuidv4() }),
    ).rejects.toThrow(NotFoundError);
    expect((await service.getItem(TENANT, item.id)).available).toBe(1);
    await expect(
      service.checkout(TENANT, { itemId: item.id, studentId: known }),
    ).resolves.toBeTruthy();
  });
});
