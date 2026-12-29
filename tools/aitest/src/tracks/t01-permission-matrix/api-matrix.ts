/**
 * Live API layer: every principal × every gateway route of the inventory.
 *
 * Reads (GET) resolve path params to real tenant ids from the fixture
 * manifest. Writes use a non-existent id for every path param and an empty
 * `{}` body, so an allowed call ends in 400/404/422 and changes nothing,
 * while a denied call must be 401/403. The gateway RBAC hook does not look at
 * ids, so its decision is the same either way.
 */
import type { ApiRoute, FixtureManifest, StackContext } from '../../foundation/index.js';
import { resolveRoutePath, TENANTS } from '../../foundation/index.js';

import { classifyApi, type ApiClassification } from './classify.js';
import { concretePath, type GatewayDecision, type GatewayModel } from './expected/gateway-model.js';
import type { MatrixPrincipal } from './principals.js';

/** Non-existent id for write path params (never seeded). */
export const MISSING_ID = '00000000-0000-4000-8000-00000000dead';

export type CrudAction = 'read' | 'list' | 'create' | 'update' | 'delete';

export function crudAction(route: Pick<ApiRoute, 'method' | 'path'>): CrudAction {
  switch (route.method) {
    case 'GET':
      return /\/:[A-Za-z0-9_]+$/.test(route.path) ? 'read' : 'list';
    case 'POST':
      return 'create';
    case 'PUT':
    case 'PATCH':
      return 'update';
    default:
      return 'delete';
  }
}

export interface ApiObservation extends ApiClassification {
  principal: string;
  method: string;
  path: string;
  action: CrudAction;
  url: string;
  status: number;
  ms: number;
  expected: GatewayDecision;
  unresolved: string[];
}

export function apiCaseId(principal: string, r: { method: string; path: string }): string {
  return `api:${principal}:${r.method} ${r.path}`;
}

/** Runs `fn` over `items` with at most `n` in flight. */
export async function pool<T, R>(
  items: readonly T[],
  n: number,
  fn: (x: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}

function urlFor(
  r: ApiRoute,
  p: MatrixPrincipal,
  f: FixtureManifest,
): { url: string; unresolved: string[] } {
  if (r.method !== 'GET') return { url: concretePath(r.path, MISSING_ID), unresolved: [] };
  const tenant = p.tenant === 'platform' ? 'S' : p.tenant;
  const res = resolveRoutePath(r, f, tenant);
  return {
    url: res.unresolved.length > 0 ? concretePath(res.path, MISSING_ID) : res.path,
    unresolved: res.unresolved,
  };
}

export async function observeApi(
  ctx: StackContext,
  model: GatewayModel,
  principals: readonly MatrixPrincipal[],
  routes: readonly ApiRoute[],
  o: { concurrency?: number; methods: ReadonlySet<string> },
): Promise<ApiObservation[]> {
  const jobs: Array<{ p: MatrixPrincipal; r: ApiRoute }> = [];
  for (const p of principals) {
    for (const r of routes) {
      if (!o.methods.has(r.method)) continue;
      if (p.readsOnly && r.method !== 'GET') continue;
      jobs.push({ p, r });
    }
  }
  const api = ctx.api();
  return pool(jobs, o.concurrency ?? 8, async ({ p, r }) => {
    const { url, unresolved } = urlFor(r, p, ctx.fixtures);
    const expected = model.decide(p.roleIds, r.method, r.path, {
      platformTenant: p.tenant === 'platform',
    });
    const send = async () => {
      const principal = ctx.tokens.principal(p.roleIds[0] ?? '', p.tenant, {
        institutions: p.institutions,
      });
      principal.roles = p.roleIds;
      const token = ctx.tokens.mint(principal);
      const tenantId = p.tenant === 'platform' ? 'platform' : TENANTS[p.tenant].id;
      try {
        return await api.as({ token, tenantId }).request(r.method, url, {
          ...(r.method === 'GET' ? {} : { body: {} }),
          ...(p.headers ? { headers: p.headers } : {}),
        });
      } catch {
        return { status: 0, headers: {}, text: '', ms: 0 } as {
          status: number;
          text: string;
          json?: unknown;
          ms: number;
        };
      }
    };
    let res = await send();
    if (res.status === 0 || res.status === 429 || res.status === 503) {
      await new Promise((d) => setTimeout(d, 2000));
      res = await send();
    }
    return {
      principal: p.key,
      method: r.method,
      path: r.path,
      action: crudAction(r),
      url,
      status: res.status,
      ms: res.ms,
      expected,
      unresolved,
      ...classifyApi(res.status, res.json),
    };
  });
}
