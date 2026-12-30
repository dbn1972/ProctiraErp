/**
 * PRT-T09-11 (prod-readiness tests 2026-12-17, T9): a generation job stores only ids of the
 * caller's tenant. On the func release, 150 of 150 attacker tenants created a job whose
 * stored `input` named the victim tenant's staff id, and 250 of 250 jobs pointed at
 * institutions, periods and bell schedules that existed in no tenant. Every id is now
 * checked before the job row is written; a refused job leaves no row.
 */
import { NotFoundError, ValidationError } from '@proctira/common';
import { describe, expect, it } from 'vitest';

import { InMemoryTimetableOpsStore } from './generation-store.js';
import { InMemoryTimetableRepository } from './in-memory-repository.js';
import type { CreateGenerationJobInput } from './schemas.js';
import { TimetableService } from './timetable-service.js';

const TENANT_A = '11111111-1111-4111-8111-1111111111aa';
const TENANT_B = '11111111-1111-4111-8111-1111111111bb';
const INST = '22222222-2222-4222-8222-222222222222';
const OTHER_INST = '22222222-2222-4222-8222-2222222222ff';
const PERIOD = '33333333-3333-4333-8333-333333333333';
const SECTION_A = '77777777-7777-4777-8777-7777777777aa';
const SECTION_B = '77777777-7777-4777-8777-7777777777bb';
const SECTION_OTHER_INST = '77777777-7777-4777-8777-7777777777ff';
const STAFF_A = '55555555-5555-4555-8555-5555555555aa';
const STAFF_B = '55555555-5555-4555-8555-5555555555bb';
const UNKNOWN = '99999999-9999-4999-8999-999999999999';

function setup() {
  const repo = new InMemoryTimetableRepository();
  repo.seedSection({
    id: SECTION_A,
    tenantId: TENANT_A,
    institutionId: INST,
    academicPeriodId: PERIOD,
  });
  repo.seedSection({
    id: SECTION_B,
    tenantId: TENANT_B,
    institutionId: INST,
    academicPeriodId: PERIOD,
  });
  repo.seedSection({
    id: SECTION_OTHER_INST,
    tenantId: TENANT_A,
    institutionId: OTHER_INST,
    academicPeriodId: PERIOD,
  });
  const ops = new InMemoryTimetableOpsStore();
  // Staff membership as the gateway wires it: a staff id answers only in its own tenant.
  const staffOf: Record<string, string> = { [STAFF_A]: TENANT_A, [STAFF_B]: TENANT_B };
  const service = new TimetableService(repo, ops, {
    staffBelongsToInstitution: async (tenantId, staffId, institutionId) =>
      staffOf[staffId] === tenantId && institutionId === INST,
  });
  return { service, ops };
}

function input(overrides: Partial<CreateGenerationJobInput> = {}): CreateGenerationJobInput {
  return {
    institutionId: INST,
    academicPeriodId: PERIOD,
    demands: [{ sectionId: SECTION_A, subjectId: 'math', staffId: STAFF_A, periodsPerWeek: 1 }],
    ...overrides,
  };
}

async function jobsOf(ops: InMemoryTimetableOpsStore, tenantId: string) {
  return ops.listJobs(tenantId, {});
}

describe('generation job ids stay in the caller tenant (PRT-T09-11)', () => {
  it.each([
    [
      'another tenant staff id',
      input({
        demands: [{ sectionId: SECTION_A, subjectId: 'math', staffId: STAFF_B, periodsPerWeek: 1 }],
      }),
      ValidationError,
    ],
    [
      'another tenant section',
      input({
        demands: [{ sectionId: SECTION_B, subjectId: 'math', staffId: STAFF_A, periodsPerWeek: 1 }],
      }),
      NotFoundError,
    ],
    [
      'an unknown section',
      input({
        demands: [{ sectionId: UNKNOWN, subjectId: 'math', staffId: STAFF_A, periodsPerWeek: 1 }],
      }),
      NotFoundError,
    ],
    [
      'a section of another institution',
      input({
        demands: [
          { sectionId: SECTION_OTHER_INST, subjectId: 'math', staffId: STAFF_A, periodsPerWeek: 1 },
        ],
      }),
      ValidationError,
    ],
    ['an institution the sections are not in', input({ institutionId: UNKNOWN }), ValidationError],
    ['an unknown bell schedule', input({ bellScheduleId: UNKNOWN }), NotFoundError],
    [
      'an unknown preferred room',
      input({
        demands: [
          {
            sectionId: SECTION_A,
            subjectId: 'math',
            staffId: STAFF_A,
            periodsPerWeek: 1,
            preferredRoomId: UNKNOWN,
          },
        ],
      }),
      NotFoundError,
    ],
    [
      'an unknown unavailable period',
      input({ unavailable: [{ staffId: STAFF_A, dayOfWeek: 1, periodId: UNKNOWN }] }),
      NotFoundError,
    ],
  ] as const)('refuses %s and stores no job', async (_label, body, errorType) => {
    const { service, ops } = setup();
    await expect(service.runGenerationJob(TENANT_A, body, 'actor-a')).rejects.toBeInstanceOf(
      errorType,
    );
    expect(await jobsOf(ops, TENANT_A)).toEqual([]);
  });

  it('still runs a job whose ids are all the tenant own', async () => {
    const { service, ops } = setup();
    const job = await service.runGenerationJob(TENANT_A, input(), 'actor-a');
    expect(job.tenantId).toBe(TENANT_A);
    expect(await jobsOf(ops, TENANT_A)).toHaveLength(1);
  });
});
