/**
 * X3 (D-UFG-07): invites are emailed through Keycloak for a realm user bound to the inviting
 * tenant; other-tenant / disabled / ambiguous addresses and Keycloak errors send nothing and
 * surface only as `emailSent: false`.
 */
import { describe, expect, it } from 'vitest';

import type { KeycloakRealmUser, UserActionsFetch } from '../keycloak/user-actions.js';
import { InMemoryUserInviteRepository } from './in-memory-invite-repository.js';
import { InviteService } from './invite-service.js';
import { KeycloakInviteEmailSender } from './keycloak-invite-email-sender.js';

const TENANT = '7a1f2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const OTHER_TENANT = '1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e';
const EMAIL = 'new.teacher@school.test';
const ADMIN = { baseUrl: 'http://kc:8080', realm: 'proctira', clientId: 'adm', clientSecret: 's' };

function keycloakStub(users: KeycloakRealmUser[], opts: { failCreate?: number } = {}) {
  const calls: Array<{ method: string; url: string; body?: string }> = [];
  const fetchImpl: UserActionsFetch = async (url, init) => {
    calls.push({ method: init.method, url, body: init.body });
    const res = (value: unknown, status = 200, location?: string) => ({
      status,
      ok: status >= 200 && status < 300,
      headers: { get: (name: string) => (name === 'location' ? (location ?? null) : null) },
      json: async () => value,
    });
    if (url.endsWith('/protocol/openid-connect/token')) return res({ access_token: 'svc' });
    if (init.method === 'GET' && url.includes('/users?')) {
      const email = new URL(url).searchParams.get('email');
      return res(users.filter((u) => u.email === email));
    }
    if (init.method === 'POST' && url.endsWith('/users')) {
      if (opts.failCreate) return res({ errorMessage: EMAIL }, opts.failCreate);
      return res(null, 201, 'http://kc:8080/admin/realms/proctira/users/kc-new-1');
    }
    if (init.method === 'PUT' && url.includes('/execute-actions-email')) return res(null, 204);
    return res({}, 500);
  };
  return {
    fetchImpl,
    calls,
    creates: () => calls.filter((c) => c.method === 'POST' && c.url.endsWith('/users')),
    emails: () => calls.filter((c) => c.url.includes('/execute-actions-email')),
  };
}

const realmUser = (overrides: Partial<KeycloakRealmUser> = {}): KeycloakRealmUser => ({
  id: 'kc-existing-1',
  email: EMAIL,
  enabled: true,
  attributes: { tenant_id: [TENANT] },
  ...overrides,
});

const input = { to: EMAIL, displayName: 'New Teacher', inviteUrl: 'http://x', tenantId: TENANT };

describe('KeycloakInviteEmailSender (X3, D-UFG-07)', () => {
  it('no realm user: creates a tenant-bound user with UPDATE_PASSWORD and no password, then emails it', async () => {
    const kc = keycloakStub([]);
    await new KeycloakInviteEmailSender(ADMIN, kc.fetchImpl).sendInviteEmail(input);
    expect(kc.creates()).toHaveLength(1);
    const created = JSON.parse(kc.creates()[0]!.body ?? '{}') as Record<string, unknown>;
    expect(created).toMatchObject({
      username: EMAIL,
      email: EMAIL,
      firstName: 'New Teacher',
      enabled: true,
      attributes: { tenant_id: [TENANT] },
      requiredActions: ['UPDATE_PASSWORD'],
    });
    expect(created).not.toHaveProperty('credentials');
    expect(created).not.toHaveProperty('realmRoles');
    expect(created).not.toHaveProperty('groups');
    expect(kc.emails()).toHaveLength(1);
    expect(kc.emails()[0]!.url).toContain('/users/kc-new-1/execute-actions-email?lifespan=1800');
  });

  it('existing enabled same-tenant user: emails it without creating', async () => {
    const kc = keycloakStub([realmUser()]);
    await new KeycloakInviteEmailSender(ADMIN, kc.fetchImpl).sendInviteEmail(input);
    expect(kc.creates()).toHaveLength(0);
    expect(kc.emails()).toHaveLength(1);
    expect(kc.emails()[0]!.url).toContain('/users/kc-existing-1/');
  });

  it.each([
    ['bound to another tenant', [realmUser({ attributes: { tenant_id: [OTHER_TENANT] } })]],
    ['platform user', [realmUser({ attributes: { tenant_id: ['platform'] } })]],
    ['disabled same-tenant user', [realmUser({ enabled: false })]],
    ['two users with the email', [realmUser(), realmUser({ id: 'kc-2' })]],
  ])('%s: throws a generic error, creates and emails nothing', async (_name, users) => {
    const kc = keycloakStub(users);
    const sender = new KeycloakInviteEmailSender(ADMIN, kc.fetchImpl);
    await expect(sender.sendInviteEmail(input)).rejects.toThrow(/^invite email not sent$/);
    expect(kc.creates()).toHaveLength(0);
    expect(kc.emails()).toHaveLength(0);
  });

  it('a Keycloak 500 throws the same generic error (no status or body detail)', async () => {
    const kc = keycloakStub([], { failCreate: 500 });
    const sender = new KeycloakInviteEmailSender(ADMIN, kc.fetchImpl);
    const error = await sender.sendInviteEmail(input).catch((e: unknown) => e as Error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('invite email not sent');
    expect(JSON.stringify(error)).not.toContain(EMAIL);
    expect(kc.emails()).toHaveLength(0);
  });

  it('a 409 on create reuses the user only when it is bound to the same tenant', async () => {
    const kc = keycloakStub([], { failCreate: 409 });
    await expect(
      new KeycloakInviteEmailSender(ADMIN, kc.fetchImpl).sendInviteEmail(input),
    ).rejects.toThrow('invite email not sent');
    expect(kc.emails()).toHaveLength(0);
  });
});

describe('InviteService with the Keycloak sender', () => {
  it('emailSent is true when Keycloak sent the email and false when the sender refused', async () => {
    const ok = keycloakStub([]);
    const sent = await new InviteService({
      repository: new InMemoryUserInviteRepository(),
      emailSender: new KeycloakInviteEmailSender(ADMIN, ok.fetchImpl),
    }).inviteUser(TENANT, { email: EMAIL, displayName: 'New Teacher' }, 'admin-1');
    expect(sent.emailSent).toBe(true);

    const refused = keycloakStub([realmUser({ attributes: { tenant_id: [OTHER_TENANT] } })]);
    const notSent = await new InviteService({
      repository: new InMemoryUserInviteRepository(),
      emailSender: new KeycloakInviteEmailSender(ADMIN, refused.fetchImpl),
    }).inviteUser(TENANT, { email: EMAIL, displayName: 'New Teacher' }, 'admin-1');
    expect(notSent.emailSent).toBe(false);
    expect(refused.emails()).toHaveLength(0);
  });
});
