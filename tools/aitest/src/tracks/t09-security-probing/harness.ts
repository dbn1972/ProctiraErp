/**
 * Shared live setup for the t09 security probes.
 *
 * One stack, one API inventory, one small sample of read and write routes per
 * module (the probes are variant-heavy, so a full 949-route sweep per variant
 * is neither needed nor affordable). Builds a valid authenticated header for a
 * tenant-S admin (Keycloak password grant when the gateway runs in RS256 mode,
 * otherwise an HS256 factory token) so probes reach handlers rather than
 * bouncing at the auth layer.
 */
import {
  fetchApiInventory,
  keycloakPasswordGrant,
  type ApiClient,
  type ApiRoute,
  type FixtureManifest,
  type StackContext,
  TENANTS,
} from '../../foundation/index.js';

export interface AuthHeader {
  authorization: string;
  'x-tenant-id': string;
  [header: string]: string;
}

export interface SecurityHarness {
  ctx: StackContext;
  api: ClientPair;
  routes: ApiRoute[];
  sample: { read: ApiRoute[]; write: ApiRoute[] };
  /** Valid authenticated header for a tenant-S admin principal. */
  adminHeader: AuthHeader;
  /** The raw valid access token (for replay / session probes). */
  validToken: string;
  /** Whether the gateway verifies RS256 (Keycloak) rather than HS256. */
  keycloak: boolean;
  fixtures: FixtureManifest;
  tenantSId: string;
  tenantAId: string;
}

export interface ClientPair {
  base: ApiClient;
}

/** A self-service read that returns 200 for any accepted tenant token. */
export const TOKEN_PROBE_ROUTE = '/api/v1/notifications/preferences';

export async function buildAuthHeader(
  ctx: StackContext,
): Promise<{ header: AuthHeader; token: string; keycloak: boolean }> {
  const tenantSId = TENANTS.S.id;
  if (ctx.state.keycloak) {
    const grant = await keycloakPasswordGrant(ctx.state, 'uat-tenant-admin');
    return {
      header: { authorization: `Bearer ${grant.accessToken}`, 'x-tenant-id': tenantSId },
      token: grant.accessToken,
      keycloak: true,
    };
  }
  const h = ctx.tokens.headers('admin', 'S') as AuthHeader;
  const token = h.authorization.replace(/^Bearer\s+/i, '');
  return { header: h, token, keycloak: false };
}

const MODULE_RE = /^\/api\/v1\/([^/:]+)/;
function moduleOf(path: string): string {
  return MODULE_RE.exec(path)?.[1] ?? 'root';
}

/**
 * Samples up to `perModule` read routes and `perModule` write routes per
 * module, preferring routes with resolvable path params so probes land on a
 * real resource. Deterministic (sorted) so runs are comparable.
 */
export function sampleRoutes(
  routes: ApiRoute[],
  perModule = 2,
): { read: ApiRoute[]; write: ApiRoute[] } {
  const byModuleRead = new Map<string, ApiRoute[]>();
  const byModuleWrite = new Map<string, ApiRoute[]>();
  const sorted = [...routes].sort(
    (a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method),
  );
  for (const r of sorted) {
    const bucket = r.mutating ? byModuleWrite : byModuleRead;
    const mod = moduleOf(r.path);
    const list = bucket.get(mod) ?? [];
    if (list.length < perModule) {
      list.push(r);
      bucket.set(mod, list);
    }
  }
  return {
    read: [...byModuleRead.values()].flat(),
    write: [...byModuleWrite.values()].flat(),
  };
}

export async function setupSecurityHarness(ctx: StackContext): Promise<SecurityHarness> {
  const gatewayUrl = ctx.state.urls.gateways[0] ?? '';
  const routes = await fetchApiInventory(gatewayUrl);
  const { header, token, keycloak } = await buildAuthHeader(ctx);
  return {
    ctx,
    api: { base: ctx.api(0) },
    routes,
    sample: sampleRoutes(routes),
    adminHeader: header,
    validToken: token,
    keycloak,
    fixtures: ctx.fixtures,
    tenantSId: TENANTS.S.id,
    tenantAId: TENANTS.A.id,
  };
}

export { moduleOf };
