import { NextResponse } from 'next/server';
import {
  accessTokenCookieOptions,
  getAuthServiceUrl,
  mfaChallengeCookieOptions,
  readRequestCookie,
  refreshTokenCookieOptions,
} from '@/lib/auth/cookies';
import { AUTH_COOKIES } from '@/lib/auth/session';
import { resolveTenantForRequest, TENANT_UNRESOLVED_BODY } from '@/lib/api/request-tenant';
import { upstreamSignal } from '@/lib/api/upstream';

/**
 * POST /api/auth/mfa/verify
 *
 * Verifies a 6-digit MFA code. On success, the upstream auth-service issues
 * the final access + refresh token pair which we persist as httpOnly cookies.
 */
export async function POST(request: Request): Promise<NextResponse> {
  let body: { mfaToken?: string; code?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ message: 'Invalid request body.' }, { status: 400 });
  }

  const { code } = body;
  // PRC-L024: the challenge normally arrives via the httpOnly cookie set by
  // /api/auth/login; an explicit body token is still accepted for SPA hosts.
  const mfaToken =
    body.mfaToken?.trim() || readRequestCookie(request, AUTH_COOKIES.MFA_CHALLENGE) || '';
  if (!mfaToken) {
    return NextResponse.json(
      { message: 'Your verification session expired. Please sign in again.' },
      { status: 401 },
    );
  }
  if (!code) {
    return NextResponse.json({ message: 'Verification code is required.' }, { status: 400 });
  }

  // PRC-H027: tenant comes from the Host, never from a client header.
  const tenantId = resolveTenantForRequest(request);
  if (!tenantId) {
    return NextResponse.json(TENANT_UNRESOLVED_BODY, { status: 400 });
  }

  let upstream: Response;
  try {
    upstream = await fetch(`${getAuthServiceUrl()}/auth/mfa/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Tenant-ID': tenantId,
      },
      body: JSON.stringify({ mfaToken, code }),
      cache: 'no-store',
      signal: upstreamSignal(),
    });
  } catch {
    return NextResponse.json(
      { message: 'Authentication service is unavailable.' },
      { status: 503 },
    );
  }

  const data = (await safeJson(upstream)) as {
    tokens?: { accessToken: string; refreshToken: string; expiresIn: number };
    session?: { id: string };
    message?: string;
  };

  if (!upstream.ok || !data.tokens) {
    return NextResponse.json(
      { message: data.message || 'Invalid or expired verification code.' },
      { status: upstream.status === 200 ? 502 : upstream.status },
    );
  }

  const response = NextResponse.json({ success: true });
  response.cookies.set(AUTH_COOKIES.MFA_CHALLENGE, '', mfaChallengeCookieOptions(0, request));
  response.cookies.set(
    AUTH_COOKIES.ACCESS_TOKEN,
    data.tokens.accessToken,
    accessTokenCookieOptions(data.tokens.expiresIn, request),
  );
  response.cookies.set(
    AUTH_COOKIES.REFRESH_TOKEN,
    data.tokens.refreshToken,
    refreshTokenCookieOptions(undefined, request),
  );
  if (data.session?.id) {
    response.cookies.set(
      AUTH_COOKIES.SESSION_ID,
      data.session.id,
      accessTokenCookieOptions(undefined, request),
    );
  }
  return response;
}

async function safeJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const text = await response.text();
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}
