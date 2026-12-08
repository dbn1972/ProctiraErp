/**
 * D36: the reserved platform audit tenant (db/sql/360) exists only to hold
 * platform-operator audit rows. It is never a request tenant: a token or
 * resolved tenant equal to its id is refused like any unresolvable tenant, so
 * no school route can run under it. (db/sql/361 refuses it at the database as
 * well.)
 */
import { isPlatformAuditTenantId } from '@proctira/common';
import type { FastifyInstance } from 'fastify';

export const RESERVED_PLATFORM_TENANT_REFUSED_BODY = {
  code: 'TENANT_RESOLUTION_FAILED',
  message: 'Reserved platform audit tenant cannot be used as a request tenant',
  statusCode: 401,
} as const;

/** Register immediately after the tenant plugin. */
export function registerReservedPlatformTenantGuard(app: FastifyInstance): void {
  app.addHook('onRequest', async (request, reply) => {
    if (!request.url.startsWith('/api/v1/')) return;
    const resolved = (request as { tenantId?: unknown }).tenantId;
    const claimed = (request.user as { tenantId?: unknown } | null | undefined)?.tenantId;
    if (!isPlatformAuditTenantId(resolved) && !isPlatformAuditTenantId(claimed)) return;
    return reply.status(401).send(RESERVED_PLATFORM_TENANT_REFUSED_BODY);
  });
}
