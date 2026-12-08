/**
 * AI test program t14 (mutation testing): kills surviving mutants in the
 * privacy service. Each case pins one personal-data rule the existing unit
 * tests left unchecked (some were covered only by live Postgres suites): an
 * active legal hold stops erasure and tenant offboard before any job exists,
 * hold scope inputs are validated, erasure and correction transitions are
 * enforced, an offboard with any residual domain fails closed, and the
 * finance/health erasure mode only accepts `retain`.
 */
import { describe, expect, it } from 'vitest';

import { readFinanceHealthErasureMode } from './domain-anonymizers.js';
import { InMemoryPrivacyRepository } from './in-memory-repository.js';
import { PrivacyService } from './privacy-service.js';
import type {
  AnonymizeSubjectInput,
  AnonymizeSubjectResult,
  TenantWipeDomainResult,
} from './subject-anonymizer.js';

const TENANT = '5a5a5a5a-0000-4000-8000-0000000000bb';

class FakeAnonymizer {
  readonly calls: AnonymizeSubjectInput[] = [];
  async anonymize(input: AnonymizeSubjectInput): Promise<AnonymizeSubjectResult> {
    this.calls.push(input);
    return { fieldsTouched: ['name'] };
  }
}

class FakeWipe {
  calls = 0;
  constructor(private readonly results: TenantWipeDomainResult[]) {}
  async wipe(): Promise<TenantWipeDomainResult[]> {
    this.calls += 1;
    return this.results;
  }
}

async function approvedErasure(service: PrivacyService) {
  const req = await service.createErasureRequest({
    tenantId: TENANT,
    subjectType: 'student',
    subjectId: 'stu-1',
    requestedBy: 'parent',
  });
  await service.transitionErasureRequest(req.id, TENANT, 'under_review', 'officer');
  await service.transitionErasureRequest(req.id, TENANT, 'approved', 'officer');
  return req;
}

describe('t14 legal hold blocks erasure and offboard before any job exists', () => {
  it('executeErasure under a subject hold creates no job and never anonymises', async () => {
    const repo = new InMemoryPrivacyRepository();
    const anonymizer = new FakeAnonymizer();
    const service = new PrivacyService(repo, { anonymizer: anonymizer as never });
    const req = await approvedErasure(service);
    await service.placeLegalHold({
      tenantId: TENANT,
      scope: 'subject',
      subjectType: 'student',
      subjectId: 'stu-1',
      reason: 'litigation',
      placedBy: 'counsel',
    });
    await expect(service.executeErasure(req.id, TENANT, 'officer')).rejects.toThrow(
      /^Erasure blocked: subject under legal hold/,
    );
    expect((await service.getErasureRequest(req.id, TENANT))?.status).toBe('blocked_legal_hold');
    expect(await repo.listAnonymizationJobs(TENANT)).toHaveLength(0);
    expect(anonymizer.calls).toHaveLength(0);
  });

  it('requestTenantOffboardWipe under a tenant hold creates no offboard job', async () => {
    const repo = new InMemoryPrivacyRepository();
    const wipe = new FakeWipe([{ domain: 'sis', status: 'completed' }]);
    const service = new PrivacyService(repo, { tenantWipeExecutor: wipe as never });
    await service.placeLegalHold({
      tenantId: TENANT,
      scope: 'tenant',
      reason: 'audit',
      placedBy: 'c',
    });
    await expect(
      service.requestTenantOffboardWipe({ tenantId: TENANT, reason: 'ended', requestedBy: 'op' }),
    ).rejects.toThrow(/^Tenant offboard wipe blocked: tenant .* \(fail-closed\)/);
    expect(await repo.listTenantOffboardJobs(TENANT)).toHaveLength(0);
    expect(wipe.calls).toBe(0);
  });

  it('reports a subject hold as a subject block, not a tenant block', async () => {
    const service = new PrivacyService(new InMemoryPrivacyRepository());
    await service.placeLegalHold({
      tenantId: TENANT,
      scope: 'subject',
      subjectType: 'student',
      subjectId: 'stu-1',
      reason: 'x',
      placedBy: 'c',
    });
    await expect(service.assertDestructiveDeleteAllowed(TENANT, 'stu-1')).rejects.toThrow(
      /subject 'stu-1' is under legal hold/,
    );
  });
});

