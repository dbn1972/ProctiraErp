/**
 * PRC-M540 (DR49): a programme moves draft → open → closed and is never reopened.
 * Archiving is allowed from draft or closed. Re-sending the current status is a no-op.
 * totalSlots may never drop below the slots already awarded (PRC-M197 guard).
 */
import { BusinessRuleError, ConflictError } from '@proctira/common';
import { v4 as uuidv4 } from 'uuid';
import { beforeEach, describe, expect, it } from 'vitest';

import { InMemoryScholarshipRepository } from './in-memory-repository.js';
import { ScholarshipService } from './scholarship-service.js';

const TENANT = uuidv4();

describe('PRC-M540 programme status transitions', () => {
  let repository: InMemoryScholarshipRepository;
  let service: ScholarshipService;

  beforeEach(() => {
    repository = new InMemoryScholarshipRepository();
    service = new ScholarshipService(repository);
  });

  async function createProgram() {
    return service.createProgram(TENANT, {
      name: 'Merit',
      applicationStartDate: '2020-01-01',
      applicationEndDate: '2099-12-31',
      totalSlots: 5,
      amountPerRecipient: 1000,
      eligibility: {},
    });
  }

  it('allows draft → open → closed → archived', async () => {
    const program = await createProgram();
    expect((await service.updateProgram(TENANT, program.id, { status: 'open' })).status).toBe(
      'open',
    );
    expect((await service.updateProgram(TENANT, program.id, { status: 'closed' })).status).toBe(
      'closed',
    );
    expect((await service.updateProgram(TENANT, program.id, { status: 'archived' })).status).toBe(
      'archived',
    );
  });

  it('refuses reopening a closed programme', async () => {
    const program = await createProgram();
    await service.updateProgram(TENANT, program.id, { status: 'open' });
    await service.updateProgram(TENANT, program.id, { status: 'closed' });
    await expect(service.updateProgram(TENANT, program.id, { status: 'open' })).rejects.toThrow(
      BusinessRuleError,
    );
    await expect(service.updateProgram(TENANT, program.id, { status: 'draft' })).rejects.toThrow(
      BusinessRuleError,
    );
  });

  it('refuses skipping open (draft → closed) and moving an open programme back to draft', async () => {
    const program = await createProgram();
    await expect(service.updateProgram(TENANT, program.id, { status: 'closed' })).rejects.toThrow(
      BusinessRuleError,
    );
    await service.updateProgram(TENANT, program.id, { status: 'open' });
    await expect(service.updateProgram(TENANT, program.id, { status: 'draft' })).rejects.toThrow(
      BusinessRuleError,
    );
    await expect(service.updateProgram(TENANT, program.id, { status: 'archived' })).rejects.toThrow(
      BusinessRuleError,
    );
    expect((await service.getProgramById(TENANT, program.id)).status).toBe('open');
  });

  it('treats the current status as a no-op so other fields still save', async () => {
    const program = await createProgram();
    await service.updateProgram(TENANT, program.id, { status: 'open' });
    const updated = await service.updateProgram(TENANT, program.id, {
      status: 'open',
      name: 'Merit 2027',
    });
    expect(updated).toMatchObject({ status: 'open', name: 'Merit 2027' });
  });

  it('keeps refusing totalSlots below the awarded slots while open', async () => {
    const program = await createProgram();
    await service.updateProgram(TENANT, program.id, { status: 'open' });
    await repository.updateProgram(program.id, TENANT, { usedSlots: 3 });
    await expect(service.updateProgram(TENANT, program.id, { totalSlots: 2 })).rejects.toThrow(
      ConflictError,
    );
  });
});
