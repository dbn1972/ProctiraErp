/**
 * PRC-M348: programme eligibility criteria are enforced at submit and at approve.
 *
 * Before the fix minGPA / maxAge / genders / areaIds / institutionIds /
 * educationLevels / maxFamilyIncome were stored on the programme but any
 * applicant could submit and be approved. A criterion whose fact the server
 * cannot confirm (no declared GPA, unknown gender, no date of birth) fails closed.
 */
import { BusinessRuleError } from '@proctira/common';
import { v4 as uuidv4 } from 'uuid';
import { describe, expect, it } from 'vitest';

import { evaluateEligibility } from './eligibility.js';
import { InMemoryScholarshipRepository } from './in-memory-repository.js';
import type { CreateApplicationInput, EligibilityCriteria } from './schemas.js';
import { ScholarshipService } from './scholarship-service.js';

const TENANT = uuidv4();
const INSTITUTION = uuidv4();
const AREA = uuidv4();

function facts(overrides: Partial<Parameters<typeof evaluateEligibility>[1]> = {}) {
  return {
    academicRecords: [
      { institutionName: 'North High', educationLevel: 'secondary' as const, gpa: 3.6 },
    ],
    financialInfo: { familyIncome: 200000 },
    institutionId: INSTITUTION,
    areaId: AREA,
    gender: 'female',
    dateOfBirth: '2010-05-01',
    today: '2026-12-01',
    ...overrides,
  };
}

describe('PRC-M348 evaluateEligibility', () => {
  it('passes when every configured criterion holds', () => {
    const criteria: EligibilityCriteria = {
      minGPA: 3,
      maxAge: 18,
      genders: ['female'],
      areaIds: [AREA],
      institutionIds: [INSTITUTION],
      educationLevels: ['secondary'],
      maxFamilyIncome: 250000,
    };
    expect(evaluateEligibility(criteria, facts())).toEqual([]);
  });

  it('names each failed criterion', () => {
    const criteria: EligibilityCriteria = {
      minGPA: 3.8,
      maxAge: 15,
      genders: ['male'],
      areaIds: [uuidv4()],
      institutionIds: [uuidv4()],
      educationLevels: ['undergraduate'],
      maxFamilyIncome: 100000,
    };
    expect(evaluateEligibility(criteria, facts()).map((f) => f.field)).toEqual([
      'minGPA',
      'maxAge',
      'genders',
      'areaIds',
      'institutionIds',
      'educationLevels',
      'maxFamilyIncome',
    ]);
  });

  it('fails closed when a fact cannot be confirmed', () => {
    const criteria: EligibilityCriteria = {
      minGPA: 3,
      maxAge: 18,
      genders: ['female'],
      areaIds: [AREA],
      maxFamilyIncome: 250000,
    };
    const unknown = facts({
      academicRecords: [{ institutionName: 'North High', educationLevel: 'secondary' }],
      financialInfo: {},
      areaId: null,
      gender: null,
      dateOfBirth: null,
    });
    expect(evaluateEligibility(criteria, unknown).map((f) => f.field)).toEqual([
      'minGPA',
      'maxAge',
      'genders',
      'areaIds',
      'maxFamilyIncome',
    ]);
  });

  it('counts age in whole years on the given day', () => {
    // 16 until the day before the 17th birthday.
    expect(evaluateEligibility({ maxAge: 16 }, facts({ dateOfBirth: '2009-12-02' }))).toEqual([]);
    expect(evaluateEligibility({ maxAge: 16 }, facts({ dateOfBirth: '2009-12-01' }))).toHaveLength(
      1,
    );
  });
});

describe('PRC-M348 ScholarshipService enforcement', () => {
  async function openProgram(service: ScholarshipService, eligibility: EligibilityCriteria) {
    const program = await service.createProgram(TENANT, {
      name: 'Merit',
      applicationStartDate: '2020-01-01',
      applicationEndDate: '2099-12-31',
      totalSlots: 5,
      amountPerRecipient: 1000,
      eligibility,
    });
    return service.updateProgram(TENANT, program.id, { status: 'open' });
  }

  function application(programId: string, gpa: number): CreateApplicationInput {
    return {
      programId,
      applicantId: uuidv4(),
      institutionId: INSTITUTION,
      academicRecords: [{ institutionName: 'North High', educationLevel: 'secondary', gpa }],
      financialInfo: { familyIncome: 200000 },
      documents: [],
    };
  }

  it('refuses submitting an ineligible application', async () => {
    const service = new ScholarshipService(new InMemoryScholarshipRepository());
    const program = await openProgram(service, { minGPA: 3.5 });
    await expect(service.submitApplication(TENANT, application(program.id, 3.1))).rejects.toThrow(
      BusinessRuleError,
    );
    await expect(
      service.submitApplication(TENANT, application(program.id, 3.7)),
    ).resolves.toMatchObject({ status: 'submitted' });
  });

  it('checks a draft when it is submitted, not when it is saved', async () => {
    const service = new ScholarshipService(new InMemoryScholarshipRepository());
    const program = await openProgram(service, { minGPA: 3.5 });
    const draft = await service.submitApplication(TENANT, {
      ...application(program.id, 3.1),
      asDraft: true,
    });
    await expect(service.finalizeDraft(TENANT, draft.id, [])).rejects.toThrow(BusinessRuleError);
  });

  it('re-checks at approve against the current criteria', async () => {
    const repository = new InMemoryScholarshipRepository();
    const service = new ScholarshipService(repository);
    const program = await openProgram(service, { minGPA: 3 });
    const app = await service.submitApplication(TENANT, application(program.id, 3.2));
    await repository.updateProgram(program.id, TENANT, { eligibility: { minGPA: 3.5 } });
    await expect(service.approveApplication(TENANT, app.id)).rejects.toThrow(BusinessRuleError);
    expect((await service.getApplicationById(TENANT, app.id)).status).toBe('submitted');
  });

  it('uses the record date of birth for maxAge', async () => {
    const service = new ScholarshipService(new InMemoryScholarshipRepository(), undefined, {
      applicantDateOfBirth: async () => '2000-01-01',
    });
    const program = await openProgram(service, { maxAge: 18 });
    await expect(service.submitApplication(TENANT, application(program.id, 3))).rejects.toThrow(
      'maxAge',
    );
  });
});
