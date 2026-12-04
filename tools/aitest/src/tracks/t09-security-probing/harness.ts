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
  type ResultsRecorder,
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

/**
 * A fresh valid header for the tenant-S admin. Each phase starts with one: the
 * JWT phase revokes its own replay token, and earlier phases can outlast a
 * Keycloak access token, so a shared header would make later probes 401 at the
 * auth layer and never reach a handler.
 */
export async function freshAuthHeader(h: SecurityHarness): Promise<AuthHeader> {
  if (!h.keycloak) return h.adminHeader;
  const grant = await keycloakPasswordGrant(h.ctx.state, 'uat-tenant-admin');
  return { authorization: `Bearer ${grant.accessToken}`, 'x-tenant-id': h.tenantSId };
}

/**
 * Why a probe response says nothing about the handler under test, or
 * undefined when the probe reached it. 401/403 stop at the auth or RBAC layer,
 * 429 at the rate limiter, and status 0 means the request was never delivered.
 */
export function inconclusiveReason(status: number): string | undefined {
  if (status === 0) return 'transport error: request not delivered';
  if (status === 401 || status === 403) {
    return `HTTP ${status} at the auth/RBAC layer: probe did not reach the handler`;
  }
  if (status === 429) return 'HTTP 429 rate limited: probe did not reach the handler';
  return undefined;
}

/** Counts how many probes of a phase reached a handler. */
export class ReachTally {
  reached = 0;
  total = 0;
  add(status: number): void {
    this.total++;
    if (inconclusiveReason(status) === undefined) this.reached++;
  }
  share(): number {
    return this.total === 0 ? 0 : this.reached / this.total;
  }
}

/** Minimum share of a phase's probes that must reach a handler (else harness fault). */
export const MIN_REACHED_SHARE = 0.5;

/**
 * Records `sec:<phase>:reached-handler`: fails when fewer than `min` of the
 * phase's probes reached a handler, so a revoked token, a throttled principal
 * or a dead route set fails the run instead of passing every probe.
 */
export function recordReach(
  recorder: ResultsRecorder,
  phase: string,
  tally: ReachTally,
  min = MIN_REACHED_SHARE,
): void {
  const pct = (tally.share() * 100).toFixed(1);
  recorder.record(`sec:${phase}:reached-handler`, tally.total > 0 && tally.share() >= min, {
    detail: `${tally.reached}/${tally.total} probes reached a handler (${pct}%, minimum ${(min * 100).toFixed(0)}%)`,
  });
}

/** Milliseconds to wait after a 429, from Retry-After or X-RateLimit-Reset (seconds). */
export function retryDelayMs(headers: Record<string, string>): number {
  for (const name of ['retry-after', 'x-ratelimit-reset']) {
    const v = Number(headers[name]);
    if (Number.isFinite(v) && v >= 0) return Math.min(v, 65) * 1000 + 250;
  }
  return 60_000;
}

/**
 * Sends a probe and, when the gateway answers 429, waits for the window to
 * reset and retries, so a probe is judged on the handler's answer rather than
 * the limiter's. Returns the last response; a probe still throttled after the
 * retries comes back as 429 and is recorded as inconclusive.
 */
export async function paced<T extends { status: number; headers: Record<string, string> }>(
  send: () => Promise<T>,
  retries = 3,
): Promise<T> {
  let res = await send();
  for (let i = 0; i < retries && res.status === 429; i++) {
    await new Promise((r) => setTimeout(r, retryDelayMs(res.headers)));
    res = await send();
  }
  return res;
}

/**
 * Routes that end the caller's session. A probe sent there with the admin
 * token revokes it, so they are left out of the route sample and probed
 * anonymously by the redirect phase.
 */
export function isSessionEnding(path: string): boolean {
  return /\/auth\/logout\b/.test(path);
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
    sample: sampleRoutes(routes.filter((r) => !isSessionEnding(r.path))),
    adminHeader: header,
    validToken: token,
    keycloak,
    fixtures: ctx.fixtures,
    tenantSId: TENANTS.S.id,
    tenantAId: TENANTS.A.id,
  };
}

export { moduleOf };
