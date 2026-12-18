/**
 * X3 (D-UFG-06): the forgot-password tenant hint must name an active tenant; the platform tenant,
 * unknown, suspended and provisioning tenants resolve to null (no email). Without the
 * KEYCLOAK_ADMIN_* names nothing is emailed.
 */
import { describe, expect, it, vi } from 'vitest';

import {
  createAccountEmailTenantResolver,
  createKeycloakAccountEmails,
  type AccountEmailTenantDirectory,
} from './keycloak-account-emails.js';

const ACTIVE = '7a1f2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const SUSPENDED = '1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e';

const rows: Record<string, { id: string; status: string }> = {
  sunrise: { id: ACTIVE, status: 'active' },
  closed: { id: SUSPENDED, status: 'suspended' },
  platform: { id: 'platform', status: 'active' },
};

const directory: AccountEmailTenantDirectory = {
  findTenantById: async (id) => Object.values(rows).find((r) => r.id === id) ?? null,
  findTenantBySlug: async (slug) => rows[slug] ?? null,
};

describe('createAccountEmailTenantResolver', () => {
  const resolve = createAccountEmailTenantResolver(directory);
  it.each([
    ['sunrise', ACTIVE],
    [ACTIVE, ACTIVE],
    ['closed', null],
    [SUSPENDED, null],
    ['platform', null],
    ['nowhere', null],
  ])('%s -> %s', async (hint, expected) => {
    await expect(resolve(hint)).resolves.toBe(expected);
  });

  it('prefers the exact-slug lookup when the repository has one', async () => {
    const exact = vi.fn(async () => ({ id: ACTIVE, status: 'active' }));
    const fuzzy = vi.fn(async () => null);
    const r = createAccountEmailTenantResolver({
      findTenantById: async () => null,
      findTenantBySlug: fuzzy,
      findTenantBySlugExact: exact,
    });
    await expect(r('sunrise')).resolves.toBe(ACTIVE);
    expect(exact).toHaveBeenCalledWith('sunrise');
    expect(fuzzy).not.toHaveBeenCalled();
  });

  it('a lookup error resolves to null', async () => {
    const r = createAccountEmailTenantResolver({
      findTenantById: async () => Promise.reject(new Error('db down')),
      findTenantBySlug: async () => Promise.reject(new Error('db down')),
    });
    await expect(r('sunrise')).resolves.toBeNull();
  });
});

describe('createKeycloakAccountEmails', () => {
  it('without the KEYCLOAK_ADMIN_* names: no reset port, no invite sender, one warning naming the env vars', () => {
    const warn = vi.fn();
    const emails = createKeycloakAccountEmails({
      env: {},
      tenantDirectory: directory,
      log: { warn },
    });
    expect(emails.passwordReset).toBeUndefined();
    expect(emails.inviteEmailSender).toBeUndefined();
    expect(emails.forgotPasswordThrottle).toBeDefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(/KEYCLOAK_ADMIN_CLIENT_SECRET/);
  });

  it('with the names: both ports exist', () => {
    const emails = createKeycloakAccountEmails({
      env: {
        KEYCLOAK_ADMIN_URL: 'http://kc:8080',
        KEYCLOAK_ADMIN_CLIENT_ID: 'proctira-admin-api',
        KEYCLOAK_ADMIN_CLIENT_SECRET: 'x',
      },
      tenantDirectory: directory,
    });
    expect(emails.passwordReset).toBeDefined();
    expect(emails.inviteEmailSender).toBeDefined();
  });
});
