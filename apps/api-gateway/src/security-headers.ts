/**
 * Baseline response security headers for the API gateway (AIT-T09-001).
 *
 * The gateway serves JSON and the OpenAPI UI. It now sends the same baseline
 * the web app sends (apps/web/security-headers.mjs):
 *   - `X-Content-Type-Options: nosniff` on every response (success, 404, error)
 *     unless a route already set it;
 *   - `Strict-Transport-Security: max-age=31536000; includeSubDomains` in
 *     production only (browsers ignore it over plain HTTP; outside production
 *     it would pin developer hosts to HTTPS);
 *   - no `X-Powered-By` if any plugin added one.
 *
 * Registered on the root instance before any plugin or route, so the hook
 * applies to every encapsulated child context.
 */
import type { FastifyInstance } from 'fastify';

export const GATEWAY_HSTS_VALUE = 'max-age=31536000; includeSubDomains';

export interface BaselineSecurityHeaderOptions {
  /** NODE_ENV (or the gateway config env) is production. */
  production: boolean;
}

export function registerBaselineSecurityHeaders(
  app: FastifyInstance,
  options: BaselineSecurityHeaderOptions,
): void {
  app.addHook('onSend', async (_request, reply, payload) => {
    // `reply.header()` returns the (thenable) reply for chaining; nothing to await.
    if (!reply.hasHeader('x-content-type-options')) {
      void reply.header('x-content-type-options', 'nosniff');
    }
    if (options.production && !reply.hasHeader('strict-transport-security')) {
      void reply.header('strict-transport-security', GATEWAY_HSTS_VALUE);
    }
    if (reply.hasHeader('x-powered-by')) {
      void reply.removeHeader('x-powered-by');
    }
    return payload;
  });
}
