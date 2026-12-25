import {
  CLIENT_IP_FORWARD_KEY_ENV,
  signedClientIpHeaders,
} from '@proctira/common/client-ip-forwarding';
import { NextResponse } from 'next/server';
import { getAuthServiceUrl, getGatewayUrl } from '@/lib/auth/cookies';
import { resolveTenantForRequest, TENANT_UNRESOLVED_BODY } from '@/lib/api/request-tenant';
import { upstreamSignal } from '@/lib/api/upstream';
/**
 * POST /api/auth/forgot-password
 *
 * X3 (D-UFG-06): forwards the password-reset request to the gateway's anonymous
 * `POST /api/v1/auth/forgot-password` with `{ email, tenant }`, where `tenant` is resolved
 * from the Host (never a client header). The gateway asks Keycloak to email a reset link when
 * the address belongs to exactly one enabled user of this tenant. A gateway without that route
 * (404/405/501/502, same set as the login proxy) falls back to the legacy auth-service path.
 *
 * The gateway limits requests per client IP. This call is server to server, so the browser IP
 * (the nearest proxy's entry: the last `X-Forwarded-For` value, else `X-Real-IP`) is forwarded
 * signed with BFF_CLIENT_IP_HMAC_KEY (`@proctira/common/client-ip-forwarding`); without the
 * key nothing is forwarded and the gateway counts this server's address (B1).
 *
 * We intentionally always return 200 to the client even when the email is
 * unknown — this prevents user enumeration.
 */
const GATEWAY_ROUTE_ABSENT: ReadonlySet<number> = new Set([404, 405, 501, 502]);
/** The browser IP as recorded by the nearest proxy (rightmost X-Forwarded-For entry). */
function browserIp(request: Request): string | null {
  const forwarded = request.headers.get('x-forwarded-for');
  const last = forwarded?.split(',').pop()?.trim();
  return last || request.headers.get('x-real-ip')?.trim() || null;
}
export async function POST(request: Request): Promise<NextResponse> {
  let body: { email?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ message: 'Invalid request body.' }, { status: 400 });
  }
  const { email } = body;
  if (!email) {
    return NextResponse.json({ message: 'Email is required.' }, { status: 400 });
  }
  // PRC-H027: tenant comes from the Host, never from a client header.
  const tenantId = resolveTenantForRequest(request);
  if (!tenantId) {
    return NextResponse.json(TENANT_UNRESOLVED_BODY, { status: 400 });
  }
  try {
    const upstream = await fetch(
      new URL('/api/v1/auth/forgot-password', getGatewayUrl()).toString(),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...signedClientIpHeaders(process.env[CLIENT_IP_FORWARD_KEY_ENV], browserIp(request)),
        },
        body: JSON.stringify({ email, tenant: tenantId }),
        cache: 'no-store',
        signal: upstreamSignal(),
      },
    );
    // B1: the gateway's per-IP limit is about this browser, not the account, so the browser
    // is told (429 + Retry-After) instead of a success that sends nothing. Same answer for
    // known and unknown addresses, so it does not enumerate.
    if (upstream.status === 429) {
      const retryAfter = upstream.headers.get('retry-after');
      return NextResponse.json(
        { message: 'Too many password reset requests. Try again later.' },
        { status: 429, headers: retryAfter ? { 'Retry-After': retryAfter } : {} },
      );
    }
    if (GATEWAY_ROUTE_ABSENT.has(upstream.status)) {
      await fetch(`${getAuthServiceUrl()}/auth/forgot-password`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Tenant-ID': tenantId,
        },
        body: JSON.stringify({ email }),
        cache: 'no-store',
        signal: upstreamSignal(),
      });
    }
  } catch {
    // Swallow — we still tell the user the email is on its way to avoid
    // exposing infrastructure status.
  }
  return NextResponse.json({ success: true });
}
