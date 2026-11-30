/**
 * Readiness endpoint for the install wizard (PRC-L335).
 *
 * Kubernetes readiness probes this route; liveness and startup stay on
 * `/api/health`. It answers 503 with the names (never the values) of the runtime
 * settings the wizard cannot serve without: outside development and test the
 * install lock file must be configured (see `resolveInstallLockPath`). It never calls a downstream service, so an outage
 * elsewhere does not mark every pod unready at once.
 */
import { NextResponse } from 'next/server';

import { resolveInstallLockPath } from '@/lib/install-lock-store';
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Names of required runtime settings that are missing or invalid. */
function missingRuntimeConfig(env: NodeJS.ProcessEnv): string[] {
  return resolveInstallLockPath(env) ? [] : ['INSTALL_LOCK_FILE'];
}

export function GET(): NextResponse {
  const missing = missingRuntimeConfig(process.env);
  const headers = { 'Cache-Control': 'no-store' };
  if (missing.length > 0) {
    return NextResponse.json(
      { status: 'not_ready', service: 'install-wizard', missing },
      { status: 503, headers },
    );
  }
  return NextResponse.json({ status: 'ready', service: 'install-wizard' }, { headers });
}
