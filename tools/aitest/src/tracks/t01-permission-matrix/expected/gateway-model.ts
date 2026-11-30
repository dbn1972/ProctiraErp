/**
 * Expected gateway RBAC decision for (roles, method, path), computed from the
 * gateway's own source: the RBAC registry, the mutating-route inventory and
 * the platform-area rules. It mirrors the `onRequest` RBAC hook in
 * apps/api-gateway/src/app.ts (G-702 / G-712 / W1-SEC-02 block) step by step,
 * so the live matrix can tell a gateway RBAC deny from a package deny.
 *
 * The gateway modules are loaded with dynamic imports of their source files so
 * `tsc` does not pull the gateway into this package's program (same pattern as
 * the foundation's loadGatewayResourceMapper).
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

type Action = 'create' | 'read' | 'update' | 'delete' | 'list' | 'manage' | 'preview';

interface RegistryLike {
  roleHasPermission(roleId: string, resource: string, action: Action): boolean;
  getAllRoles(): Array<{
    roleId: string;
    permissions: Array<{ resource: string; action: Action }>;
  }>;
}
interface RbacRegistryModule {
  createGatewayRbacRegistry(): RegistryLike;
  resourceForApiPath(path: string): string | undefined;
  actionForMethod(method: string): Action;
  isAuditLogsReadPath(method: string, path: string): boolean;
  AUDIT_READ_RESOURCE: string;
  SELF_SERVICE_READ_RESOURCES: ReadonlySet<string>;
  /** AIT-T01-010: notification self-service writes (app.ts RBAC hook). */
  SELF_SERVICE_WRITE_RESOURCES: ReadonlySet<string>;
  UNMAPPED_API_RESOURCE: string;
  PLATFORM_ADMIN_ROLE_IDS: ReadonlySet<string>;
}
interface GuardLike {
  resource: string;
  action: Action;
  ruleId: string;
}
interface MutatingModule {
  MUTATING_HTTP_METHODS: ReadonlySet<string>;
  evaluateExactMutatingAuthzGate(input: {
    method: string;
    url: string;
    isPlatformAdmin: boolean;
  }): { ok: true; guard: GuardLike | null } | { ok: false; reason: string; message: string };
  MUTATING_ROUTE_AUTHZ_INVENTORY: ReadonlyArray<{ id: string; pathPrefix: string }>;
}
interface PlatformAreaModule {
  areaForPlatformRoute(method: string, path: string): string | undefined;
  hasAreaAccess(roles: unknown, area: string): boolean;
}
interface PlatformTenantModule {
  PLATFORM_TENANT_ID: string;
  isPlatformOperatorControlPlaneRequest(request: {
    method: string;
    url: string;
    user: { tenantId: string; roles: Array<{ roleId: string }> };
  }): boolean;
}
interface RegistrationAccessModule {
  isPublicRegistrationPath(path: string): boolean;
}

export type GatewayVerdict = 'allow' | 'deny' | 'no-rbac';

export interface GatewayDecision {
  verdict: GatewayVerdict;
  /** RBAC resource and action the gateway evaluates (when it reaches the registry). */
  resource?: string;
  action?: Action;
  /** Which branch of the hook decided. */
  rule: string;
}

export interface GatewayModel {
  decide(roleIds: readonly string[], method: string, path: string): GatewayDecision;
  resourceFor(path: string): string | undefined;
  roleHas(roleId: string, resource: string, action: Action): boolean;
  registryRoleIds(): string[];
  /** Registry grants of one role, for reports. */
  grants(roleId: string): Array<{ resource: string; action: Action }>;
  inventoryPrefixes(): string[];
  /**
   * AIT-T01-001: whether the gateway's tenant plugin lets a platform-tenant token
   * (tenant claim `platform`) through on this route (platform-tenant.ts).
   */
  acceptsPlatformTenant(roleIds: readonly string[], method: string, path: string): boolean;
}

async function load<T>(repoRoot: string, rel: string): Promise<T> {
  return (await import(pathToFileURL(join(repoRoot, rel)).href)) as T;
}

/** Path with a concrete id in every `:param` (the gateway hooks see real URLs). */
export function concretePath(path: string, id = '00000000-0000-4000-8000-0000000000f1'): string {
  return path.replace(/:[A-Za-z0-9_]+/g, id);
}

