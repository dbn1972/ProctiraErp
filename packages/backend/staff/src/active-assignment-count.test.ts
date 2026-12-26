/**
 * PRC-L323: countActiveAtInstitution backs the institution deactivation guard
 * (the gateway injects it into InstitutionService). It counts ACTIVE
 * assignments at the institution that are not ended before today, in the
 * caller's tenant only, without materialising rows (admin assignments carry
 * NULL subject/class, db/sql/098).
 */
import type { PrismaClient } from '@proctira/database';
import { describe, expect, it, vi } from 'vitest';

import { InMemoryAssignmentRepository } from './in-memory-assignment-repository.js';
import { PrismaAssignmentRepository } from './prisma-assignment-repository.js';

const TENANT = '00000000-0000-4000-8000-00000000a501';
const OTHER_TENANT = '00000000-0000-4000-8000-0000000000bb';
const MAYUR = '00000000-0000-4000-8000-00000000a551';
const ROHINI = '00000000-0000-4000-8000-00000000a554';

let seq = 0;
function assignment(
  overrides: Partial<{
    tenantId: string;
    institutionId: string;
    status: 'ACTIVE' | 'INACTIVE';
    endDate: string | null;
  }> = {},
) {
  seq += 1;
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    tenantId: overrides.tenantId ?? TENANT,
    staffId: `00000000-0000-4000-8000-${String(1000 + seq).padStart(12, '0')}`,
    institutionId: overrides.institutionId ?? MAYUR,
    subjectId: null,
    classId: null,
    role: 'principal',
    allocationPercentage: 100,
    startDate: '2026-04-01',
    endDate: overrides.endDate === undefined ? null : overrides.endDate,
    status: overrides.status ?? 'ACTIVE',
  };
}

describe('InMemoryAssignmentRepository.countActiveAtInstitution (PRC-L323)', () => {
  it('counts ongoing and future-ended ACTIVE assignments at that institution in that tenant', async () => {
    const repo = new InMemoryAssignmentRepository();
    await repo.create(assignment());
    await repo.create(assignment({ endDate: '2999-12-31' }));
    await repo.create(assignment({ endDate: '2000-01-31' })); // ended
    await repo.create(assignment({ status: 'INACTIVE' }));
    await repo.create(assignment({ institutionId: ROHINI }));
    await repo.create(assignment({ tenantId: OTHER_TENANT }));

    expect(await repo.countActiveAtInstitution(TENANT, MAYUR)).toBe(2);
    expect(await repo.countActiveAtInstitution(TENANT, ROHINI)).toBe(1);
    expect(await repo.countActiveAtInstitution(OTHER_TENANT, ROHINI)).toBe(0);
  });
});

describe('PrismaAssignmentRepository.countActiveAtInstitution (PRC-L323)', () => {
  it('counts ACTIVE, not-ended rows scoped by tenant and institution under the tenant GUC', async () => {
    const tx = {
      $executeRawUnsafe: vi.fn().mockResolvedValue(1),
      staffAssignment: {
        count: vi.fn().mockResolvedValue(3),
        findMany: vi.fn().mockRejectedValue(new Error('must not materialise rows')),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    } as unknown as PrismaClient;
    const repo = new PrismaAssignmentRepository(prisma);

    await expect(repo.countActiveAtInstitution(TENANT, MAYUR)).resolves.toBe(3);
    expect(tx.$executeRawUnsafe).toHaveBeenCalledWith(expect.any(String), TENANT);
    const today = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);
    expect(tx.staffAssignment.count).toHaveBeenCalledWith({
      where: {
        tenantId: TENANT,
        institutionId: MAYUR,
        status: 'ACTIVE',
        OR: [{ endDate: null }, { endDate: { gte: today } }],
      },
    });
    expect(tx.staffAssignment.findMany).not.toHaveBeenCalled();
  });
});
