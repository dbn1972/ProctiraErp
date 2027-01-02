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
 * UATENV-D38 review G1: reads only. A platform write's post-hoc audit row would
 * carry tenant `platform`, which the Postgres audit store cannot hold (uuid cast
 * in `audit_chain_lock_head`, db/sql/292; uuid FK on audit_log_entries,
 * db/sql/100). That raw error counts as an audit outage, so each 2xx platform
 * write would trip the production audit gate for every tenant and lose its own
 * audit row. Until a reserved platform audit tenant exists (owner decision),
 * platform-operator writes stay refused at tenant resolution, as before D38.
 * D36 added that tenant (db/sql/360); PRT-T09-1 admits exactly the console's
 * tenant lifecycle writes ({@link PLATFORM_OPERATOR_WRITE_PATHS}), audited there.
 *
 * UATENV-D38 review G2: only the admin console's five read families skip
 * tenant resolution: /tenants, /plugins, /break-glass, /health/system and
 * /audit. Every other `platform`-resource family (billing, tenant-lifecycle,
 * privacy, providers, admin, plans, themes, platform, developer) keeps
 * refusing a tenantless platform token; admitting one needs owner approval
 * and its own tests.
 */
import { hasPlatformAdminRole } from '@proctira/common';
import type { FastifyRequest } from 'fastify';

import { isAnyPlatformRole } from './platform-area-rbac.js';
import { resourceForApiPath } from './rbac-registry.js';

/** Tenant claim the auth service issues to platform operators. */
export const PLATFORM_TENANT_ID = 'platform';

/** Methods that never reach the post-hoc mutation audit (review G1). */
const PLATFORM_OPERATOR_READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD']);

/** First `/api/v1` segment of the tenant-scoped audit-log API (`@proctira/backend-audit`). */
const TENANT_AUDIT_LOG_SEGMENT = 'audit-logs';

/** First `/api/v1` segments of the console read families admitted whole (review G2). */
const PLATFORM_CONSOLE_FAMILIES: ReadonlySet<string> = new Set([
  'tenants',
  'plugins',
  'break-glass',
  'audit',
]);

/** `/api/v1/health/system` only: the rest of `/health` is tenant health data. */
function isPlatformConsoleFamily(segments: readonly string[]): boolean {
  const [head, ...rest] = segments;
  if (head === undefined) return false;
  if (PLATFORM_CONSOLE_FAMILIES.has(head)) return true;
  return head === 'health' && rest.length === 1 && rest[0] === 'system';
}

/**
 * PRT-T09-1 (decision PRT-T09-D09, confirm at E4; closes the owner approval named in
 * review G1/G2 above): the admin console's tenant lifecycle writes. A fresh install
 * holds only the reserved platform audit tenant, so without these no product path
 * could create the first school. Only `POST`, only a full `platform_admin` (not the
 * narrower platform roles), and only these exact paths. The mutation audit row goes
 * to the reserved platform audit tenant (app.ts), which db/sql/360 added for this.
 */
const PLATFORM_OPERATOR_WRITE_PATHS: readonly RegExp[] = [
  /^\/api\/v1\/tenants$/,
  /^\/api\/v1\/tenants\/[0-9a-f-]{36}\/(?:suspend|reactivate|decommission)$/i,
];

function isPlatformOperatorWrite(method: string, url: string, roles: unknown[]): boolean {
  return (
    method === 'POST' &&
    hasPlatformAdminRole(roles) &&
    PLATFORM_OPERATOR_WRITE_PATHS.some((pattern) => pattern.test(url))
  );
}

export function isPlatformOperatorControlPlaneRequest(request: FastifyRequest): boolean {
  const user = request.user as { tenantId?: unknown; roles?: unknown } | null | undefined;
  if (!user || user.tenantId !== PLATFORM_TENANT_ID) return false;
  const roles = Array.isArray(user.roles) ? user.roles : [];
  if (!hasPlatformAdminRole(roles) && !isAnyPlatformRole(roles)) return false;
  const method = request.method.toUpperCase();
  const url = request.url.split('?')[0] ?? request.url;
  if (!PLATFORM_OPERATOR_READ_METHODS.has(method)) {
    return isPlatformOperatorWrite(method, url, roles);
  }
  if (!url.startsWith('/api/v1/')) return false;
  // UATENV-D38: the tenant audit-log API binds every row to the caller's tenant
  // (PRC-L280), so it is tenant-scoped data even though the coarse segment map
  // gives `audit-logs` the `platform` resource. A platform-tenant token has no
  // tenant there: keep it on tenant resolution (401) for reads and writes.
  // The segment is read as resourceForApiPath reads it (empty segments dropped).
  const segments = url.slice('/api/v1/'.length).split('/').filter(Boolean);
  if (segments[0] === TENANT_AUDIT_LOG_SEGMENT) return false;
  if (!isPlatformConsoleFamily(segments)) return false;
  // Reads use the coarse segment map, as in the app.ts RBAC hook.
  return resourceForApiPath(url) === 'platform';
}
