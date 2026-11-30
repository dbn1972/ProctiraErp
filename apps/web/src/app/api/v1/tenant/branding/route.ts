/**
 * Same-origin proxy for `GET /api/v1/tenant/branding`.
 *
 * ## Why this route has to exist
 *
 * `BrandConfigProvider.defaultBrandFetcher` fetches `BRAND_ENDPOINT`
 * (`/api/v1/tenant/branding`) **same-origin** with `credentials: 'same-origin'`, so
 * the browser sends the session cookie rather than a bearer token. That is a
 * deliberate design choice — the provider documents that it "never throws" and falls
 * back to `DEFAULT_BRAND` so public marketing screens stay visible when the gateway
 * is offline.
 *
 * `apps/web` hosted 23 routes under `/api` and none under `/api/v1`, so that fetch
 * had nowhere to land. It returned 404 on **159 of 193 pages** in a live capture.
 * Because the provider swallows a non-ok response by design, nothing looked broken —
 * every page simply rendered `DEFAULT_BRAND`. The practical consequence is that
 * per-tenant branding never applied in the browser at all: a tenant that published
 * colours and a logo through `/tenant/branding` got the default theme anyway.
 *
 * The fetch cannot simply be pointed at the gateway host instead:
 * `credentials: 'same-origin'` would stop sending the cookie cross-origin, and the
 * provider runs on public pages where no bearer token exists. Proxying here keeps the
 * cookie-based contract and lets the server exchange it for the gateway call.
 *
 * Unauthenticated requests get 204 rather than 401: a 401 on every public page would
 * be misleading noise in logs and in the browser console, and 204 says "no tenant
 * branding applies here", which is the truth for an anonymous visitor. Note that 204
 * satisfies `response.ok`, so it is *not* handled by the provider's non-ok fallback —
 * `defaultBrandFetcher` has an explicit 204 branch for it.
 *
 * ## Tenant resolution
 *
 * The tenant comes from the access-token cookie's own `tenantId` claim and from
 * nowhere else. This route deliberately does **not** use `getSessionContext()`, which
 * falls back to the inbound `X-Tenant-ID` header and then to the literal `'default'`:
 * the middleware returns early for `/api` paths, so that header is whatever the client
 * sent. The gateway rejects an authenticated request that carries a client-supplied
 * tenant header, so forwarding one would only turn a resolvable request into a
 * confusing 4xx — and it would make the security property here depend on the
 * gateway's check instead of on this route.
 *
 * ## Roles refused tenant branding (UATENV-D22)
 *
 * Bursar, registrar, warden, librarian, nurse and other roles get 403 from the
 * gateway's tenant branding, so their sidebar card and header showed the product name.
 * On that 403 this route answers with the public brand subset for the session's own
 * `tenant_slug` on the inbound Host (`fetchSessionPublicBrand`). When that does not apply
 * (no slug claim, no usable Host, or the Host belongs to another tenant, UATENV-D09) the
 * 403 is passed through and the provider keeps the product default. A 429 or 5xx from
 * the public read becomes 503, which the provider does not cache. Only a 403 qualifies:
 * there the gateway has verified the token, so its claims hold.
 *
 * ## Admin roles get a theme without a name (UATENV-D32)
 *
 * For admins the gateway answers 200 with the published theme (`{ tokens, revision }`),
 * which carries no school name, so the tab title showed the product name. On a 200 body
 * with no name this route adds `name` and `slug` from the same session public brand
 * (`withSessionBrandName`); when that does not apply the body passes through unchanged.
 */
import { cookies, headers } from 'next/headers';
import { NextResponse } from 'next/server';

import { GATEWAY_API_PREFIX, GATEWAY_BASE_URL } from '@/lib/api/gateway';
import { AUTH_COOKIES, decodeTokenPayload } from '@/lib/auth';
import { readTextCapped, upstreamSignal } from '@/lib/api/upstream';
import {
  fetchSessionPublicBrand,
  withSessionBrandName,
} from '@/lib/tenant-theme/session-public-brand';

export async function GET(): Promise<Response> {
  const cookieStore = await cookies();
  const accessToken = cookieStore.get(AUTH_COOKIES.ACCESS_TOKEN)?.value ?? null;

  // Anonymous visitor: no tenant context, so there is no branding to resolve.
  // 204 keeps BrandConfigProvider on DEFAULT_BRAND without logging an auth failure
  // on every public page.
  if (!accessToken) {
    return new NextResponse(null, { status: 204 });
  }

  const tenantId = decodeTokenPayload(accessToken)?.tenantId ?? null;

  try {
    const upstream = await fetch(`${GATEWAY_BASE_URL}${GATEWAY_API_PREFIX}/tenant/branding`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        // Only ever the session's own claim. Omitted when the token carries none,
        // rather than substituted with a header value or a placeholder.
        ...(tenantId ? { 'X-Tenant-ID': tenantId } : {}),
        Accept: 'application/json',
      },
      cache: 'no-store',
      signal: upstreamSignal(),
    });

    let body = upstream.status === 200 ? await upstream.text() : await readTextCapped(upstream);
    if (upstream.status === 200) {
      body = await withSessionBrandName(body, accessToken, (await headers()).get('host'));
    }
    if (upstream.status === 403) {
      const publicBody = await fetchSessionPublicBrand(accessToken, (await headers()).get('host'));
      if (publicBody) {
        return new NextResponse(publicBody, {
          status: 200,
          headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
        });
      }
    }
    return new NextResponse(body, {
      status: upstream.status,
      headers: {
        'content-type': upstream.headers.get('content-type') ?? 'application/json',
        // Branding is per-tenant and changes on publish; the provider keeps its own
        // 5-minute in-memory TTL, so nothing is gained by caching at the edge.
        'cache-control': 'no-store',
      },
    });
  } catch (error) {
    // The gateway being unreachable is exactly the case the provider's fallback
    // exists for. Return 503 rather than throwing a 500 through the route.
    //
    // Log it, though: the provider is silent by design, so a swallowed 503 here is
    // the difference between "the gateway is down" and "branding is misconfigured"
    // and nothing else in the request will say which.
    const cause = error instanceof Error ? (error.cause as Error | undefined) : undefined;
    // console rather than a logger: this is a server-side route handler, apps/web has
    // no logger of its own, and pulling @proctira/logging into a Next app for one line
    // is heavier than the line is worth. stdout is what the pod collects.
    // eslint-disable-next-line no-console
    console.error(
      `[api/v1/tenant/branding] upstream request to ${GATEWAY_BASE_URL} failed:`,
      error instanceof Error ? error.message : error,
      // `fetch failed` on its own is unactionable; the cause carries the DNS/TLS/
      // connect detail that says which of the three went wrong.
      cause?.message ?? '',
    );
    return new NextResponse(null, { status: 503 });
  }
}
