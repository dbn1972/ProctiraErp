/**
 * PRT-T09-10 (prod-readiness tests 2026-12-17, T9): a first sign-in whose
 * Keycloak `tenant_id` names no tenant is a rejected mapping, not a store outage.
 *
 * On the func release a realm user with a random tenant uuid got 503
 * `IDENTITY_UNAVAILABLE` (the user document's tenant FK failed), and one with the
 * reserved platform audit tenant got the same 503 (its restrictive RLS guard).
 * Both now raise KeycloakIdentityError, which the login routes answer with 401
 * `IDENTITY_LINK_REJECTED`; a known tenant still links.
 *
 * Skipped without DATABASE_URL.
 */
import { randomUUID } from 'node:crypto';

import { PLATFORM_AUDIT_TENANT_ID } from '@proctira/common';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

import { KeycloakIdentityError, linkKeycloakIdentity } from './identity.js';
import { PgKeycloakIdentityStore } from './pg-identity-store.js';

const DATABASE_URL = requireLiveDatabaseUrl({
  suite: 'pg-identity-store-unknown-tenant.live.test',
});
const pool = DATABASE_URL ? new pg.Pool({ connectionString: DATABASE_URL, max: 3 }) : null;
const describeLive = pool ? describe : describe.skip;

function login(tenantId: string) {
  const tag = randomUUID().slice(0, 8);
  return linkKeycloakIdentity(
    {
      externalId: randomUUID(),
      email: `t09-${tag}@example.test`,
      emailVerified: true,
      displayName: `T9 ${tag}`,
      tenantId,
      realm: 'proctira',
    },
    new PgKeycloakIdentityStore(pool!),
  );
}

describeLive('first sign-in for a tenant that does not exist (live, PRT-T09-10)', () => {
  afterAll(async () => {
    await pool?.end();
  });

  it('a tenant_id without a tenants row is rejected, not unavailable', async () => {
    await expect(login(randomUUID())).rejects.toBeInstanceOf(KeycloakIdentityError);
  });

  it('the reserved platform audit tenant is rejected, not unavailable', async () => {
    await expect(login(PLATFORM_AUDIT_TENANT_ID)).rejects.toBeInstanceOf(KeycloakIdentityError);
  });

  it('a known tenant still links', async () => {
    const tenantId = randomUUID();
    await ensurePgTestTenant(pool!, tenantId);
    await expect(login(tenantId)).resolves.toMatchObject({ tenantId });
  });
});
