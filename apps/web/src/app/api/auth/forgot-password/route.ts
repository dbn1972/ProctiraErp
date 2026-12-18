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
 * We intentionally always return 200 to the client even when the email is
 * unknown — this prevents user enumeration.
 */
const GATEWAY_ROUTE_ABSENT: ReadonlySet<number> = new Set([404, 405, 501, 502]);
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
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, tenant: tenantId }),
        cache: 'no-store',
        signal: upstreamSignal(),
      },
    );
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
