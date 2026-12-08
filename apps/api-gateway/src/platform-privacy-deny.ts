/**
 * AIT-T01-001 remainder, owner decision "Deny" (2026-11-30): platform operators
 * get no personal-data or DSAR content from the privacy tools. Only school
 * tenant privacy roles can open subject data (DPDP least privilege).
 *
 * A principal whose tenant claim is `platform` (or the reserved platform audit
 * tenant id, which no token should carry) is answered 403
 * PLATFORM_PRIVACY_DENIED on every /api/v1/privacy route. The hook runs before
 * tenant resolution, so the answer is an explicit refusal rather than the
 * generic 401 "tenant required". The privacy package repeats the check in its
 * own handlers (defense in depth against a future widening of the platform
 * console request predicate).
 */
import { isPlatformPrincipalTenant } from '@proctira/common';
import type { FastifyInstance, FastifyRequest } from 'fastify';

export const PLATFORM_PRIVACY_DENIED_BODY = {
  code: 'PLATFORM_PRIVACY_DENIED',
  message:
    'Platform operators cannot open personal data or DSAR content. A school privacy role must handle this request.',
  statusCode: 403,
} as const;

/** True for /api/v1/privacy and anything below it (query string ignored). */
export function isPrivacyApiPath(url: string): boolean {
  const path = url.split('?')[0] ?? url;
  return path === '/api/v1/privacy' || path.startsWith('/api/v1/privacy/');
}

function principalTenant(request: FastifyRequest): unknown {
  return (request.user as { tenantId?: unknown } | null | undefined)?.tenantId;
}

/** Register before the tenant plugin so the deny answers ahead of tenant resolution. */
export function registerPlatformPrivacyDeny(app: FastifyInstance): void {
  app.addHook('onRequest', async (request, reply) => {
    if (!isPrivacyApiPath(request.url)) return;
    if (!isPlatformPrincipalTenant(principalTenant(request))) return;
    return reply.status(403).send(PLATFORM_PRIVACY_DENIED_BODY);
  });
}
