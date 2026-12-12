/**
 * AIT-T04-004 — a rejected application is final: no offer can be drafted on it,
 * and an offer drafted before the rejection cannot be sent or accepted (so a
 * rejected applicant is never enrolled).
 */
import { randomUUID } from 'node:crypto';
import { BusinessRuleError } from '@proctira/common';
import { describe, expect, it, vi } from 'vitest';
import { InMemoryRegistrationRepository } from '../in-memory-repository.js';
import { AdmissionsPipelineService } from './pipeline-service.js';
import { InMemoryAdmissionsPipelineStore } from './pipeline-store.js';

const TENANT = randomUUID();
const INSTITUTION = randomUUID();
const PERIOD = randomUUID();
const GRADE = randomUUID();

async function setup() {
  const store = new InMemoryAdmissionsPipelineStore();
  const apps = new InMemoryRegistrationRepository();
  const enrolOnAccept = vi.fn(async () => ({ studentId: randomUUID() }));
  const service = new AdmissionsPipelineService(store, apps, enrolOnAccept);
  await service.upsertSeat(TENANT, {
    institutionId: INSTITUTION,
    academicPeriodId: PERIOD,
    gradeId: GRADE,
    seats: 5,
  });
  const enquiry = await service.createEnquiry(TENANT, {
    institutionId: INSTITUTION,
    academicPeriodId: PERIOD,
    gradeId: GRADE,
    firstName: 'Asha',
    lastName: 'Rao',
    dateOfBirth: '2013-01-01',
    guardianName: 'G',
    guardianPhone: '+91000',
  });
  const { application } = await service.convertEnquiry(TENANT, enquiry.id);
  return { store, apps, service, enrolOnAccept, applicationId: application.id };
}

describe('offers on a rejected application (AIT-T04-004)', () => {
  it('refuses to draft an offer on a rejected application and writes nothing', async () => {
    const { apps, service, applicationId } = await setup();
    await apps.updateStatus(applicationId, 'rejected', undefined, TENANT);
    await expect(service.createOffer(TENANT, { applicationId })).rejects.toBeInstanceOf(
      BusinessRuleError,
    );
    expect((await service.listOffers(TENANT, applicationId)).data).toEqual([]);
  });

  it('refuses to send or accept an offer once its application is rejected, and enrols nobody', async () => {
    const { apps, service, enrolOnAccept, applicationId } = await setup();
    const draft = await service.createOffer(TENANT, { applicationId });
    await apps.updateStatus(applicationId, 'rejected', undefined, TENANT);
    await expect(service.sendOffer(TENANT, draft.id)).rejects.toBeInstanceOf(BusinessRuleError);

    // An offer sent before the rejection cannot be accepted either.
    const second = await setup();
    const sentDraft = await second.service.createOffer(TENANT, {
      applicationId: second.applicationId,
    });
    await second.service.sendOffer(TENANT, sentDraft.id);
    await second.apps.updateStatus(second.applicationId, 'rejected', undefined, TENANT);
    await expect(second.service.acceptOffer(TENANT, sentDraft.id, {})).rejects.toBeInstanceOf(
      BusinessRuleError,
    );
    expect(enrolOnAccept).not.toHaveBeenCalled();
    expect(second.enrolOnAccept).not.toHaveBeenCalled();
  });

  it('still drafts, sends and accepts an offer on an open application', async () => {
    const { service, enrolOnAccept, applicationId } = await setup();
    const draft = await service.createOffer(TENANT, { applicationId });
    await service.sendOffer(TENANT, draft.id);
    const accepted = await service.acceptOffer(TENANT, draft.id, {});
    expect(accepted.status).toBe('accepted');
    expect(enrolOnAccept).toHaveBeenCalledTimes(1);
  });
});
