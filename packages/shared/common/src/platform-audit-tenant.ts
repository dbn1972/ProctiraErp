/**
 * D36 (owner decision, 2026-11-30): the reserved platform audit tenant.
 *
 * Platform operators sign in with the JWT tenant claim `platform`, which is not
 * a uuid and has no `tenants` row, so their audit events had nowhere to go in
 * the per-tenant keyed audit chain. Migration 360 adds one fixed, well-known
 * `tenants` row marked `is_platform = true` with this id. It holds no school
 * data, is hidden from every tenant list and lookup, and migration 361 makes
 * sure it never satisfies a tenant-scoped RLS check for school data. Only
 * platform-operator audit rows (sign-in, refresh, console read and write
 * attempts) are written under it.
 *
 * The same literal appears in db/sql/360, db/sql/361 and
 * tools/scripts/check-migration-tenant-inserts.mjs; a parity test pins them.
 */
export const PLATFORM_AUDIT_TENANT_ID = 'ffffffff-ffff-4fff-bfff-00000000d036';

/** JWT tenant claim carried by platform-operator tokens (admin console). */
export const PLATFORM_TENANT_CLAIM = 'platform';

function normalise(id: unknown): string | null {
  return typeof id === 'string' ? id.trim().toLowerCase() : null;
}

/** True when `id` is the reserved platform audit tenant id (case/space-insensitive). */
export function isPlatformAuditTenantId(id: unknown): boolean {
  return normalise(id) === PLATFORM_AUDIT_TENANT_ID;
}

/**
 * True when a principal's tenant claim marks it as a platform principal: the
 * `platform` claim or the reserved audit tenant id.
 */
export function isPlatformPrincipalTenant(id: unknown): boolean {
  const value = normalise(id);
  return value === PLATFORM_TENANT_CLAIM || value === PLATFORM_AUDIT_TENANT_ID;
}

/**
 * Tenant id an audit row should be written under for a principal's tenant
 * claim: `platform` maps to the reserved audit tenant, anything else is
 * returned unchanged.
 */
export function auditTenantIdForClaim(id: string): string {
  return normalise(id) === PLATFORM_TENANT_CLAIM ? PLATFORM_AUDIT_TENANT_ID : id;
}
