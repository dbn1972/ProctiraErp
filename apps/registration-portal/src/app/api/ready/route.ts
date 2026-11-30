/**
 * Readiness endpoint for the registration portal (PRC-L335).
 *
 * Kubernetes readiness probes this route; liveness and startup stay on
 * `/api/health`. It answers 503 with the names (never the values) of the runtime
 * settings the portal cannot serve without: GATEWAY_URL is required in
 * production and must be an absolute http(s) URL (see `getGatewayApiBaseUrl`). It never calls a downstream service, so an outage
 * elsewhere does not mark every pod unready at once.
 */
import { NextResponse } from 'next/server';
import { getGatewayApiBaseUrl } from '@/lib/gateway-config';
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Names of required runtime settings that are missing or invalid. */
function missingRuntimeConfig(env: NodeJS.ProcessEnv): string[] {
  try {
    getGatewayApiBaseUrl(env);
    return [];
  } catch {
    return ['GATEWAY_URL'];
  }
}

export function GET(): NextResponse {
  const missing = missingRuntimeConfig(process.env);
  const headers = { 'Cache-Control': 'no-store' };
  if (missing.length > 0) {
    return NextResponse.json(
      { status: 'not_ready', service: 'registration-portal', missing },
      { status: 503, headers },
    );
  }
  return NextResponse.json({ status: 'ready', service: 'registration-portal' }, { headers });
}
