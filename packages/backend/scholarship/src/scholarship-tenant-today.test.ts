/**
 * PRC-M349 (topic 12): application windows open and close on the tenant's calendar day, not
 * the server's UTC date. 20:00 UTC on 30 Nov is already 1 Dec in India.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { InMemoryScholarshipRepository } from './in-memory-repository.js';
import type { CreateApplicationInput, CreateScholarshipProgramInput } from './schemas.js';
import { ScholarshipService } from './scholarship-service.js';

const TENANT_ID = 'tenant-m349';
const NOW = new Date('2026-11-30T20:00:00Z');

function program(overrides: Partial<CreateScholarshipProgramInput>): CreateScholarshipProgramInput {
  return {
    name: 'Merit Scholarship 2026',
    applicationStartDate: '2026-11-01',
    applicationEndDate: '2026-12-31',
    totalSlots: 10,
    amountPerRecipient: 5000,
    eligibility: { requiredDocuments: [] },
    ...overrides,
  };
}

function application(programId: string, gpa = 3.5): CreateApplicationInput {
  return {
    programId,
    applicantId: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a22',
    institutionId: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a33',
    academicRecords: [
      { institutionName: 'Sunrise School', educationLevel: 'secondary', gpa, yearCompleted: 2026 },
    ],
    financialInfo: { familyIncome: 30000, numberOfDependents: 3 },
    documents: [],
  };
}

async function openProgram(
  service: ScholarshipService,
  overrides: Partial<CreateScholarshipProgramInput>,
) {
  const created = await service.createProgram(TENANT_ID, program(overrides));
  await service.updateProgram(TENANT_ID, created.id, { status: 'open' });
  return created;
}

function serviceIn(timeZone?: string) {
  return new ScholarshipService(new InMemoryScholarshipRepository(), undefined, {
    now: () => NOW,
    ...(timeZone ? { timeZone: async () => timeZone } : {}),
  });
}

describe('PRC-M349 scholarship tenant today', () => {
  // The system clock is pinned too, so a source that ignores `now` sees the same instant.
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('accepts an application on the first local day of the window', async () => {
    const service = serviceIn('Asia/Kolkata');
    const p = await openProgram(service, { applicationStartDate: '2026-12-01' });
    await expect(service.submitApplication(TENANT_ID, application(p.id))).resolves.toMatchObject({
      programId: p.id,
    });
  });

  it('refuses an application after the local last day of the window', async () => {
    const service = serviceIn('Asia/Kolkata');
    const p = await openProgram(service, { applicationEndDate: '2026-11-30' });
    await expect(service.submitApplication(TENANT_ID, application(p.id))).rejects.toThrow(
      /Application period is not currently active/,
    );
  });

  it('keeps the UTC day when no timezone is configured (unchanged default)', async () => {
    const service = serviceIn();
    const p = await openProgram(service, { applicationStartDate: '2026-12-01' });
    await expect(service.submitApplication(TENANT_ID, application(p.id))).rejects.toThrow(
      /Application period is not currently active/,
    );
  });

  it('accepts a GPA on a 10-point program scale (PRC-M152)', async () => {
    const service = serviceIn('Asia/Kolkata');
    const p = await openProgram(service, {
      eligibility: { requiredDocuments: [], gpaScaleMax: 10, minGPA: 6 },
    });
    await expect(
      service.submitApplication(TENANT_ID, application(p.id, 8.4)),
    ).resolves.toMatchObject({ programId: p.id });
  });
});