describe('t14 tenant offboard outcome', () => {
  const run = async (results: TenantWipeDomainResult[]) => {
    const wipe = new FakeWipe(results);
    const service = new PrivacyService(new InMemoryPrivacyRepository(), {
      tenantWipeExecutor: wipe as never,
    });
    const job = await service.requestTenantOffboardWipe({
      tenantId: TENANT,
      reason: 'ended',
      requestedBy: 'op',
    });
    return { job, wipe, service };
  };

  it('completes when every domain completed or was skipped', async () => {
    const { job } = await run([
      { domain: 'sis', status: 'completed' },
      { domain: 'fees', status: 'skipped', note: 'statutory' },
    ]);
    expect(job.status).toBe('completed');
    expect(job.residualNote).toBeNull();
  });

  it('fails closed when any one domain is residual', async () => {
    const { job } = await run([
      { domain: 'sis', status: 'completed' },
      { domain: 'files', status: 'residual', note: 'not erased' },
    ]);
    expect(job.status).toBe('failed');
    expect(job.residualNote).toMatch(/Scoped residual/);
  });

  it('does not wipe again when a finished job is processed a second time', async () => {
    const { job, wipe, service } = await run([{ domain: 'sis', status: 'completed' }]);
    const again = await service.processTenantOffboardJob(job.id, TENANT);
    expect(again.status).toBe('completed');
    expect(wipe.calls).toBe(1);
  });
});

describe('t14 legal hold inputs', () => {
  const service = () => new PrivacyService(new InMemoryPrivacyRepository());

  it('refuses a subject hold with a blank subject and a tenant hold with any subject field', async () => {
    const s = service();
    const base = { tenantId: TENANT, reason: 'x', placedBy: 'c' };
    await expect(
      s.placeLegalHold({ ...base, scope: 'subject', subjectType: 'student', subjectId: '  ' }),
    ).rejects.toThrow(/required for subject-scope holds/);
    await expect(
      s.placeLegalHold({ ...base, scope: 'subject', subjectType: ' ', subjectId: 'stu-1' }),
    ).rejects.toThrow(/required for subject-scope holds/);
    await expect(
      s.placeLegalHold({ ...base, scope: 'tenant', subjectType: 'student' } as never),
    ).rejects.toThrow(/must not include/);
    await expect(
      s.placeLegalHold({ ...base, scope: 'tenant', subjectId: 'stu-1' } as never),
    ).rejects.toThrow(/must not include/);
  });

  it('stores the subject only on subject-scope holds and refuses a second release', async () => {
    const s = service();
    const subject = await s.placeLegalHold({
      tenantId: TENANT,
      scope: 'subject',
      subjectType: 'student',
      subjectId: 'stu-1',
      reason: 'x',
      placedBy: 'c',
    });
    expect([subject.subjectType, subject.subjectId]).toEqual(['student', 'stu-1']);
    const tenant = await s.placeLegalHold({
      tenantId: TENANT,
      scope: 'tenant',
      reason: 'x',
      placedBy: 'c',
    });
    expect(tenant.subjectType).toBeNull();
    expect(tenant.subjectId).toBeNull();
    await s.releaseLegalHold(tenant.id, TENANT, 'other');
    await expect(s.releaseLegalHold(tenant.id, TENANT, 'third')).rejects.toThrow(
      /already released/,
    );
  });
});

describe('t14 erasure and correction transitions', () => {
  it('refuses approving an erasure that skipped review, and executing one not approved', async () => {
    const service = new PrivacyService(new InMemoryPrivacyRepository(), {
      anonymizer: new FakeAnonymizer() as never,
    });
    const req = await service.createErasureRequest({
      tenantId: TENANT,
      subjectType: 'student',
      subjectId: 'stu-2',
      requestedBy: 'parent',
    });
    await expect(
      service.transitionErasureRequest(req.id, TENANT, 'approved', 'officer'),
    ).rejects.toThrow(/Invalid erasure transition: requested → approved/);
    await service.transitionErasureRequest(req.id, TENANT, 'under_review', 'officer');
    await expect(service.executeErasure(req.id, TENANT, 'officer')).rejects.toThrow(
      /requires approved status; current=under_review/,
    );
  });

  it('refuses a correction approval that skipped review and lets the requester cancel', async () => {
    const service = new PrivacyService(new InMemoryPrivacyRepository());
    const create = () =>
      service.createCorrectionRequest({
        tenantId: TENANT,
        subjectType: 'student',
        subjectId: 'stu-3',
        fieldPath: 'firstName',
        requestedValue: 'Asha',
        requestedBy: 'parent',
      } as never);
    const first = await create();
    await expect(
      service.transitionCorrectionRequest(first.id, TENANT, 'approved', 'officer'),
    ).rejects.toThrow(/Invalid correction transition: requested → approved/);
    const cancelled = await service.transitionCorrectionRequest(
      first.id,
      TENANT,
      'cancelled',
      'parent',
    );
    expect(cancelled.status).toBe('cancelled');
  });
});

describe('t14 finance/health erasure mode', () => {
  it('accepts retain in any case or padding, and refuses anything else', () => {
    expect(readFinanceHealthErasureMode({})).toBe('retain');
    expect(readFinanceHealthErasureMode({ ERASURE_FINANCE_HEALTH_MODE: ' RETAIN ' })).toBe(
      'retain',
    );
    expect(() => readFinanceHealthErasureMode({ ERASURE_FINANCE_HEALTH_MODE: 'delete' })).toThrow(
      /not supported/,
    );
  });
});
