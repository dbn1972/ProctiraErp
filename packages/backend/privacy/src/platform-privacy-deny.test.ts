/**
 * AIT-T01-001 remainder, owner decision "Deny" (2026-11-30), defense in depth:
 * the privacy handlers themselves refuse platform principals, even if a future
 * gateway change let a platform request through with a tenant bound. Platform
 * operators get no personal-data or DSAR content; school privacy roles only.
 */
import { PLATFORM_AUDIT_TENANT_ID } from '@proctira/common';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { InMemoryPrivacyRepository } from './in-memory-repository.js';
import { PrivacyService } from './privacy-service.js';
import { registerPrivacyRoutes } from './routes.js';

const SCHOOL_TENANT = '6f1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

type Principal = { tenantId: string; userTenantId: string };

async function buildApp(principal: Principal) {
  const repository = new InMemoryPrivacyRepository();
  const service = new PrivacyService(repository, {
    anonymizer: { anonymize: async () => ({ fieldsTouched: [] }) },
  });
  const listSpy = vi.spyOn(service, 'listActiveLegalHolds');
  const erasureSpy = vi.spyOn(service, 'createErasureRequest');
  const app = Fastify();
  // Simulates the gateway binding: request.tenantId (resolved) and request.user (JWT).
  app.addHook('onRequest', async (request) => {
    (request as unknown as { tenantId: string }).tenantId = principal.tenantId;
    (request as unknown as { user: { sub: string; tenantId: string } }).user = {
      sub: 'actor-1',
      tenantId: principal.userTenantId,
    };
  });
  await registerPrivacyRoutes(app, { privacyService: service });
  return { app, listSpy, erasureSpy };
}

const erasureBody = { subjectType: 'student', subjectId: 'student-1', reason: 'DSAR probe' };

describe('AIT-T01-001 Deny in the privacy package', () => {
  it.each([
    [
      'a platform claim carrying a school tenant',
      { tenantId: SCHOOL_TENANT, userTenantId: 'platform' },
    ],
    [
      'a request bound to the reserved platform audit tenant',
      { tenantId: PLATFORM_AUDIT_TENANT_ID, userTenantId: PLATFORM_AUDIT_TENANT_ID },
    ],
  ] as const)('%s gets 403 and the service is never called', async (_label, principal) => {
    const { app, listSpy, erasureSpy } = await buildApp(principal);
    const list = await app.inject({ method: 'GET', url: '/privacy/legal-holds' });
    expect(list.statusCode).toBe(403);
    expect(list.json()).toMatchObject({ code: 'PLATFORM_PRIVACY_DENIED' });
    expect(list.json()).not.toHaveProperty('data');
    const erasure = await app.inject({
      method: 'POST',
      url: '/privacy/erasure-requests',
      payload: erasureBody,
    });
    expect(erasure.statusCode).toBe(403);
    expect(erasure.json()).toMatchObject({ code: 'PLATFORM_PRIVACY_DENIED' });
    expect(listSpy).not.toHaveBeenCalled();
    expect(erasureSpy).not.toHaveBeenCalled();
    await app.close();
  });

  it('a school user is unchanged (200 list, 201 erasure request)', async () => {
    const { app } = await buildApp({ tenantId: SCHOOL_TENANT, userTenantId: SCHOOL_TENANT });
    expect((await app.inject({ method: 'GET', url: '/privacy/legal-holds' })).statusCode).toBe(200);
    const erasure = await app.inject({
      method: 'POST',
      url: '/privacy/erasure-requests',
      payload: erasureBody,
    });
    expect(erasure.statusCode).toBe(201);
    await app.close();
  });
});
