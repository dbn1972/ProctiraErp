/**
 * PRC-L326 (owner decision 2026-11-21: fail-closed) — institution deactivate/reactivate audit.
 *
 * - A repository that audits in-transaction receives the audit event (actor, reason,
 *   before/after status) with the update, and the route writes no post-hoc row.
 * - Without such a repository (in-memory), a failing post-hoc audit write or a missing actor
 *   fails the request instead of being logged and swallowed.
 *
 * Failing-first: on origin/main 5d891bf2 the route swallows the audit error (200), skips the
 * audit when there is no actor (200) and never hands the repository an audit event.
 * The live rollback proof is apps/api-gateway/src/institution-status-txn-audit.live.test.ts.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { InMemoryInstitutionRepository } from './in-memory-repository.js';
import type {
  InstitutionEntity,
  InstitutionStatusAuditEvent,
  InstitutionStatusAuditFactory,
} from './institution-repository.js';
import { InstitutionService } from './institution-service.js';
import { registerInstitutionRoutes } from './routes.js';

const TENANT_ID = '7d4b1c2e-3f40-4a5b-8c6d-7e8f90a1b2c3';

/** In-memory double that advertises in-transaction audit and records the events it gets. */
class TxnAuditingRepository extends InMemoryInstitutionRepository {
  readonly supportsTransactionalAudit = true;
  readonly events: InstitutionStatusAuditEvent[] = [];

  override async update(
    id: string,
    tenantId: string,
    data: Partial<InstitutionEntity>,
    expectedVersion?: number,
    audit?: InstitutionStatusAuditFactory,
  ): Promise<InstitutionEntity | null> {
    const before = await this.findById(id, tenantId);
    const updated = await super.update(id, tenantId, data, expectedVersion);
    if (audit && before && updated) this.events.push(audit(before, updated));
    return updated;
  }
}

async function buildApp(options: {
  repository: InMemoryInstitutionRepository;
  recordAudit?: (input: unknown) => Promise<unknown>;
  user?: { sub?: string; displayName?: string };
}): Promise<{ app: FastifyInstance; service: InstitutionService }> {
  const app = Fastify();
  const service = new InstitutionService(options.repository);
  if (options.recordAudit) app.decorate('auditService', { recordAudit: options.recordAudit });
  app.decorateRequest('tenantId', '');
  app.addHook('onRequest', async (request) => {
    (request as unknown as { tenantId: string }).tenantId = TENANT_ID;
    if (options.user) (request as unknown as { user: unknown }).user = options.user;
  });
  await registerInstitutionRoutes(app, { institutionService: service });
  await app.ready();
  return { app, service };
}

async function seed(service: InstitutionService): Promise<InstitutionEntity> {
  return service.create(TENANT_ID, {
    name: 'L326 School',
    code: `L326-${Math.random().toString(36).slice(2, 8)}`,
    areaId: '11111111-1111-4111-8111-111111111111',
    typeId: '22222222-2222-4222-8222-222222222222',
    sectorId: '33333333-3333-4333-8333-333333333333',
    ownershipId: '44444444-4444-4444-8444-444444444444',
  });
}

describe('PRC-L326 institution status-change audit is fail-closed', () => {
  it('hands a transactional repository the audit event and writes no post-hoc row', async () => {
    const repository = new TxnAuditingRepository();
    const recordAudit = vi.fn(async () => undefined);
    const { app, service } = await buildApp({
      repository,
      recordAudit,
      user: { sub: 'principal-1', displayName: 'Priya Principal' },
    });
    const institution = await seed(service);

    const deactivated = await app.inject({
      method: 'POST',
      url: `/institutions/${institution.id}/deactivate`,
      payload: { reason: 'Wing closed' },
    });
    expect(deactivated.statusCode).toBe(200);
    const reactivated = await app.inject({
      method: 'POST',
      url: `/institutions/${institution.id}/reactivate`,
      payload: { reason: 'Wing reopened' },
    });
    expect(reactivated.statusCode).toBe(200);

    expect(recordAudit).not.toHaveBeenCalled();
    expect(repository.events).toEqual([
      {
        tenantId: TENANT_ID,
        entityType: 'institution',
        entityId: institution.id,
        operation: 'UPDATE',
        beforeValues: { status: 'ACTIVE', deactivationReason: null },
        afterValues: {
          status: 'INACTIVE',
          deactivationReason: 'Wing closed',
          reason: 'Wing closed',
        },
        metadata: {
          action: 'institution.deactivate',
          reason: 'Wing closed',
          actorId: 'principal-1',
        },
        actorId: 'principal-1',
        actorName: 'Priya Principal',
        ipAddress: '127.0.0.1',
      },
      {
        tenantId: TENANT_ID,
        entityType: 'institution',
        entityId: institution.id,
        operation: 'UPDATE',
        beforeValues: { status: 'INACTIVE', deactivationReason: 'Wing closed' },
        afterValues: { status: 'ACTIVE', deactivationReason: null, reason: 'Wing reopened' },
        metadata: {
          action: 'institution.reactivate',
          reason: 'Wing reopened',
          actorId: 'principal-1',
        },
        actorId: 'principal-1',
        actorName: 'Priya Principal',
        ipAddress: '127.0.0.1',
      },
    ]);
    await app.close();
  });

  it('refuses a transactional status change with no verified actor (401) and changes nothing', async () => {
    const repository = new TxnAuditingRepository();
    const { app, service } = await buildApp({ repository });
    const institution = await seed(service);
    const res = await app.inject({
      method: 'POST',
      url: `/institutions/${institution.id}/deactivate`,
      payload: { reason: 'Wing closed' },
    });
    expect(res.statusCode).toBe(401);
    expect((await service.getById(TENANT_ID, institution.id)).status).toBe('ACTIVE');
    expect(repository.events).toHaveLength(0);
    await app.close();
  });

  it('fails the request when the post-hoc audit write fails (no swallow)', async () => {
    const recordAudit = vi.fn(async () => {
      throw new Error('audit store unavailable');
    });
    const { app, service } = await buildApp({
      repository: new InMemoryInstitutionRepository(),
      recordAudit,
      user: { sub: 'principal-1' },
    });
    const institution = await seed(service);
    const res = await app.inject({
      method: 'POST',
      url: `/institutions/${institution.id}/deactivate`,
      payload: { reason: 'Wing closed' },
    });
    expect(recordAudit).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBeGreaterThanOrEqual(500);
    await app.close();
  });

  it('refuses a post-hoc status change with 401 when the audit service is present but no actor', async () => {
    const recordAudit = vi.fn(async () => undefined);
    const { app, service } = await buildApp({
      repository: new InMemoryInstitutionRepository(),
      recordAudit,
    });
    const institution = await seed(service);
    const res = await app.inject({
      method: 'POST',
      url: `/institutions/${institution.id}/deactivate`,
      payload: { reason: 'Wing closed' },
    });
    expect(res.statusCode).toBe(401);
    expect(recordAudit).not.toHaveBeenCalled();
    expect((await service.getById(TENANT_ID, institution.id)).status).toBe('ACTIVE');
    await app.close();
  });
});