export async function loadGatewayModel(repoRoot: string): Promise<GatewayModel> {
  const rbac = await load<RbacRegistryModule>(repoRoot, 'apps/api-gateway/src/rbac-registry.ts');
  const mut = await load<MutatingModule>(repoRoot, 'apps/api-gateway/src/mutating-route-authz.ts');
  const area = await load<PlatformAreaModule>(
    repoRoot,
    'apps/api-gateway/src/platform-area-rbac.ts',
  );
  const platformTenant = await load<PlatformTenantModule>(
    repoRoot,
    'apps/api-gateway/src/platform-tenant.ts',
  );
  const reg = await load<RegistrationAccessModule>(
    repoRoot,
    'packages/backend/registration/src/registration-access.ts',
  );
  const registry = rbac.createGatewayRbacRegistry();

  const decide = (roleIds: readonly string[], method: string, rawPath: string): GatewayDecision => {
    const m = method.toUpperCase();
    const url = concretePath(rawPath.split('?')[0] ?? rawPath);
    if (m === 'OPTIONS' || !url.startsWith('/api/v1/'))
      return { verdict: 'no-rbac', rule: 'outside-api' };
    if (reg.isPublicRegistrationPath(url))
      return { verdict: 'no-rbac', rule: 'public-registration' };
    if (url.startsWith('/api/v1/auth/') || url === '/api/v1/auth') {
      return { verdict: 'no-rbac', rule: 'auth' };
    }
    if (url === '/api/v1/scholarships/document-downloads') {
      return { verdict: 'no-rbac', rule: 'signed-download' };
    }
    // PRC-M027 (credential-principals.ts): a SCIM provisioning path never accepts a JWT.
    if (url.startsWith('/api/v1/scim/v2/')) return { verdict: 'deny', rule: 'credential-only' };
    const isPlatformAdmin = roleIds.some((r) => rbac.PLATFORM_ADMIN_ROLE_IDS.has(r));
    let resource: string | undefined;
    let action = rbac.actionForMethod(m);
    if (mut.MUTATING_HTTP_METHODS.has(m)) {
      const gate = mut.evaluateExactMutatingAuthzGate({ method: m, url, isPlatformAdmin });
      if (!gate.ok) return { verdict: 'deny', rule: `mutating-gate:${gate.reason}` };
      if (!gate.guard) return { verdict: 'no-rbac', rule: 'mutating-utility' };
      resource = gate.guard.resource;
      action = gate.guard.action;
    } else if (rbac.isAuditLogsReadPath(m, url)) {
      resource = rbac.AUDIT_READ_RESOURCE;
    } else {
      resource = rbac.resourceForApiPath(url);
      if (!resource) return { verdict: 'no-rbac', rule: 'utility' };
    }
    if (resource === 'platform') {
      if (isPlatformAdmin) return { verdict: 'allow', resource, action, rule: 'platform-admin' };
      const consolePath = url.slice('/api/v1'.length);
      const a = area.areaForPlatformRoute(m, consolePath);
      const roles = roleIds.map((roleId) => ({ roleId }));
      if (a && area.hasAreaAccess(roles, a)) {
        return { verdict: 'allow', resource, action, rule: `platform-area:${a}` };
      }
      return { verdict: 'deny', resource, action, rule: 'platform-required' };
    }
    if (resource === rbac.UNMAPPED_API_RESOURCE) {
      return isPlatformAdmin
        ? { verdict: 'allow', resource, action, rule: 'unmapped-platform-admin' }
        : { verdict: 'deny', resource, action, rule: 'unmapped-default-deny' };
    }
    if (action === 'read' && rbac.SELF_SERVICE_READ_RESOURCES.has(resource)) {
      return { verdict: 'allow', resource, action, rule: 'self-service-read' };
    }
    if (rbac.SELF_SERVICE_WRITE_RESOURCES.has(resource)) {
      return { verdict: 'allow', resource, action, rule: 'self-service-write' };
    }
    const granted = roleIds.some((r) => registry.roleHasPermission(r, resource, action));
    return granted
      ? { verdict: 'allow', resource, action, rule: 'registry' }
      : { verdict: 'deny', resource, action, rule: 'registry' };
  };

  return {
    decide,
    resourceFor: (p) => rbac.resourceForApiPath(concretePath(p)),
    roleHas: (r, res, a) => registry.roleHasPermission(r, res, a),
    registryRoleIds: () => registry.getAllRoles().map((r) => r.roleId),
    grants: (r) =>
      registry
        .getAllRoles()
        .filter((x) => x.roleId === r)
        .flatMap((x) => x.permissions.map((p) => ({ resource: p.resource, action: p.action }))),
    inventoryPrefixes: () => mut.MUTATING_ROUTE_AUTHZ_INVENTORY.map((x) => x.pathPrefix),
    acceptsPlatformTenant: (roleIds, method, path) =>
      platformTenant.isPlatformOperatorControlPlaneRequest({
        method: method.toUpperCase(),
        url: concretePath(path.split('?')[0] ?? path),
        user: {
          tenantId: platformTenant.PLATFORM_TENANT_ID,
          roles: roleIds.map((roleId) => ({ roleId })),
        },
      }),
  };
}
