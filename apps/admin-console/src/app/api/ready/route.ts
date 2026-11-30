/**
 * Readiness endpoint for the admin console (PRC-L335).
 *
 * Kubernetes readiness probes this route; liveness and startup stay on
 * `/api/health`. In production it answers 503 with the names (never the values) of the
 * runtime settings the app cannot serve without: with no gateway or auth URL
 * the console calls localhost. It never calls a downstream service, so an outage
 * elsewhere does not mark every pod unready at once.
 */
import { NextResponse } from 'next/server';
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Names of required runtime settings that are missing or invalid. */
function missingRuntimeConfig(env: NodeJS.ProcessEnv): string[] {
  if (env['NODE_ENV'] !== 'production') return [];
  const missing: string[] = [];
  if (!env['GATEWAY_URL']?.trim() && !env['NEXT_PUBLIC_GATEWAY_URL']?.trim()) {
    missing.push('GATEWAY_URL');
  }
  if (!env['AUTH_SERVICE_URL']?.trim() && !env['NEXT_PUBLIC_AUTH_SERVICE_URL']?.trim()) {
    missing.push('AUTH_SERVICE_URL');
  }
  return missing;
}

export function GET(): NextResponse {
  const missing = missingRuntimeConfig(process.env);
  const headers = { 'Cache-Control': 'no-store' };
  if (missing.length > 0) {
    return NextResponse.json(
      { status: 'not_ready', service: 'admin-console', missing },
      { status: 503, headers },
    );
  }
  return NextResponse.json({ status: 'ready', service: 'admin-console' }, { headers });
}
