/**
 * Readiness endpoint for the developer portal (PRC-L335).
 *
 * Kubernetes readiness probes this route; liveness and startup stay on
 * `/api/health`. The portal is static documentation with no required runtime
 * settings, so it is ready as soon as the server answers. It never calls a downstream service, so an outage
 * elsewhere does not mark every pod unready at once.
 */
import { NextResponse } from 'next/server';
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Names of required runtime settings that are missing or invalid. */
function missingRuntimeConfig(env: NodeJS.ProcessEnv): string[] {
  void env;
  return [];
}

export function GET(): NextResponse {
  const missing = missingRuntimeConfig(process.env);
  const headers = { 'Cache-Control': 'no-store' };
  if (missing.length > 0) {
    return NextResponse.json(
      { status: 'not_ready', service: 'developer-portal', missing },
      { status: 503, headers },
    );
  }
  return NextResponse.json({ status: 'ready', service: 'developer-portal' }, { headers });
}
