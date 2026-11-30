/**
 * Health check endpoint for the public website Next.js app.
 *
 * Reports non-secret sink configuration (never the webhook URL itself). In
 * production a missing/invalid CONTACT_WEBHOOK_URL reports `status: degraded`
 * because contact submissions would only be logged, not delivered. This is the
 * liveness/startup route, so the HTTP status stays 200 and a config gap does
 * not restart pods. PRC-L223: readiness is `/api/ready`, which answers 503 for
 * the same degraded state.
 */
import { NextResponse } from 'next/server';
import { buildHealthReport } from '@/lib/health';
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export function GET(): NextResponse {
  return NextResponse.json(buildHealthReport(), {
    headers: { 'Cache-Control': 'no-store' },
  });
}
