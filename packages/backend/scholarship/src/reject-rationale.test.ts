/**
 * PRC-L436 (DR49): a rationale is mandatory when rejecting and optional when approving.
 */
import { ValidationError } from '@proctira/common';
import { v4 as uuidv4 } from 'uuid';
import { describe, expect, it } from 'vitest';

import { InMemoryScholarshipRepository } from './in-memory-repository.js';
import { ScholarshipService } from './scholarship-service.js';

const TENANT = uuidv4();

async function submitted(service: ScholarshipService) {
  const program = await service.createProgram(TENANT, {
    name: 'Need based',
    applicationStartDate: '2020-01-01',
    applicationEndDate: '2099-12-31',
    totalSlots: 5,
    amountPerRecipient: 1000,
    eligibility: {},
  });
  await service.updateProgram(TENANT, program.id, { status: 'open' });
  return service.submitApplication(TENANT, {
    programId: program.id,
    applicantId: uuidv4(),
    institutionId: uuidv4(),
    academicRecords: [{ institutionName: 'North High', educationLevel: 'secondary' }],
    financialInfo: {},
    documents: [],
  });
}

describe('PRC-L436 decision rationale', () => {
  it.each([undefined, '', '   '])('refuses a reject with rationale %j', async (notes) => {
    const service = new ScholarshipService(new InMemoryScholarshipRepository());
    const app = await submitted(service);
    await expect(service.rejectApplication(TENANT, app.id, { notes })).rejects.toThrow(
      ValidationError,
    );
    expect((await service.getApplicationById(TENANT, app.id)).status).toBe('submitted');
  });

  it('rejects with a rationale and approves without one', async () => {
    const service = new ScholarshipService(new InMemoryScholarshipRepository());
    const rejected = await service.rejectApplication(TENANT, (await submitted(service)).id, {
      notes: 'Income certificate expired',
    });
    expect(rejected).toMatchObject({
      status: 'rejected',
      reviewNotes: 'Income certificate expired',
    });
    const approved = await service.approveApplication(TENANT, (await submitted(service)).id);
    expect(approved.status).toBe('approved');
  });
});
