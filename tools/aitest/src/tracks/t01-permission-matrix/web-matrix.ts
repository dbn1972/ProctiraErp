/**
 * Live web layer: every principal × every apps/web page, fetched without a
 * browser. The session is the access/refresh cookie pair the web reads, and
 * redirects are not followed automatically so a bounce to /login or to a
 * portal is visible. Other same-origin redirects (e.g. /institutions/:id →
 * /overview) are followed up to three hops.
 */
import type { StackContext, WebRoute } from '../../foundation/index.js';
import { resolveWebRoute } from '../../foundation/index.js';

import { pool } from './api-matrix.js';
import { classifyRedirect, classifyWebPage, type WebObserved } from './classify.js';
import type { MatrixPrincipal } from './principals.js';

export interface WebObservation {
  principal: string;
  route: string;
  url: string;
  unresolved: string[];
  status: number;
  observed: WebObserved;
  /** Redirect chain (paths) when one was followed. */
  via: string[];
  ms: number;
}

export function webCaseId(principal: string, route: string): string {
  return `web:${principal}:${route}`;
}

async function fetchPage(
  base: string,
  path: string,
  cookie: string,
): Promise<{ status: number; location?: string; html: string }> {
  try {
    const res = await fetch(`${base}${path}`, {
      headers: { cookie, accept: 'text/html' },
      redirect: 'manual',
      signal: AbortSignal.timeout(60_000),
    });
    const location = res.headers.get('location') ?? undefined;
    const html = res.status >= 300 && res.status < 400 ? '' : await res.text();
    return { status: res.status, ...(location ? { location } : {}), html };
  } catch {
    return { status: 0, html: '' };
  }
}

export async function observeWeb(
  ctx: StackContext,
  principals: readonly MatrixPrincipal[],
  routes: readonly WebRoute[],
  o: { concurrency?: number } = {},
): Promise<WebObservation[]> {
  const base = ctx.webUrl('web').replace(/\/$/, '');
  const jobs: Array<{ p: MatrixPrincipal; r: WebRoute }> = [];
  for (const p of principals) for (const r of routes) jobs.push({ p, r });
  return pool(jobs, o.concurrency ?? 4, async ({ p, r }) => {
    const tenant = p.tenant === 'platform' ? 'S' : p.tenant;
    const { url, unresolved } = resolveWebRoute(r, ctx.fixtures, tenant);
    const principal = ctx.tokens.principal(p.roleIds[0] ?? '', p.tenant, {
      institutions: p.institutions,
    });
    principal.roles = p.roleIds;
    const token = ctx.tokens.mint(principal);
    const cookie = `access_token=${token}; refresh_token=${token}`;
    const started = Date.now();
    const via: string[] = [];
    let path = url;
    let observed: WebObserved = 'unreachable';
    let status = 0;
    for (let hop = 0; hop < 4; hop++) {
      const res = await fetchPage(base, path, cookie);
      status = res.status;
      if (res.status >= 300 && res.status < 400 && res.location) {
        observed = classifyRedirect(res.location);
        if (observed !== 'redirect' || hop === 3) break;
        const next = new URL(res.location, base);
        if (next.origin !== new URL(base).origin) break;
        path = `${next.pathname}${next.search}`;
        via.push(next.pathname);
        continue;
      }
      observed = classifyWebPage(res.status, res.html);
      break;
    }
    return {
      principal: p.key,
      route: r.route,
      url,
      unresolved,
      status,
      observed,
      via,
      ms: Date.now() - started,
    };
  });
}
