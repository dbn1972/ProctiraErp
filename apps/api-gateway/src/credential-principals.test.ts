/**
 * DR4-1 / PRC-M027 / PRC-L298 — credential-principal authorization is a
 * complete decision: no early "allow" exit (unguarded mutation, gateway
 * utility, self-service read, unmapped path) applies to SCIM tokens or API keys.
 */
import { describe, expect, it } from 'vitest';

import {
  authorizeCredentialPrincipal,
  CREDENTIAL_HARD_DENY_RESOURCES,
  SHIPPED_API_KEY_SCOPE_TABLE,
  type ApiKeyScopeGrant,
} from './credential-principals.js';

const table: Record<string, ApiKeyScopeGrant> = {
  'institutions:read': { resource: 'institution', action: 'read' },
  'notifications:read': { resource: 'notification', action: 'read' },
};
const apiKey = (scopes: string[]) => ({ credential: 'apikey' as const, scopes });
const scim = { credential: 'scim' as const };

describe('authorizeCredentialPrincipal (DR4-1)', () => {
  it('the shipped API-key scope table is the owner-approved read-only list', () => {
    // Owner decision 2026-11-21 (PRC-L298): {students, institutions, timetable, attendance}:read.
    expect(SHIPPED_API_KEY_SCOPE_TABLE).toEqual({
      'students:read': { resource: 'student', action: 'read' },
      'institutions:read': { resource: 'institution', action: 'read' },
      'timetable:read': { resource: 'timetable', action: 'read' },
      'attendance:read': { resource: 'attendance', action: 'read' },
    });
    expect(Object.isFrozen(SHIPPED_API_KEY_SCOPE_TABLE)).toBe(true);
    for (const grant of Object.values(SHIPPED_API_KEY_SCOPE_TABLE)) {
      expect(Object.isFrozen(grant)).toBe(true);
      expect(CREDENTIAL_HARD_DENY_RESOURCES.has(grant.resource)).toBe(false);
    }
    for (const [scope, path] of [
      ['students:read', '/api/v1/students'],
      ['institutions:read', '/api/v1/institutions'],
      ['timetable:read', '/api/v1/timetable'],
      ['attendance:read', '/api/v1/attendance'],
    ] as const) {
      expect(
        authorizeCredentialPrincipal({
          principal: apiKey([scope]),
          method: 'GET',
          path,
          apiKeyScopeTable: SHIPPED_API_KEY_SCOPE_TABLE,
        }).ok,
        scope,
      ).toBe(true);
      expect(
        authorizeCredentialPrincipal({
          principal: apiKey([scope]),
          method: 'POST',
          path,
          apiKeyScopeTable: SHIPPED_API_KEY_SCOPE_TABLE,
        }).ok,
        `${scope} POST`,
      ).toBe(false);
    }
    // Scopes outside the approved list grant nothing.
    expect(
      authorizeCredentialPrincipal({
        principal: apiKey(['notifications:read', 'students:write', 'read']),
        method: 'GET',
        path: '/api/v1/notifications',
        apiKeyScopeTable: SHIPPED_API_KEY_SCOPE_TABLE,
      }).ok,
    ).toBe(false);
  });

  it.each([
    ['GET', '/api/v1/meta/error-codes'],
    ['GET', '/api/v1/services'],
    ['POST', '/api/v1/storage/presign'],
    ['GET', '/api/v1/billing/me/entitlements'],
    ['GET', '/api/v1/parent-portal/children'],
    ['GET', '/api/v1/__unmapped__/x'],
    ['POST', '/api/v1/__no_such_domain__/mutate'],
  ] as const)('%s %s is denied for SCIM tokens and API keys', (method, path) => {
    for (const principal of [scim, apiKey(['institutions:read', 'notifications:read'])]) {
      expect(
        authorizeCredentialPrincipal({ principal, method, path, apiKeyScopeTable: table }).ok,
      ).toBe(false);
    }
  });

  it('a mapped self-service resource is still only what the table grants (read)', () => {
    expect(
      authorizeCredentialPrincipal({
        principal: apiKey(['notifications:read']),
        method: 'GET',
        path: '/api/v1/notifications',
        apiKeyScopeTable: table,
      }).ok,
    ).toBe(true);
    expect(
      authorizeCredentialPrincipal({
        principal: apiKey(['notifications:read']),
        method: 'POST',
        path: '/api/v1/notifications',
        apiKeyScopeTable: table,
      }).ok,
    ).toBe(false);
  });

  it('SCIM: user:manage covers every SCIM verb on /scim/v2 and nothing elsewhere', () => {
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(
        authorizeCredentialPrincipal({
          principal: scim,
          method,
          path: '/api/v1/scim/v2/Users/abc',
          apiKeyScopeTable: table,
        }).ok,
        method,
      ).toBe(true);
    }
    expect(
      authorizeCredentialPrincipal({
        principal: scim,
        method: 'GET',
        path: '/api/v1/tenant/users',
        apiKeyScopeTable: table,
      }).ok,
    ).toBe(false);
  });

  it('the hard-deny list wins over any table entry', () => {
    for (const resource of CREDENTIAL_HARD_DENY_RESOURCES) {
      const injected = { x: { resource, action: 'read' as const } };
      const path =
        resource === 'case'
          ? '/api/v1/workflow-engine/cases'
          : resource === 'platform'
            ? '/api/v1/tenants'
            : resource === 'user'
              ? '/api/v1/tenant/users'
              : resource === 'billing-self'
                ? '/api/v1/billing/me/entitlements'
                : `/api/v1/${resource}`;
      expect(
        authorizeCredentialPrincipal({
          principal: apiKey(['x']),
          method: 'GET',
          path,
          apiKeyScopeTable: injected,
        }).ok,
        resource,
      ).toBe(false);
    }
  });
});
