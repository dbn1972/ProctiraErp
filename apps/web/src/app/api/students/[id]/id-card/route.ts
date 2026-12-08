/**
 * G-914 — authenticated proxy for student ID-card PDF downloads.
 */
import { NextResponse } from 'next/server';

import { GATEWAY_API_PREFIX, GATEWAY_BASE_URL, getSessionContext } from '@/lib/api/gateway';
import { readTextCapped, upstreamFailureResponse, upstreamSignal } from '@/lib/api/upstream';
import { UUID_RE as UUID } from '@/lib/validation/uuid';

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  if (!UUID.test(id)) {
    return NextResponse.json({ code: 'VALIDATION_ERROR', message: 'Invalid id' }, { status: 400 });
  }

  const { tenantId, accessToken } = await getSessionContext();
  if (!accessToken) {
    return NextResponse.json({ code: 'UNAUTHENTICATED', message: 'Sign in' }, { status: 401 });
  }

  let upstream: Response;
  try {
    upstream = await fetch(`${GATEWAY_BASE_URL}${GATEWAY_API_PREFIX}/students/${id}/id-card.pdf`, {
      headers: { Authorization: `Bearer ${accessToken}`, 'X-Tenant-ID': tenantId },
      cache: 'no-store',
      signal: upstreamSignal(),
    });
  } catch (error) {
    return upstreamFailureResponse(error);
  }

  if (!upstream.ok) {
    const body = await readTextCapped(upstream);
    return new NextResponse(body, {
      status: upstream.status,
      headers: { 'content-type': upstream.headers.get('content-type') ?? 'application/json' },
    });
  }

  return new NextResponse(upstream.body, {
    status: 200,
    headers: {
      'content-type': 'application/pdf',
      'content-disposition':
        upstream.headers.get('content-disposition') ??
        `attachment; filename="student-${id}-id-card.pdf"`,
      'cache-control': 'private, no-store',
    },
  });
}
