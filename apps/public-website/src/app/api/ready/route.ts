/**
 * Readiness endpoint for the public website (PRC-L335).
 *
 * Kubernetes readiness probes this route; liveness and startup stay on
 * `/api/health`. In production it answers 503 when the health report is
 * `degraded` (PRC-L223): without a valid https CONTACT_WEBHOOK_URL contact
 * submissions cannot be delivered. Only setting names are returned. It never calls a downstream service, so an outage
 * elsewhere does not mark every pod unready at once.
 */
import { NextResponse } from 'next/server';
import { buildHealthReport } from '@/lib/health';
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Names of required runtime settings that are missing or invalid. */
function missingRuntimeConfig(env: NodeJS.ProcessEnv): string[] {
  return buildHealthReport(env).status === 'degraded' ? ['CONTACT_WEBHOOK_URL'] : [];
}

export function GET(): NextResponse {
  const missing = missingRuntimeConfig(process.env);
  const headers = { 'Cache-Control': 'no-store' };
  if (missing.length > 0) {
    return NextResponse.json(
      { status: 'not_ready', service: 'public-website', missing },
      { status: 503, headers },
    );
  }
  return NextResponse.json({ status: 'ready', service: 'public-website' }, { headers });
}
