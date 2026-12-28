/**
 * X3 (D-UFG-07): invites are emailed through Keycloak for a realm user bound to the inviting
 * tenant; other-tenant / disabled / ambiguous addresses and Keycloak errors send nothing.
 * B2: the invite answer is accepted-for-delivery before any Keycloak call, so it is identical
 * for a new address and for an address that has an account in another tenant; the outcome is
 * recorded server-side as a code only.
 */
import { describe, expect, it } from 'vitest';

import type { KeycloakRealmUser, UserActionsFetch } from '../keycloak/user-actions.js';
import { InMemoryUserInviteRepository } from './in-memory-invite-repository.js';
import { InviteService } from './invite-service.js';
import {
  KeycloakInviteEmailSender,
  type InviteEmailOutcomeLog,
} from './keycloak-invite-email-sender.js';

const TENANT = '7a1f2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const OTHER_TENANT = '1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e';
const EMAIL = 'new.teacher@school.test';
const ADMIN = { baseUrl: 'http://kc:8080', realm: 'proctira', clientId: 'adm', clientSecret: 's' };

function keycloakStub(
  users: KeycloakRealmUser[],
  opts: { failCreate?: number; failUpdate?: number } = {},
) {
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
    if (init.method === 'PUT' && /\/users\/[^/]+$/.test(url)) {
      return res(null, opts.failUpdate ?? 204);
    }
    return res({}, 500);
  };
  return {
    fetchImpl,
    calls,
    creates: () => calls.filter((c) => c.method === 'POST' && c.url.endsWith('/users')),
    updates: () => calls.filter((c) => c.method === 'PUT' && /\/users\/[^/]+$/.test(c.url)),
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

async function settle() {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

describe('KeycloakInviteEmailSender.deliver (X3, D-UFG-07)', () => {
  it('no realm user: creates a tenant-bound user with UPDATE_PASSWORD and no password, then emails it', async () => {
    const kc = keycloakStub([]);
    await expect(
      new KeycloakInviteEmailSender(ADMIN, kc.fetchImpl).deliver(input),
    ).resolves.toEqual({ outcome: 'sent', status: null });
    expect(kc.creates()).toHaveLength(1);
    const created = JSON.parse(kc.creates()[0]!.body ?? '{}') as Record<string, unknown>;
    expect(created).toMatchObject({
      username: EMAIL,
      email: EMAIL,
      firstName: 'New',
      lastName: 'Teacher',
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

  it('existing enabled same-tenant user with both names: emails it without creating or updating', async () => {
    const kc = keycloakStub([realmUser({ firstName: 'Asha', lastName: 'Rao' })]);
    await expect(
      new KeycloakInviteEmailSender(ADMIN, kc.fetchImpl).deliver(input),
    ).resolves.toEqual({ outcome: 'sent', status: null });
    expect(kc.creates()).toHaveLength(0);
    expect(kc.updates()).toHaveLength(0);
    expect(kc.emails()).toHaveLength(1);
    expect(kc.emails()[0]!.url).toContain('/users/kc-existing-1/');
  });

  it.each([
    ['bound to another tenant', [realmUser({ attributes: { tenant_id: [OTHER_TENANT] } })]],
    ['platform user', [realmUser({ attributes: { tenant_id: ['platform'] } })]],
    ['disabled same-tenant user', [realmUser({ enabled: false })]],
    ['two users with the email', [realmUser(), realmUser({ id: 'kc-2' })]],
  ])('%s: outcome refused, creates and emails nothing', async (_name, users) => {
    const kc = keycloakStub(users);
    const sender = new KeycloakInviteEmailSender(ADMIN, kc.fetchImpl);
    await expect(sender.deliver(input)).resolves.toEqual({ outcome: 'refused', status: null });
    expect(kc.creates()).toHaveLength(0);
    expect(kc.emails()).toHaveLength(0);
  });

  it('a Keycloak 500 is outcome failed with the status only (no body detail)', async () => {
    const kc = keycloakStub([], { failCreate: 500 });
    const result = await new KeycloakInviteEmailSender(ADMIN, kc.fetchImpl).deliver(input);
    expect(result).toEqual({ outcome: 'failed', status: 500 });
    expect(JSON.stringify(result)).not.toContain(EMAIL);
    expect(kc.emails()).toHaveLength(0);
  });

  it('a 409 on create reuses the user only when it is bound to the same tenant', async () => {
    const kc = keycloakStub([], { failCreate: 409 });
    await expect(
      new KeycloakInviteEmailSender(ADMIN, kc.fetchImpl).deliver(input),
    ).resolves.toEqual({ outcome: 'failed', status: 409 });
    expect(kc.emails()).toHaveLength(0);
  });
});

describe('E3R3-N3: the invite link is single-use (no profile step after the password)', () => {
  it('one-word display name: both names are set, and the link expires after 30 minutes', async () => {
    const kc = keycloakStub([]);
    await new KeycloakInviteEmailSender(ADMIN, kc.fetchImpl).deliver({
      ...input,
      displayName: '  Asha  ',
    });
    const created = JSON.parse(kc.creates()[0]!.body ?? '{}') as Record<string, unknown>;
    expect(created).toMatchObject({ firstName: 'Asha', lastName: 'Asha' });
    expect(kc.emails()[0]!.url).toMatch(/\/execute-actions-email\?lifespan=1800$/);
  });

  it('no display name: both names come from the email local part', async () => {
    const kc = keycloakStub([]);
    await new KeycloakInviteEmailSender(ADMIN, kc.fetchImpl).deliver({
      ...input,
      displayName: null,
    });
    const created = JSON.parse(kc.creates()[0]!.body ?? '{}') as Record<string, unknown>;
    expect(created).toMatchObject({ firstName: 'new.teacher', lastName: 'new.teacher' });
  });

  it('existing same-tenant user without a last name: fills the missing name, keeps the rest, then emails', async () => {
    const existing = realmUser({ firstName: 'Asha' });
    const kc = keycloakStub([existing]);
    await expect(
      new KeycloakInviteEmailSender(ADMIN, kc.fetchImpl).deliver(input),
    ).resolves.toEqual({ outcome: 'sent', status: null });
    expect(kc.updates()).toHaveLength(1);
    expect(kc.updates()[0]!.url).toBe('http://kc:8080/admin/realms/proctira/users/kc-existing-1');
    expect(JSON.parse(kc.updates()[0]!.body ?? '{}')).toEqual({
      ...existing,
      firstName: 'Asha',
      lastName: 'Teacher',
    });
    // The names are in place before Keycloak mails the link.
    const order = kc.calls.filter((c) => c.method === 'PUT').map((c) => c.url);
    expect(order[0]).toMatch(/\/users\/kc-existing-1$/);
    expect(order[1]).toContain('/users/kc-existing-1/execute-actions-email');
    expect(kc.creates()).toHaveLength(0);
  });

  it('a failed name update sends no email (outcome failed, status only)', async () => {
    const kc = keycloakStub([realmUser()], { failUpdate: 400 });
    await expect(
      new KeycloakInviteEmailSender(ADMIN, kc.fetchImpl).deliver(input),
    ).resolves.toEqual({ outcome: 'failed', status: 400 });
    expect(kc.emails()).toHaveLength(0);
  });
});

describe('KeycloakInviteEmailSender.sendInviteEmail (B2: accepted before Keycloak)', () => {
  it('returns before any Keycloak call, then records the outcome as a code with the tenant id', async () => {
    const kc = keycloakStub([realmUser({ attributes: { tenant_id: [OTHER_TENANT] } })]);
    const outcomes: Parameters<InviteEmailOutcomeLog>[0][] = [];
    const sender = new KeycloakInviteEmailSender(ADMIN, kc.fetchImpl, {
      onOutcome: (entry) => outcomes.push(entry),
    });
    await expect(sender.sendInviteEmail(input)).resolves.toBeUndefined();
    expect(kc.calls).toHaveLength(0);
    await settle();
    expect(outcomes).toEqual([{ tenantId: TENANT, outcome: 'refused', status: null }]);
    expect(JSON.stringify(outcomes)).not.toContain(EMAIL);
    expect(kc.emails()).toHaveLength(0);
  });

  it('a throwing outcome log never surfaces', async () => {
    const kc = keycloakStub([]);
    const sender = new KeycloakInviteEmailSender(ADMIN, kc.fetchImpl, {
      onOutcome: () => {
        throw new Error('log down');
      },
    });
    await expect(sender.sendInviteEmail(input)).resolves.toBeUndefined();
    await settle();
    expect(kc.emails()).toHaveLength(1);
  });
});

describe('InviteService with the Keycloak sender (B2)', () => {
  it('a new address and an address bound to another tenant get the same answer', async () => {
    const answer = async (users: KeycloakRealmUser[]) => {
      const kc = keycloakStub(users);
      const outcomes: Parameters<InviteEmailOutcomeLog>[0][] = [];
      const res = await new InviteService({
        repository: new InMemoryUserInviteRepository(),
        emailSender: new KeycloakInviteEmailSender(ADMIN, kc.fetchImpl, {
          onOutcome: (entry) => outcomes.push(entry),
        }),
      }).inviteUser(TENANT, { email: EMAIL, displayName: 'New Teacher' }, 'admin-1');
      const callsAtAnswer = kc.calls.length;
      await settle();
      return { res, callsAtAnswer, kc, outcomes };
    };
    const fresh = await answer([]);
    const taken = await answer([realmUser({ attributes: { tenant_id: [OTHER_TENANT] } })]);
    // Same fields and values, apart from the per-invite id, token link and timestamps.
    const comparable = ({ res }: { res: Record<string, unknown> }) => {
      const { id: _id, inviteUrl: _url, expiresAt: _e, createdAt: _c, ...rest } = res;
      return rest;
    };
    expect(Object.keys(taken.res).sort()).toEqual(Object.keys(fresh.res).sort());
    expect(comparable(taken)).toEqual(comparable(fresh));
    expect(taken.res.emailSent).toBe(true);
    // No Keycloak call was made before either answer.
    expect(fresh.callsAtAnswer).toBe(0);
    expect(taken.callsAtAnswer).toBe(0);
    // Server-side: only the new address was created and emailed.
    expect(fresh.kc.emails()).toHaveLength(1);
    expect(taken.kc.emails()).toHaveLength(0);
    expect(taken.kc.creates()).toHaveLength(0);
    expect(fresh.outcomes.map((o) => o.outcome)).toEqual(['sent']);
    expect(taken.outcomes.map((o) => o.outcome)).toEqual(['refused']);
  });
});
