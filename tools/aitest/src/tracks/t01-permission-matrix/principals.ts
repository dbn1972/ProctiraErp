/**
 * Principals of the permission matrix: every catalogue role (DEFAULT_ROLES ∪
 * realm roles ∪ UAT role users, listCatalogueRoles) in the victim tenant S,
 * plus the UAT role users that are not just "that role in S" (the tenant A
 * users and the platform-tenant operator). UAT users in S are covered by the
 * catalogue principal of their role; the alias is kept for the report.
 */
import {
  PLATFORM_TENANT,
  PORTAL_ROLES,
  UAT_ROLE_USERS,
  type CatalogueRole,
  type TenantKey,
} from '../../foundation/index.js';

export interface MatrixPrincipal {
  /** Stable key used in case ids. */
  key: string;
  roleIds: string[];
  tenant: TenantKey | typeof PLATFORM_TENANT;
  institutions: 'all' | 'none';
  /** Where the principal comes from (catalogue sources or the UAT user). */
  sources: string[];
  /** Extra request headers (the admin console's platform headers). */
  headers?: Record<string, string>;
  /** Second pass: GET routes only, institutions claim empty. */
  readsOnly?: boolean;
}

export const NO_INSTITUTIONS_SUFFIX = '@no-institutions';

export function buildPrincipals(catalogue: readonly CatalogueRole[]): {
  principals: MatrixPrincipal[];
  uatAliases: Array<{ user: string; role: string; principal: string }>;
} {
  const ids = new Set(catalogue.map((r) => r.roleId));
  const principals: MatrixPrincipal[] = [];
  for (const r of catalogue) {
    const sources = Object.entries(r.sources)
      .filter(([, v]) => v)
      .map(([k]) => k);
    principals.push({
      key: r.roleId,
      roleIds: [r.roleId],
      tenant: 'S',
      institutions: 'all',
      sources,
    });
  }
  const uatAliases: Array<{ user: string; role: string; principal: string }> = [];
  for (const u of UAT_ROLE_USERS) {
    if (u.tenant === 'S' && ids.has(u.role)) {
      uatAliases.push({ user: u.usernamePrefix, role: u.role, principal: u.role });
      continue;
    }
    principals.push({
      key: u.usernamePrefix,
      roleIds: [u.role],
      tenant: u.tenant,
      institutions: 'all',
      sources: ['uatUser'],
      ...(u.tenant === PLATFORM_TENANT
        ? { headers: { 'x-tenant-id': PLATFORM_TENANT, 'x-platform-admin': 'true' } }
        : {}),
    });
    uatAliases.push({ user: u.usernamePrefix, role: u.role, principal: u.usernamePrefix });
  }
  // Institution-scope pass: school staff roles again with an empty institutions claim.
  for (const r of catalogue) {
    if (PORTAL_ROLES.has(r.roleId)) continue;
    principals.push({
      key: `${r.roleId}${NO_INSTITUTIONS_SUFFIX}`,
      roleIds: [r.roleId],
      tenant: 'S',
      institutions: 'none',
      sources: ['institution-scope pass'],
      readsOnly: true,
    });
  }
  return { principals, uatAliases };
}
