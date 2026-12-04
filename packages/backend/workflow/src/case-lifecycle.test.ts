/**
 * PRC-M460 (DR49): the review step cannot be skipped and a resolution record is
 * required to close a case.
 *
 * Before the fix, PUT could set status 'resolved' from pending_review without a
 * resolution record, and open / in_progress / escalated cases could be closed
 * directly, skipping review and resolution.
 */
import { BusinessRuleError } from '@proctira/common';
import { beforeEach, describe, expect, it } from 'vitest';

import { CaseService } from './case-service.js';
import { InMemoryCaseRepository } from './in-memory-case-repository.js';
import type { CreateCaseInput } from './case-schemas.js';

const TENANT_ID = 'tenant-case-lifecycle';

const INPUT: CreateCaseInput = {
  type: 'disciplinary',
  title: 'Recess incident',
  description: 'Reported by the duty teacher',
  entityType: 'student',
  entityId: 'student-001',
  institutionId: '550e8400-e29b-41d4-a716-446655440000',
};

describe('PRC-M460 case lifecycle', () => {
  let service: CaseService;

  beforeEach(() => {
    service = new CaseService(new InMemoryCaseRepository());
  });

  async function toPendingReview() {
    const created = await service.createCase(TENANT_ID, INPUT);
    await service.updateCase(TENANT_ID, created.id, { status: 'in_progress' });
    await service.updateCase(TENANT_ID, created.id, { status: 'pending_review' });
    return created.id;
  }

  it('refuses PUT status resolved: resolution goes through resolveCase', async () => {
    const id = await toPendingReview();
    await expect(service.updateCase(TENANT_ID, id, { status: 'resolved' })).rejects.toThrow(
      BusinessRuleError,
    );
    const current = await service.getCase(TENANT_ID, id);
    expect(current.status).toBe('pending_review');
    expect(current.resolution).toBeNull();
  });

  it.each(['open', 'in_progress', 'escalated'] as const)(
    'refuses closing a %s case that skipped review and resolution',
    async (status) => {
      const created = await service.createCase(TENANT_ID, INPUT);
      if (status !== 'open') {
        await service.updateCase(TENANT_ID, created.id, { status });
      }
      await expect(service.updateCase(TENANT_ID, created.id, { status: 'closed' })).rejects.toThrow(
        BusinessRuleError,
      );
      expect((await service.getCase(TENANT_ID, created.id)).status).toBe(status);
    },
  );

  it('refuses closing from pending_review without a resolution', async () => {
    const id = await toPendingReview();
    await expect(service.updateCase(TENANT_ID, id, { status: 'closed' })).rejects.toThrow(
      BusinessRuleError,
    );
  });

  it('closes after review and a recorded resolution', async () => {
    const id = await toPendingReview();
    const resolved = await service.resolveCase(TENANT_ID, id, {
      outcome: 'Warning issued',
      resolvedBy: 'principal-001',
    });
    expect(resolved.resolution?.outcome).toBe('Warning issued');
    const closed = await service.updateCase(TENANT_ID, id, { status: 'closed' });
    expect(closed.status).toBe('closed');
  });

  it('an escalated case returns to work and cannot jump past review', async () => {
    const created = await service.createCase(TENANT_ID, INPUT);
    await service.updateCase(TENANT_ID, created.id, { status: 'escalated' });
    expect(service.getValidTransitions('escalated')).toEqual(['in_progress']);
    await expect(
      service.resolveCase(TENANT_ID, created.id, { outcome: 'x', resolvedBy: 'p' }),
    ).rejects.toThrow(BusinessRuleError);
  });
});
