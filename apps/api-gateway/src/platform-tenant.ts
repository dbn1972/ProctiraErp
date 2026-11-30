/**
 * AIT-T01-001 — the platform-tenant operator on control-plane routes.
 *
 * Platform operators sign in to the platform tenant: their JWT carries the
 * tenant claim `platform` (OD-26 D23; the admin console's PLATFORM_TENANT_ID),
 * not a tenant UUID. The tenant plugin requires a UUID claim on every
 * authenticated request, so it refused these tokens with 401 before the RBAC
 * hook on every platform route. This predicate lets the tenant plugin (and
 * the PRC-H008 suspension hook) skip exactly the platform-operator requests
 * to the platform control plane; the RBAC hook still decides them
 * (platform admins, or the PRC-H001 area check for narrower platform roles).
 *
 * A `platform` claim on any tenant route still fails tenant resolution (401),
 * and a token for the platform tenant without a platform role gets nothing.
 *
 * Reads only (GET, HEAD). A write's mutation audit row is recorded under the
 * caller's tenant, and the Postgres audit store binds that tenant as a uuid
 * (`audit_chain_lock_head`, db/sql/292), so a write under `platform` would commit
 * with no audit row and trip the audit gate for every tenant (PRC-M014).
 * Platform-tenant writes keep tenant resolution (401) until the audit path has a
 * platform scope.
 */
import { hasPlatformAdminRole } from '@proctira/common';
import type { FastifyRequest } from 'fastify';

import { isAnyPlatformRole } from './platform-area-rbac.js';
import { resourceForApiPath } from './rbac-registry.js';

/** Tenant claim the auth service issues to platform operators. */
export const PLATFORM_TENANT_ID = 'platform';

/** Methods a platform-tenant token may use on the control plane (see the note above). */
const PLATFORM_TENANT_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD']);

/** First `/api/v1` segment of the tenant-scoped audit-log API (`@proctira/backend-audit`). */
const TENANT_AUDIT_LOG_SEGMENT = 'audit-logs';

export function isPlatformOperatorControlPlaneRequest(request: FastifyRequest): boolean {
  const user = request.user as { tenantId?: unknown; roles?: unknown } | null | undefined;
  if (!user || user.tenantId !== PLATFORM_TENANT_ID) return false;
  const roles = Array.isArray(user.roles) ? user.roles : [];
  if (!hasPlatformAdminRole(roles) && !isAnyPlatformRole(roles)) return false;
  if (!PLATFORM_TENANT_METHODS.has(request.method.toUpperCase())) return false;
  const url = request.url.split('?')[0] ?? request.url;
  if (!url.startsWith('/api/v1/')) return false;
  // UATENV-D38: the tenant audit-log API binds every row to the caller's tenant
  // (PRC-L280), so it is tenant-scoped data even though the coarse segment map
  // gives `audit-logs` the `platform` resource. A platform-tenant token has no
  // tenant there: keep it on tenant resolution (401) for reads and writes.
  // The segment is read as resourceForApiPath reads it (empty segments dropped).
  const [segment] = url.slice('/api/v1/'.length).split('/').filter(Boolean);
  if (segment === TENANT_AUDIT_LOG_SEGMENT) return false;
  return resourceForApiPath(url) === 'platform';
}
